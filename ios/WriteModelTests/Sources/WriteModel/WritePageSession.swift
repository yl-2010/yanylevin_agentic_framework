import Combine
import Foundation

/// What changed on the page, for the canvas to redraw.
struct WriteChange: Equatable {
    var upserted: [WriteObject] = []
    var removed: [String] = []
    /// Tiles were refetched; redraw everything from `cache.objects`.
    var reloaded = false
    /// The server refused the local call. The snapshot replaces the canvas,
    /// including a stroke the server did not keep.
    var authoritative = false
    /// Undo steps the server or the local check skipped because the object changed since.
    var skipped: [String] = []
    /// A page op set the background (`"#RRGGBB"`).
    var background: String?
    /// Who made each remote edit, by object id, from the journal's `by` and `call`.
    var origins: [String: WriteEditOrigin] = [:]

    var isEmpty: Bool { upserted.isEmpty && removed.isEmpty && !reloaded && skipped.isEmpty && background == nil }
}

struct WriteEditOrigin: Equatable {
    var by: String?
    var call: String?
}

/// One open page: the tile cache, the persisted op queue, the undo list, and the
/// sync loop. Gestures go in through `commit`; remote edits come out through `onChange`.
@MainActor
final class WritePageSession: ObservableObject {
    nonisolated static let flushDelay: Duration = .milliseconds(400)
    /// Wait before a failed save is sent again. It doubles up to `retryLimit`.
    nonisolated static let retryDelay: Duration = .seconds(2)
    nonisolated static let retryLimit: Duration = .seconds(30)
    /// The server keeps 7 days of journal; history `since` takes an ISO time or a rev.
    nonisolated static let historyWindow: TimeInterval = 7 * 24 * 3600
    nonisolated static let iPadAuthor = "ipad"

    let pageId: String
    let cache: WriteTileCache
    let queue: WriteOpQueue
    let undoList: WriteUndoList
    private let sync: WriteSyncing
    private let directory: URL
    private let clientId: String

    @Published private(set) var rev: Int
    @Published private(set) var pendingCalls: Int
    @Published private(set) var isOffline = false

    var onChange: ((WriteChange) -> Void)?

    private var flushTask: Task<Void, Never>?
    private var isFlushing = false
    private var nextRetry = WritePageSession.retryDelay
    private var isClosed = false
    private var isCatchingUp = false
    private var catchUpAgain = false

    init(
        pageId: String,
        cache: WriteTileCache,
        sync: WriteSyncing,
        queue: WriteOpQueue = .shared,
        directory: URL = WriteLocalStore.defaultDirectory,
        clientId: String = WriteLocalStore.clientId
    ) {
        self.pageId = pageId
        self.cache = cache
        self.sync = sync
        self.queue = queue
        self.directory = directory
        self.clientId = clientId
        undoList = WriteUndoList(pageId: pageId, directory: directory)
        rev = cache.rev
        pendingCalls = queue.calls(forPage: pageId).count
        reapplyQueued()
        WriteLiveEvents.register(self)
    }

    /// Opens from the server, falling back to the saved copy when offline.
    static func open(
        pageId: String,
        sync: WriteSyncing,
        queue: WriteOpQueue = .shared,
        directory: URL = WriteLocalStore.defaultDirectory
    ) async throws -> WritePageSession {
        let cache: WriteTileCache
        var offline = false
        do {
            cache = WriteTileCache(snapshot: try await sync.openPage(pageId))
        } catch {
            guard let saved = WriteTileCache.load(pageId: pageId, directory: directory) else { throw error }
            cache = saved
            offline = true
        }
        let session = WritePageSession(pageId: pageId, cache: cache, sync: sync, queue: queue, directory: directory)
        session.isOffline = offline
        try? cache.save(directory: directory)
        if !queue.calls(forPage: pageId).isEmpty { session.scheduleFlush(after: .zero) }
        return session
    }

    func close() {
        isClosed = true
        flushTask?.cancel()
        // The last strokes would otherwise wait on this iPad until the page opens again.
        if !queue.calls(forPage: pageId).isEmpty { Task { await flush() } }
        try? cache.save(directory: directory)
        WriteLiveEvents.unregister(self)
    }

    // MARK: Local edits

    /// Applies one gesture's ops now, records them for undo, and queues them.
    /// Calls with the same id merge, so a long erase pass can commit in pieces.
    func commit(_ ops: [WriteOp], call: String = WriteCallID.newGesture()) {
        guard !ops.isEmpty else { return }
        let before = cache.apply(ops)
        undoList.record(call: call, ops: ops, before: before)
        enqueue(call: call, ops: ops)
    }

    private func enqueue(call: String, ops: [WriteOp]) {
        queue.enqueue(WriteQueuedCall(pageId: pageId, call: call, baseRev: cache.rev, ops: ops, enqueued: Date()))
        pendingCalls = queue.calls(forPage: pageId).count
        scheduleFlush()
    }

    func scheduleFlush(after delay: Duration = WritePageSession.flushDelay) {
        flushTask?.cancel()
        flushTask = Task { [weak self] in
            if delay > .zero { try? await Task.sleep(for: delay) }
            guard !Task.isCancelled else { return }
            // Its own task, so the next stroke does not cancel a save on its way.
            Task { await self?.flush() }
        }
    }

    /// 4xx answers that say "not now" and nothing about the call itself.
    nonisolated static func refusesCall(_ status: Int) -> Bool {
        (400..<500).contains(status) && ![408, 425, 429].contains(status)
    }

    /// Sends queued calls for this page in order. Stops at the first network
    /// failure and tries again later; the queue stays on disk meanwhile.
    func flush() async {
        guard !isFlushing else { return }
        isFlushing = true
        defer {
            isFlushing = false
            pendingCalls = queue.calls(forPage: pageId).count
        }
        while let next = queue.first(forPage: pageId) {
            let prior = cache.rev
            let request = WriteOpsRequest(baseRev: next.baseRev, clientId: clientId, call: next.call, dryRun: nil, ops: next.ops)
            let result: WriteOpsResult
            do {
                result = try await sync.postOps(pageId, request)
            } catch WriteSyncError.http(let status, _) where Self.refusesCall(status) {
                // The server will never take this call; drop it and resync.
                queue.remove(sent: next)
                await catchUp(forceReload: true)
                continue
            } catch {
                isOffline = true
                if !isClosed {
                    scheduleFlush(after: nextRetry)
                    nextRetry = min(nextRetry * 2, Self.retryLimit)
                }
                return
            }
            isOffline = false
            nextRetry = Self.retryDelay
            queue.remove(sent: next)
            stamp(next.ops, rev: result.rev)
            var change = WriteChange()
            // A skipped op left the server copy in place (an edit of something already deleted).
            for s in result.skipped ?? [] {
                if let current = s.current, !current.isDeleted {
                    cache.apply([.put(current)])
                    change.upserted.append(current)
                } else {
                    cache.apply([.del(s.id)])
                    change.removed.append(s.id)
                }
            }
            if result.rev > prior + 1 {
                await catchUp()
            } else {
                cache.setRev(result.rev)
                rev = cache.rev
            }
            if !change.isEmpty { onChange?(change) }
        }
        try? cache.save(directory: directory)
    }

    /// Notes the rev the server gave these strokes, so an older snapshot that is
    /// missing them does not take them off the page.
    private func stamp(_ ops: [WriteOp], rev: Int) {
        for case .put(let sent, _) in ops where sent.type == .stroke {
            guard var o = cache.object(sent.id), WriteUndoEntry.sameContent(o, sent) else { continue }
            o.rev = rev
            cache.apply([.put(o)])
        }
    }

    // MARK: Remote edits

    func handle(_ event: WriteServerEvent) {
        guard event.pageId == pageId, event.rev > cache.rev else { return }
        Task { await catchUp() }
    }

    /// Pulls ops since the cached rev. On `reload`, refetches only the stale tiles.
    func catchUp(forceReload: Bool = false) async {
        if isCatchingUp {
            catchUpAgain = true
            return
        }
        isCatchingUp = true
        defer { isCatchingUp = false }
        repeat {
            catchUpAgain = false
            do {
                var change = WriteChange()
                if forceReload {
                    let snap = try await sync.openPage(pageId)
                    // A stroke saved after this snapshot was taken is not refused, only newer.
                    let mentioned = Set(snap.tiles.flatMap(\.objects).map(\.id))
                    let newer = cache.objects.filter { $0.type == .stroke && ($0.rev ?? 0) > snap.page.rev && !mentioned.contains($0.id) }
                    cache.removeTiles(Array(cache.tiles.keys))
                    cache.updateManifest(snap.page)
                    cache.replaceTiles(snap.tiles)
                    retainLocalStrokes(newer)
                    rev = cache.rev
                    change.reloaded = true
                    change.authoritative = true
                    change = mergeQueued(into: change)
                    onChange?(change)
                    isOffline = false
                    continue
                }
                let res = try await sync.opsSince(pageId, rev: cache.rev)
                // Saves that finished meanwhile moved the page past this answer. It
                // could only bring back an older copy of what they changed.
                if res.rev < cache.rev { continue }
                // The rev moved and the journal named nothing. A stale journal
                // read does this. The page snapshot has the agent's text.
                // A stroke already on the canvas that this snapshot never
                // mentions stays. The snapshot is behind that stroke. A
                // tombstone still removes it.
                if (res.ops ?? []).isEmpty && res.pageSets.isEmpty && res.reload != true && res.rev > cache.rev {
                    let snap = try await sync.openPage(pageId)
                    let incoming = snap.tiles.flatMap(\.objects)
                    let keep = canvasStrokes(replacing: Set(cache.tiles.keys), incoming: incoming)
                    cache.removeTiles(Array(cache.tiles.keys))
                    cache.updateManifest(snap.page)
                    cache.replaceTiles(snap.tiles)
                    retainLocalStrokes(keep)
                    rev = cache.rev
                    change.reloaded = true
                    change = mergeQueued(into: change)
                    onChange?(change)
                    isOffline = false
                    continue
                }
                if res.reload == true {
                    let serverRevs = res.tiles ?? [:]
                    let (stale, gone) = cache.staleKeys(serverRevs: serverRevs)
                    let fresh = stale.isEmpty ? [] : try await sync.tiles(pageId, keys: stale)
                    let keep = canvasStrokes(replacing: Set(stale), incoming: fresh.flatMap(\.objects))
                    cache.removeTiles(gone)
                    cache.replaceTiles(fresh)
                    retainLocalStrokes(keep)
                    change.reloaded = true
                } else {
                    let journal = (res.ops ?? []).filter { entry in
                        guard case .put(let incoming, _) = entry.op else { return true }
                        guard incoming.type == .stroke, !incoming.isDeleted,
                              let local = cache.object(incoming.id), local.type == .stroke, !local.isDeleted else { return true }
                        return !Self.strokeIsNewer(local, than: incoming)
                    }
                    let ops = journal.map(\.op)
                    cache.apply(ops)
                    for j in journal {
                        change.origins[j.op.objectId] = WriteEditOrigin(by: j.by, call: j.call)
                    }
                    for op in ops {
                        switch op {
                        case .put(let o, _):
                            if o.isDeleted { change.removed.append(o.id) } else { change.upserted.append(o) }
                        case .del(let id, _): change.removed.append(id)
                        }
                    }
                }
                // Page ops come with either branch; a reload refetches tiles, not the manifest.
                if let bg = res.pageSets.compactMap(\.background).last {
                    var page = cache.page
                    page.background = bg
                    cache.updateManifest(page)
                    change.background = bg.hex
                }
                cache.setRev(res.rev)
                rev = cache.rev
                change = mergeQueued(into: change)
                if !change.isEmpty { onChange?(change) }
                isOffline = false
            } catch {
                isOffline = true
                return
            }
        } while catchUpAgain
        try? cache.save(directory: directory)
    }

    /// True when `local` is the later copy of a stroke. A tombstone is not compared here.
    static func strokeIsNewer(_ local: WriteObject, than incoming: WriteObject) -> Bool {
        let lu = local.updated ?? ""
        let iu = incoming.updated ?? ""
        if !lu.isEmpty, !iu.isEmpty, lu != iu { return lu > iu }
        if (local.rev ?? 0) != (incoming.rev ?? 0) { return (local.rev ?? 0) > (incoming.rev ?? 0) }
        if !lu.isEmpty, !iu.isEmpty { return (local.pts?.count ?? 0) > (incoming.pts?.count ?? 0) }
        return false
    }

    /// Live strokes on tiles this reload is about to replace, when the incoming
    /// tile never mentions them or only has an older copy. A tombstone still
    /// drops the stroke. Strokes on a tile the server dropped stay dropped.
    private func canvasStrokes(replacing keys: Set<WriteTileKey>, incoming: [WriteObject]) -> [WriteObject] {
        guard !keys.isEmpty else { return [] }
        let byId = Dictionary(incoming.map { ($0.id, $0) }, uniquingKeysWith: { a, b in
            Self.strokeIsNewer(a, than: b) ? a : b
        })
        return cache.objects.filter { object in
            guard object.type == .stroke, object.faded != true else { return false }
            if let other = byId[object.id] {
                if other.isDeleted || other.faded == true { return false }
                if !Self.strokeIsNewer(object, than: other) { return false }
            }
            let home = cache.tiles.first { pair in
                pair.value.objects.contains { $0.id == object.id }
            }?.key
            guard let home else { return false }
            return keys.contains(home)
        }
    }

    /// Puts strokes back into the cache without queueing them again.
    func retainLocalStrokes(_ strokes: [WriteObject]) {
        guard !strokes.isEmpty else { return }
        cache.apply(strokes.map { .put($0) })
    }

    /// Queued ops the server has not seen yet stay on top of remote state.
    private func mergeQueued(into change: WriteChange) -> WriteChange {
        var change = change
        let ops = queue.calls(forPage: pageId).flatMap(\.ops)
        guard !ops.isEmpty else { return change }
        cache.apply(ops)
        for op in ops {
            switch op {
            case .put(let o, _):
                change.removed.removeAll { $0 == o.id }
                change.upserted.removeAll { $0.id == o.id }
                change.upserted.append(o)
            case .del(let id, _):
                change.upserted.removeAll { $0.id == id }
                if !change.removed.contains(id) { change.removed.append(id) }
            }
        }
        return change
    }

    private func reapplyQueued() {
        let ops = queue.calls(forPage: pageId).flatMap(\.ops)
        if !ops.isEmpty { cache.apply(ops) }
    }

    // MARK: Undo and redo

    /// Undoes the iPad's last call: locally right away, then on the server.
    /// When the local list is empty it walks back through `history?by=ipad&since=7d`.
    /// Returns false when there is nothing left to undo.
    @discardableResult
    func undo() async throws -> Bool {
        if let entry = undoList.popUndo() {
            try await undo(entry)
            return true
        }
        let since = WriteDrawingConverter.isoString(Date().addingTimeInterval(-Self.historyWindow))
        let calls = try await sync.history(pageId, by: Self.iPadAuthor, since: since, limit: 100)
        let known = undoList.knownCalls
        let target = calls
            .filter { $0.by == Self.iPadAuthor && $0.call.hasPrefix("ipad:") && $0.undone != true && !known.contains($0.call) }
            .max { ($0.rev ?? 0, $0.at ?? "") < ($1.rev ?? 0, $1.at ?? "") }
        guard let target else { return false }
        try await undo(WriteUndoEntry(call: target.call, ops: [], before: []))
        return true
    }

    private func undo(_ entry: WriteUndoEntry) async throws {
        var change = WriteChange()
        if !entry.isServerOnly {
            let (ops, skipped) = entry.inverseOps(current: cache.object)
            cache.apply(ops)
            change = Self.change(for: ops)
            change.skipped = skipped
        }
        var done = entry
        if queue.calls(forPage: pageId).contains(where: { $0.call == entry.call }) {
            // Never reached the server: drop it from the queue instead.
            queue.remove(call: entry.call, pageId: pageId)
            pendingCalls = queue.calls(forPage: pageId).count
            done.undoCall = nil
            undoList.pushRedo(done)
            if !change.isEmpty { onChange?(change) }
            return
        }
        await flush()
        do {
            let result = try await sync.undo(pageId, WriteUndoRequest(call: entry.call))
            // No new call means every step was skipped; there is nothing to redo.
            if let undoCall = result.call {
                done.undoCall = undoCall
                undoList.pushRedo(done)
            }
            if let skipped = result.skipped, !skipped.isEmpty {
                change.skipped = Array(Set(change.skipped + skipped.map(\.id)))
            }
            if !change.isEmpty { onChange?(change) }
            await catchUp(forceReload: !(result.skipped ?? []).isEmpty)
        } catch {
            // Put the call back so the user can try again.
            if !entry.isServerOnly {
                let (redo, _) = entry.flipped.inverseOps(current: cache.object)
                cache.apply(redo)
            }
            undoList.pushUndo(entry)
            throw error
        }
    }

    @discardableResult
    func redo() async throws -> Bool {
        guard let entry = undoList.popRedo() else { return false }
        var change = WriteChange()
        if !entry.isServerOnly {
            let (ops, skipped) = entry.flipped.inverseOps(current: cache.object)
            cache.apply(ops)
            change = Self.change(for: ops)
            change.skipped = skipped
        }
        guard let undoCall = entry.undoCall else {
            // Undone before it was ever sent: queue it again under its own id.
            var again = entry
            again.undoCall = nil
            undoList.pushUndo(again)
            enqueue(call: entry.call, ops: entry.ops)
            if !change.isEmpty { onChange?(change) }
            return true
        }
        do {
            let result = try await sync.undo(pageId, WriteUndoRequest(call: undoCall))
            if let redoCall = result.call {
                var again = entry
                again.call = redoCall
                again.undoCall = nil
                undoList.pushUndo(again)
            }
            if let skipped = result.skipped, !skipped.isEmpty {
                change.skipped = Array(Set(change.skipped + skipped.map(\.id)))
            }
            if !change.isEmpty { onChange?(change) }
            await catchUp(forceReload: !(result.skipped ?? []).isEmpty)
            return true
        } catch {
            if !entry.isServerOnly {
                let (back, _) = entry.inverseOps(current: cache.object)
                cache.apply(back)
            }
            undoList.pushRedo(entry)
            throw error
        }
    }

    var canRedo: Bool { !undoList.redoStack.isEmpty }

    /// Undoes another author's call, such as the agent edit behind an Undo chip,
    /// then pulls the result. It is not on the iPad's undo list, so there is no redo.
    @discardableResult
    func undoRemote(call: String) async throws -> WriteUndoResult {
        await flush()
        let result = try await sync.undo(pageId, WriteUndoRequest(call: call))
        await catchUp()
        return result
    }

    private static func change(for ops: [WriteOp]) -> WriteChange {
        var c = WriteChange()
        for op in ops {
            switch op {
            case .put(let o, _): c.upserted.append(o)
            case .del(let id, _): c.removed.append(id)
            }
        }
        return c
    }
}

extension WriteOpQueue {
    static let shared = WriteOpQueue()
}

// MARK: - Launch replay

enum WriteQueueReplay {
    /// Flushes queued calls for pages that are not open, e.g. on launch.
    /// Stops at the first network failure.
    @MainActor
    static func flushAll(queue: WriteOpQueue = .shared, sync: WriteSyncing, clientId: String = WriteLocalStore.clientId) async {
        while let next = queue.calls.first {
            if let open = WriteLiveEvents.session(for: next.pageId) {
                await open.flush()
                if queue.calls.first == next { return }
                continue
            }
            let request = WriteOpsRequest(baseRev: next.baseRev, clientId: clientId, call: next.call, dryRun: nil, ops: next.ops)
            do {
                _ = try await sync.postOps(next.pageId, request)
            } catch WriteSyncError.http(let status, _) where WritePageSession.refusesCall(status) {
            } catch {
                return
            }
            queue.remove(sent: next)
        }
    }
}

// MARK: - SSE hook

/// Routes `write` events from `/api/home/events` to open pages.
/// G4 calls `WriteLiveEvents.ingest(data)` from `EducationStore.ingestSSEPayload`.
@MainActor
enum WriteLiveEvents {
    private final class Weak {
        weak var session: WritePageSession?
        init(_ s: WritePageSession) { session = s }
    }

    private static var sessions: [String: Weak] = [:]

    /// Last event seen per page, for a page opened just after the event.
    private(set) static var lastEvent: [String: WriteServerEvent] = [:]

    static func register(_ session: WritePageSession) {
        sessions[session.pageId] = Weak(session)
    }

    static func unregister(_ session: WritePageSession) {
        if sessions[session.pageId]?.session === session { sessions[session.pageId] = nil }
    }

    static func session(for pageId: String) -> WritePageSession? {
        sessions[pageId]?.session
    }

    /// Decodes an SSE `data:` payload. Nil when it is not a `write` event.
    nonisolated static func decode(_ data: String) -> WriteServerEvent? {
        guard let raw = data.data(using: .utf8),
              let event = try? JSONDecoder().decode(WriteServerEvent.self, from: raw),
              event.type == "write" else { return nil }
        return event
    }

    /// Returns true when the payload was a `write` event (handled or not).
    @discardableResult
    static func ingest(_ data: String) -> Bool {
        guard let event = decode(data) else { return false }
        // Several stores follow the same stream. The first one already routed it.
        if lastEvent[event.pageId] == event { return true }
        lastEvent[event.pageId] = event
        session(for: event.pageId)?.handle(event)
        return true
    }
}
