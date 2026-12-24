import PencilKit
import XCTest
@testable import WriteModel

/// O2 acceptance checks from docs/write-tab-plan.md.
final class WriteAcceptanceTests: XCTestCase {
    private var dir: URL!

    override func setUp() {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("write-tests-\(UUID().uuidString)")
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: dir)
    }

    // MARK: Fixtures

    static func stroke(_ id: String, x: Double, y: Double, color: String = "#1c1c1c", seed: UInt32 = 7, t0: String = "2026-12-01T02:11:04.120Z", z: String = "a0") -> WriteObject {
        var o = WriteObject(id: id, type: .stroke)
        o.rev = 1
        o.by = "ipad"
        o.z = z
        o.ink = "pen"
        o.color = color
        o.width = 2.5
        o.seed = seed
        o.t0 = t0
        o.pts = [[x, y, 0.42], [x + 8.37, y + 10.51, 0.61], [x + 20.83, y + 7.71, 0.33]]
        o.dt = [0, 8, 16]
        o.az = [0.4, 0.41, 0.41]
        o.alt = [1.1, 1.1, 1.08]
        o.bbox = [x - 1.25, y - 1.25, x + 22.08, y + 11.76]
        return o
    }

    static func page(rev: Int, tiles: [String] = ["0_0"]) -> WritePage {
        WritePage(schema: 1, id: "p1", title: "T", created: nil, updated: nil, unit: "pt", tile: 2048, rev: rev,
                  bounds: nil, home: [0, 0, 1], background: nil, tiles: tiles, assets: nil, agentic: nil)
    }

    // MARK: JSON -> PKDrawing -> JSON

    func testDrawingRoundTripKeepsIdsColorsAndPoints() throws {
        var hl = Self.stroke("01HIGHLIGHT0000000000000000", x: -300.25, y: 4100.5, color: "#ffd43b59", seed: 99, t0: "2026-12-01T02:12:00.500Z", z: "a1")
        hl.ink = "marker"
        hl.dt = nil; hl.az = nil; hl.alt = nil
        let objects = [Self.stroke("01PEN000000000000000000000", x: 120.2, y: 340.5), hl]

        let (drawing, table) = WriteDrawingConverter.drawing(from: objects)
        XCTAssertEqual(drawing.strokes.count, 2)

        // Through PencilKit's own serialization too, as the canvas would.
        let reloaded = try PKDrawing(data: drawing.dataRepresentation())
        for (orig, s) in zip(objects, reloaded.strokes) {
            let id = try XCTUnwrap(table.id(for: s))
            XCTAssertEqual(id, orig.id)
            let back = WriteDrawingConverter.object(from: s, base: try XCTUnwrap(table.objects[id]))
            XCTAssertEqual(back.id, orig.id)
            XCTAssertEqual(back.color, orig.color)
            XCTAssertEqual(back.ink, orig.ink)
            XCTAssertEqual(back.seed, orig.seed)
            XCTAssertEqual(back.t0, orig.t0)
            XCTAssertEqual(back.z, orig.z)
            let (a, b) = (try XCTUnwrap(orig.pts), try XCTUnwrap(back.pts))
            XCTAssertEqual(a.count, b.count)
            for (p, q) in zip(a, b) {
                XCTAssertEqual(p[0], q[0], accuracy: 0.05)
                XCTAssertEqual(p[1], q[1], accuracy: 0.05)
                XCTAssertEqual(p[2], q[2], accuracy: 0.01)
            }
            XCTAssertEqual(back.width ?? 0, orig.width ?? 0, accuracy: 0.01)
            if let dt = orig.dt { XCTAssertEqual(back.dt ?? [], dt) } else { XCTAssertNil(back.dt) }
        }
    }

    func testContentOriginShiftsCanvasButNotPageCoordinates() throws {
        let o = Self.stroke("01S", x: -500, y: -20)
        let origin = CGPoint(x: -1000, y: -400)
        let s = try XCTUnwrap(WriteDrawingConverter.stroke(from: o, contentOrigin: origin))
        XCTAssertEqual(s.path.first?.location.x ?? 0, 500, accuracy: 0.001)
        let back = WriteDrawingConverter.object(from: s, base: o, contentOrigin: origin)
        XCTAssertEqual(back.pts?.first?[0] ?? 0, -500, accuracy: 0.05)
    }

    func testDiffFindsAddedMovedAndErasedStrokes() throws {
        let a = Self.stroke("01A", x: 10, y: 10, seed: 1)
        let b = Self.stroke("01B", x: 50, y: 50, seed: 2, z: "a1")
        var (drawing, table) = WriteDrawingConverter.drawing(from: [a, b])

        // Lasso move of A, erase of B, one new stroke.
        var strokes = drawing.strokes
        strokes[0].transform = CGAffineTransform(translationX: 100, y: 0)
        strokes.remove(at: 1)
        let pt = PKStrokePoint(location: CGPoint(x: 5, y: 5), timeOffset: 0, size: CGSize(width: 3, height: 3), opacity: 1, force: 1, azimuth: 0, altitude: .pi / 2)
        strokes.append(PKStroke(ink: PKInk(.pen, color: .red), path: PKStrokePath(controlPoints: [pt, pt], creationDate: Date()), transform: .identity, mask: nil, randomSeed: 3))
        drawing = PKDrawing(strokes: strokes)

        let diff = WriteDrawingConverter.diff(drawing, table: &table, topZ: "a1")
        XCTAssertEqual(diff.changed.map(\.id), ["01A"])
        XCTAssertEqual(diff.changed.first?.pts?.first?[0] ?? 0, 110, accuracy: 0.05)
        XCTAssertEqual(diff.removed, ["01B"])
        XCTAssertEqual(diff.added.count, 1)
        XCTAssertEqual(diff.added.first?.color, "#ff0000")
        XCTAssertGreaterThan(diff.added.first?.z ?? "", "a1")

        // Diffing again is empty: the table now matches the drawing.
        XCTAssertTrue(WriteDrawingConverter.diff(drawing, table: &table).isEmpty)
    }

    // MARK: Op queue persistence

    func testOpQueueSurvivesKillAndReplays() async throws {
        let call = WriteQueuedCall(pageId: "p1", call: "ipad:01A", baseRev: 4, ops: [.put(Self.stroke("01A", x: 1, y: 1))], enqueued: Date())
        do {
            let q = WriteOpQueue(directory: dir)
            q.enqueue(call)
            q.enqueue(WriteQueuedCall(pageId: "p1", call: "ipad:01B", baseRev: 4, ops: [.del("01Z")], enqueued: Date()))
        }
        // A fresh instance is what a relaunch (or reinstall over the old build) sees.
        let reopened = WriteOpQueue(directory: dir)
        XCTAssertEqual(reopened.calls.map(\.call), ["ipad:01A", "ipad:01B"])
        XCTAssertEqual(reopened.calls.first, call)

        let fake = FakeSync(page: Self.page(rev: 4))
        await WriteQueueReplay.flushAll(queue: reopened, sync: fake, clientId: "test")
        XCTAssertEqual(fake.posted.map(\.call), ["ipad:01A", "ipad:01B"])
        XCTAssertEqual(fake.posted.first?.clientId, "test")
        XCTAssertTrue(WriteOpQueue(directory: dir).isEmpty)
    }

    @MainActor
    func testOfflineCommitStaysQueuedThenFlushes() async throws {
        let fake = FakeSync(page: Self.page(rev: 4))
        fake.offline = true
        let queue = WriteOpQueue(directory: dir)
        let s = WritePageSession(pageId: "p1", cache: WriteTileCache(snapshot: fake.snapshot), sync: fake, queue: queue, directory: dir, clientId: "c")
        s.commit([.put(Self.stroke("01A", x: 1, y: 1))], call: "ipad:01A")
        await s.flush()
        XCTAssertTrue(s.isOffline)
        XCTAssertEqual(WriteOpQueue(directory: dir).calls.count, 1)
        XCTAssertNotNil(s.cache.object("01A"))

        fake.offline = false
        await s.flush()
        XCTAssertEqual(fake.posted.map(\.call), ["ipad:01A"])
        XCTAssertEqual(s.rev, 5)
        XCTAssertTrue(WriteOpQueue(directory: dir).isEmpty)
        s.close()
    }

    // MARK: Reload

    @MainActor
    func testReloadRefetchesOnlyStaleTiles() async throws {
        let t00 = WriteTile(key: WriteTileKey(tx: 0, ty: 0), rev: 10, objects: [Self.stroke("01A", x: 10, y: 10)])
        let t01 = WriteTile(key: WriteTileKey(tx: 0, ty: 1), rev: 12, objects: [Self.stroke("01B", x: 10, y: 2100)])
        let t10 = WriteTile(key: WriteTileKey(tx: 1, ty: 0), rev: 8, objects: [Self.stroke("01C", x: 2100, y: 10)])
        let fake = FakeSync(page: Self.page(rev: 12, tiles: ["0_0", "0_1", "1_0"]), tiles: [t00, t01, t10])
        let s = WritePageSession(pageId: "p1", cache: WriteTileCache(snapshot: fake.snapshot), sync: fake, queue: WriteOpQueue(directory: dir), directory: dir, clientId: "c")

        // Server moved on: 0_1 changed, 1_0 emptied, 0_0 untouched, new 2_2.
        var fresh01 = t01
        fresh01.rev = 30
        fresh01.objects.append(Self.stroke("01D", x: 50, y: 2200))
        let t22 = WriteTile(key: WriteTileKey(tx: 2, ty: 2), rev: 29, objects: [Self.stroke("01E", x: 4200, y: 4200)])
        fake.serverTiles = ["0_1": fresh01, "2_2": t22]
        fake.sinceResponse = WriteOpsSince(rev: 30, ops: nil, reload: true, tiles: ["0_0": 10, "0_1": 30, "2_2": 29])

        var changes: [WriteChange] = []
        s.onChange = { changes.append($0) }
        s.handle(WriteServerEvent(type: "write", pageId: "p1", rev: 30, by: "agent:s1", call: nil))
        await s.catchUp()

        XCTAssertEqual(fake.fetchedKeys, [["0_1", "2_2"]])
        XCTAssertEqual(s.rev, 30)
        XCTAssertNotNil(s.cache.object("01D"))
        XCTAssertNotNil(s.cache.object("01E"))
        XCTAssertNil(s.cache.object("01C"))
        XCTAssertNotNil(s.cache.object("01A"))
        XCTAssertTrue(changes.contains { $0.reloaded })
        s.close()
    }

    @MainActor
    func testOpsSinceAppliesRemoteOpsUnderPendingLocalOps() async throws {
        let fake = FakeSync(page: Self.page(rev: 5), tiles: [WriteTile(key: WriteTileKey(tx: 0, ty: 0), rev: 5, objects: [Self.stroke("01A", x: 10, y: 10)])])
        fake.offline = true
        let s = WritePageSession(pageId: "p1", cache: WriteTileCache(snapshot: fake.snapshot), sync: fake, queue: WriteOpQueue(directory: dir), directory: dir, clientId: "c")
        var mine = Self.stroke("01A", x: 300, y: 300)
        mine.color = "#ff0000"
        s.commit([.put(mine)], call: "ipad:01M")
        fake.offline = false
        var theirs = Self.stroke("01A", x: 600, y: 600)
        theirs.by = "agent:s"
        fake.sinceResponse = WriteOpsSince(rev: 6, ops: [
            WriteJournalOp(rev: 6, call: "c", by: "agent:s", op: .put(theirs)),
            WriteJournalOp(rev: 6, call: "c", by: "agent:s", op: .put(Self.stroke("01N", x: 40, y: 40))),
        ], reload: nil, tiles: nil)
        await s.catchUp()
        XCTAssertEqual(s.rev, 6)
        XCTAssertEqual(s.cache.object("01A")?.color, "#ff0000")
        XCTAssertNotNil(s.cache.object("01N"))
        s.close()
    }

    @MainActor
    func testEmptyJournalRefetchesTheOpenPage() async throws {
        let tile = WriteTile(key: WriteTileKey(tx: 0, ty: 0), rev: 5, objects: [Self.stroke("01A", x: 10, y: 10)])
        let fake = FakeSync(page: Self.page(rev: 5), tiles: [tile])
        let s = WritePageSession(pageId: "p1", cache: WriteTileCache(snapshot: fake.snapshot), sync: fake, queue: WriteOpQueue(directory: dir), directory: dir, clientId: "c")
        var answer = Self.stroke("01TXT", x: 400, y: 200)
        answer.by = "agent:s"
        var fresh = tile
        fresh.rev = 8
        fresh.objects.append(answer)
        fake.serverTiles["0_0"] = fresh
        fake.page.rev = 8
        fake.rev = 8
        fake.sinceResponse = WriteOpsSince(rev: 8, ops: [], reload: nil, tiles: nil)
        var changes: [WriteChange] = []
        s.onChange = { changes.append($0) }
        await s.catchUp()
        XCTAssertEqual(s.rev, 8)
        XCTAssertNotNil(s.cache.object("01TXT"))
        XCTAssertTrue(changes.contains { $0.reloaded })
        s.close()
    }

    /// A stale page snapshot is missing the stroke that just left the queue.
    /// Reloading it used to wipe that stroke off the canvas.
    @MainActor
    func testStaleSnapshotKeepsACanvasStrokeItNeverMentions() async throws {
        let kept = Self.stroke("01KEEP", x: 10, y: 10)
        let older = Self.stroke("01OLD", x: 40, y: 40, seed: 2, z: "a1")
        let tile = WriteTile(key: WriteTileKey(tx: 0, ty: 0), rev: 5, objects: [kept, older])
        let fake = FakeSync(page: Self.page(rev: 5), tiles: [tile])
        let s = WritePageSession(pageId: "p1", cache: WriteTileCache(snapshot: fake.snapshot), sync: fake, queue: WriteOpQueue(directory: dir), directory: dir, clientId: "c")
        var fresh = tile
        fresh.rev = 8
        fresh.objects = [older, Self.stroke("01NEW", x: 80, y: 80, seed: 3, z: "a2")]
        fake.serverTiles["0_0"] = fresh
        fake.page.rev = 8
        fake.rev = 8
        fake.sinceResponse = WriteOpsSince(rev: 8, ops: [], reload: nil, tiles: nil)
        await s.catchUp()
        XCTAssertEqual(s.rev, 8)
        XCTAssertNotNil(s.cache.object("01KEEP"))
        XCTAssertNotNil(s.cache.object("01NEW"))
        XCTAssertNotNil(s.cache.object("01OLD"))
        s.close()
    }

    /// The snapshot names the stroke, so its copy wins, including a delete.
    @MainActor
    func testStaleSnapshotWinsWhenItMentionsTheStroke() async throws {
        let kept = Self.stroke("01KEEP", x: 10, y: 10)
        let tile = WriteTile(key: WriteTileKey(tx: 0, ty: 0), rev: 5, objects: [kept])
        let fake = FakeSync(page: Self.page(rev: 5), tiles: [tile])
        let s = WritePageSession(pageId: "p1", cache: WriteTileCache(snapshot: fake.snapshot), sync: fake, queue: WriteOpQueue(directory: dir), directory: dir, clientId: "c")
        var updated = kept
        updated.color = "#ff0000"
        var tomb = Self.stroke("01GONE", x: 40, y: 40, seed: 2, z: "a1")
        let live = tomb
        var withLive = tile
        withLive.objects = [kept, live]
        s.cache.replaceTiles([withLive])
        tomb.deleted = true
        var fresh = tile
        fresh.rev = 8
        fresh.objects = [updated, tomb]
        fake.serverTiles["0_0"] = fresh
        fake.page.rev = 8
        fake.rev = 8
        fake.sinceResponse = WriteOpsSince(rev: 8, ops: [], reload: nil, tiles: nil)
        await s.catchUp()
        XCTAssertEqual(s.cache.object("01KEEP")?.color, "#ff0000")
        XCTAssertTrue(s.cache.object("01GONE")?.isDeleted ?? false)
        XCTAssertFalse(s.cache.objects.contains { $0.id == "01GONE" })
        s.close()
    }

    @MainActor
    func testReloadKeepsAStrokeTheFreshTileOmits() async throws {
        let kept = Self.stroke("01KEEP", x: 10, y: 10)
        let tile = WriteTile(key: WriteTileKey(tx: 0, ty: 0), rev: 5, objects: [kept])
        let fake = FakeSync(page: Self.page(rev: 5), tiles: [tile])
        let s = WritePageSession(pageId: "p1", cache: WriteTileCache(snapshot: fake.snapshot), sync: fake, queue: WriteOpQueue(directory: dir), directory: dir, clientId: "c")
        var fresh = tile
        fresh.rev = 9
        fresh.objects = [Self.stroke("01NEW", x: 80, y: 80, seed: 3, z: "a2")]
        fake.serverTiles["0_0"] = fresh
        fake.sinceResponse = WriteOpsSince(rev: 9, ops: nil, reload: true, tiles: ["0_0": 9])
        await s.catchUp()
        XCTAssertNotNil(s.cache.object("01KEEP"))
        XCTAssertNotNil(s.cache.object("01NEW"))
        s.close()
    }

    /// A refused stroke is already out of the queue. Putting it back would stick it on the page.
    @MainActor
    func testForceReloadDropsAStrokeTheSnapshotOmits() async throws {
        let kept = Self.stroke("01KEEP", x: 10, y: 10)
        let tile = WriteTile(key: WriteTileKey(tx: 0, ty: 0), rev: 5, objects: [kept])
        let fake = FakeSync(page: Self.page(rev: 5), tiles: [tile])
        let s = WritePageSession(pageId: "p1", cache: WriteTileCache(snapshot: fake.snapshot), sync: fake, queue: WriteOpQueue(directory: dir), directory: dir, clientId: "c")
        var fresh = tile
        fresh.rev = 6
        fresh.objects = []
        fake.serverTiles["0_0"] = fresh
        fake.page.rev = 6
        await s.catchUp(forceReload: true)
        XCTAssertNil(s.cache.object("01KEEP"))
        s.close()
    }

    /// The tile came back, and it names the stroke, but the body is the copy from before this stroke.
    @MainActor
    func testStaleSnapshotDoesNotReplaceANewerStroke() async throws {
        var newer = Self.stroke("01KEEP", x: 10, y: 10, color: "#00ff00")
        newer.updated = "2026-12-02T03:00:00.000Z"
        let tile = WriteTile(key: WriteTileKey(tx: 0, ty: 0), rev: 5, objects: [newer])
        let fake = FakeSync(page: Self.page(rev: 5), tiles: [tile])
        let s = WritePageSession(pageId: "p1", cache: WriteTileCache(snapshot: fake.snapshot), sync: fake, queue: WriteOpQueue(directory: dir), directory: dir, clientId: "c")
        var older = newer
        older.updated = "2026-12-01T03:00:00.000Z"
        older.color = "#ff0000"
        var fresh = tile
        fresh.rev = 8
        fresh.objects = [older]
        fake.serverTiles["0_0"] = fresh
        fake.page.rev = 8
        fake.rev = 8
        fake.sinceResponse = WriteOpsSince(rev: 8, ops: [], reload: nil, tiles: nil)
        await s.catchUp()
        XCTAssertEqual(s.cache.object("01KEEP")?.color, "#00ff00")
        s.close()
    }

    /// A journal line can be the previous put of a stroke that is already on the page.
    @MainActor
    func testOlderJournalPutDoesNotReplaceANewerStroke() async throws {
        var newer = Self.stroke("01KEEP", x: 10, y: 10, color: "#00ff00")
        newer.updated = "2026-12-02T03:00:00.000Z"
        let tile = WriteTile(key: WriteTileKey(tx: 0, ty: 0), rev: 5, objects: [newer])
        let fake = FakeSync(page: Self.page(rev: 5), tiles: [tile])
        let s = WritePageSession(pageId: "p1", cache: WriteTileCache(snapshot: fake.snapshot), sync: fake, queue: WriteOpQueue(directory: dir), directory: dir, clientId: "c")
        var older = newer
        older.updated = "2026-12-01T03:00:00.000Z"
        older.color = "#ff0000"
        fake.sinceResponse = WriteOpsSince(rev: 8, ops: [WriteJournalOp(rev: 8, call: "ipad:old", by: "ipad", op: .put(older))])
        await s.catchUp()
        XCTAssertEqual(s.cache.object("01KEEP")?.color, "#00ff00")
        var remote = newer
        remote.updated = "2026-12-03T03:00:00.000Z"
        remote.color = "#0000ff"
        fake.sinceResponse = WriteOpsSince(rev: 9, ops: [WriteJournalOp(rev: 9, call: "ipad:new", by: "ipad", op: .put(remote))])
        await s.catchUp()
        XCTAssertEqual(s.cache.object("01KEEP")?.color, "#0000ff")
        s.close()
    }

    // MARK: Saving under fast writing

    @MainActor
    private func session(_ fake: FakeSync, _ queue: WriteOpQueue) -> WritePageSession {
        WritePageSession(pageId: "p1", cache: WriteTileCache(snapshot: fake.snapshot), sync: fake, queue: queue, directory: dir, clientId: "c")
    }

    /// Ops that join a call while the server is answering for its first part were
    /// dropped with it, so they showed on the iPad and were never saved.
    @MainActor
    func testStrokeThatJoinsACallOnItsWayIsStillSent() async throws {
        let fake = FakeSync(page: Self.page(rev: 5))
        let queue = WriteOpQueue(directory: dir)
        let s = session(fake, queue)
        s.commit([.put(Self.stroke("01FIRST", x: 10, y: 10))], call: "ipad:A")
        fake.beforeReply = { [weak s] in s?.commit([.put(Self.stroke("01SECOND", x: 40, y: 10, seed: 2))], call: "ipad:A") }
        await s.flush()
        XCTAssertEqual(fake.posted.flatMap(\.ops).map(\.objectId), ["01FIRST", "01SECOND"])
        XCTAssertTrue(queue.isEmpty)
        s.close()
    }

    /// Each new stroke used to cancel the save already on its way.
    @MainActor
    func testNextStrokeDoesNotCancelASave() async throws {
        let fake = FakeSync(page: Self.page(rev: 5))
        fake.replyDelay = .milliseconds(200)
        let s = session(fake, WriteOpQueue(directory: dir))
        s.commit([.put(Self.stroke("01FIRST", x: 10, y: 10))])
        try await Task.sleep(for: WritePageSession.flushDelay + .milliseconds(80))
        s.commit([.put(Self.stroke("01SECOND", x: 40, y: 10, seed: 2))])
        try await Task.sleep(for: .milliseconds(900))
        XCTAssertEqual(fake.posted.count, 2, "nothing is sent twice")
        XCTAssertFalse(s.isOffline)
        s.close()
    }

    @MainActor
    func testAFailedSaveIsSentAgainWithoutAnotherStroke() async throws {
        let fake = FakeSync(page: Self.page(rev: 5))
        let queue = WriteOpQueue(directory: dir)
        let s = session(fake, queue)
        fake.offline = true
        s.commit([.put(Self.stroke("01FIRST", x: 10, y: 10))])
        await s.flush()
        XCTAssertFalse(queue.isEmpty)
        fake.offline = false
        try await Task.sleep(for: WritePageSession.retryDelay + .milliseconds(300))
        XCTAssertTrue(queue.isEmpty)
        s.close()
    }

    /// "Too many requests" is not a refusal. The stroke stays on the page and in the queue.
    @MainActor
    func testABusyServerDoesNotCostTheStroke() async throws {
        let fake = FakeSync(page: Self.page(rev: 5))
        let queue = WriteOpQueue(directory: dir)
        let s = session(fake, queue)
        fake.failure = WriteSyncError.http(status: 429, body: "")
        s.commit([.put(Self.stroke("01FIRST", x: 10, y: 10))])
        await s.flush()
        XCTAssertNotNil(s.cache.object("01FIRST"))
        XCTAssertEqual(queue.calls.count, 1)
        s.close()
    }

    /// The answer to `ops?since` was made before the erase and arrives after it was saved.
    @MainActor
    func testALateAnswerDoesNotBringBackAnErasedStroke() async throws {
        let fake = FakeSync(page: Self.page(rev: 5))
        let s = session(fake, WriteOpQueue(directory: dir))
        s.commit([.put(Self.stroke("01GONE", x: 10, y: 10))])
        await s.flush()
        var old = Self.stroke("01GONE", x: 10, y: 10)
        old.rev = 6
        old.updated = "2027-01-01T00:00:00.000Z"
        fake.sinceResponse = WriteOpsSince(rev: 6, ops: [WriteJournalOp(rev: 6, call: "ipad:x", by: "ipad", op: .put(old))])
        fake.beforeSince = { [weak s] in
            s?.commit([.del("01GONE")])
            await s?.flush()
        }
        await s.catchUp()
        XCTAssertNil(s.cache.object("01GONE"))
        s.close()
    }

    /// A snapshot taken before a stroke was saved is older than the stroke, not a refusal of it.
    @MainActor
    func testAForcedReloadKeepsAStrokeSavedAfterItsSnapshot() async throws {
        let fake = FakeSync(page: Self.page(rev: 5))
        let queue = WriteOpQueue(directory: dir)
        let s = session(fake, queue)
        s.commit([.put(Self.stroke("01NEW", x: 10, y: 10))])
        await s.flush()
        XCTAssertTrue(queue.isEmpty)
        await s.catchUp(forceReload: true)
        XCTAssertNotNil(s.cache.object("01NEW"))
        s.close()
    }

    func testStrokesWithoutASeedKeepApart() {
        let imported = (0..<5).map { i -> WriteObject in
            var o = Self.stroke("01IMPORT\(i)", x: Double(i) * 30, y: 10)
            o.seed = nil
            o.t0 = nil
            o.updated = "2026-12-01T00:00:00.000Z"
            return o
        }
        var (drawing, table) = WriteDrawingConverter.drawing(from: imported)
        XCTAssertEqual(Set(drawing.strokes.map(WriteStrokeKey.init)).count, 5)
        XCTAssertTrue(WriteDrawingConverter.diff(drawing, table: &table).isEmpty)
    }

    // MARK: Undo

    @MainActor
    func testUndoWalksPastLocalListIntoServerHistory() async throws {
        let older = Self.stroke("01OLD", x: 10, y: 10)
        let fake = FakeSync(page: Self.page(rev: 20), tiles: [WriteTile(key: WriteTileKey(tx: 0, ty: 0), rev: 20, objects: [older])])
        fake.history = [
            WriteHistoryCall(call: "ipad:01H1", by: "ipad", at: "2026-11-25T10:00:00.000Z", rev: 11, undone: false),
            WriteHistoryCall(call: "ipad:01H2", by: "ipad", at: "2026-11-26T10:00:00.000Z", rev: 15, undone: false),
            WriteHistoryCall(call: "ipad:01H3", by: "ipad", at: "2026-11-27T10:00:00.000Z", rev: 18, undone: true),
        ]
        let s = WritePageSession(pageId: "p1", cache: WriteTileCache(snapshot: fake.snapshot), sync: fake, queue: WriteOpQueue(directory: dir), directory: dir, clientId: "c")

        let fresh = Self.stroke("01NEW", x: 70, y: 70)
        s.commit([.put(fresh)], call: "ipad:01L")
        await s.flush()
        fake.sinceResponse = WriteOpsSince(rev: fake.rev, ops: [], reload: nil, tiles: nil)

        // 1: local. Inverse applies right away, then the server undo.
        do { let ok = try await s.undo(); XCTAssertTrue(ok) }
        XCTAssertNil(s.cache.object("01NEW"))
        XCTAssertEqual(fake.undone, ["ipad:01L"])

        // 2 and 3: local list is empty, so history, newest first, skipping undone calls.
        do { let ok = try await s.undo(); XCTAssertTrue(ok) }
        do { let ok = try await s.undo(); XCTAssertTrue(ok) }
        XCTAssertEqual(fake.undone, ["ipad:01L", "ipad:01H2", "ipad:01H1"])
        XCTAssertEqual(fake.historyQueries.first?.by, "ipad")
        XCTAssertTrue(fake.historyQueries.first?.since?.hasPrefix("20") == true)

        // Nothing left.
        do { let ok = try await s.undo(); XCTAssertFalse(ok) }

        // Redo the history call, then the local one.
        do { let ok = try await s.redo(); XCTAssertTrue(ok) }
        XCTAssertEqual(fake.undone.last, "undo:ipad:01H1")
        do { let ok = try await s.redo(); XCTAssertTrue(ok) }
        do { let ok = try await s.redo(); XCTAssertTrue(ok) }
        XCTAssertEqual(fake.undone.last, "undo:ipad:01L")
        XCTAssertNotNil(s.cache.object("01NEW"))
        s.close()
    }

    @MainActor
    func testUndoListSurvivesRelaunchAndSkipsObjectsChangedSince() async throws {
        let a = Self.stroke("01A", x: 10, y: 10)
        var moved = a
        moved.pts = moved.pts?.map { [$0[0] + 100, $0[1], $0[2]] }
        let fake = FakeSync(page: Self.page(rev: 3), tiles: [WriteTile(key: WriteTileKey(tx: 0, ty: 0), rev: 3, objects: [a])])
        do {
            let s = WritePageSession(pageId: "p1", cache: WriteTileCache(snapshot: fake.snapshot), sync: fake, queue: WriteOpQueue(directory: dir), directory: dir, clientId: "c")
            s.commit([.put(moved), .put(Self.stroke("01B", x: 20, y: 20))], call: "ipad:01MOVE")
            await s.flush()
            s.close()
        }
        // Relaunch: undo list comes back from Application Support. An agent has moved 01B since.
        let cache = WriteTileCache(snapshot: fake.snapshot)
        var agentB = Self.stroke("01B", x: 900, y: 900)
        agentB.by = "agent:s"
        cache.apply([.put(moved), .put(agentB)])
        let s = WritePageSession(pageId: "p1", cache: cache, sync: fake, queue: WriteOpQueue(directory: dir), directory: dir, clientId: "c")
        fake.sinceResponse = WriteOpsSince(rev: fake.rev, ops: [], reload: nil, tiles: nil)
        var skipped: [String] = []
        s.onChange = { skipped += $0.skipped }
        do { let ok = try await s.undo(); XCTAssertTrue(ok) }
        XCTAssertEqual(s.cache.object("01A")?.pts, a.pts)
        XCTAssertEqual(s.cache.object("01B")?.by, "agent:s")
        XCTAssertEqual(skipped, ["01B"])
        XCTAssertEqual(fake.undone, ["ipad:01MOVE"])
        s.close()
    }

    @MainActor
    func testUndoOfUnsentCallDropsItFromQueue() async throws {
        let fake = FakeSync(page: Self.page(rev: 1))
        fake.offline = true
        let s = WritePageSession(pageId: "p1", cache: WriteTileCache(snapshot: fake.snapshot), sync: fake, queue: WriteOpQueue(directory: dir), directory: dir, clientId: "c")
        s.commit([.put(Self.stroke("01A", x: 1, y: 1))], call: "ipad:01A")
        do { let ok = try await s.undo(); XCTAssertTrue(ok) }
        XCTAssertNil(s.cache.object("01A"))
        XCTAssertTrue(WriteOpQueue(directory: dir).isEmpty)
        XCTAssertTrue(fake.undone.isEmpty)
        do { let ok = try await s.redo(); XCTAssertTrue(ok) }
        XCTAssertNotNil(s.cache.object("01A"))
        XCTAssertEqual(WriteOpQueue(directory: dir).calls.map(\.call), ["ipad:01A"])
        s.close()
    }

    // MARK: SSE hook

    @MainActor
    func testSSEDecoderRoutesWriteEventsOnly() async throws {
        XCTAssertNil(WriteLiveEvents.decode(#"{"navigate":{"view":"todo"}}"#))
        XCTAssertNil(WriteLiveEvents.decode("not json"))
        let e = try XCTUnwrap(WriteLiveEvents.decode(#"{"type":"write","pageId":"p9","rev":7,"by":"agent:s"}"#))
        XCTAssertEqual(e.pageId, "p9")
        XCTAssertEqual(e.rev, 7)
        XCTAssertFalse(WriteLiveEvents.ingest(#"{"type":"todo"}"#))
        XCTAssertTrue(WriteLiveEvents.ingest(#"{"type":"write","pageId":"p9","rev":7}"#))
        XCTAssertEqual(WriteLiveEvents.lastEvent["p9"]?.rev, 7)
    }

    // MARK: Free-account limits

    func testNothingTouchesTheAppGroupContainer() throws {
        XCTAssertTrue(WriteLocalStore.defaultDirectory.path.contains("Application Support"))
        XCTAssertFalse(WriteLocalStore.defaultDirectory.path.contains("Shared/AppGroup"))
        let q = WriteOpQueue()
        XCTAssertTrue(q.fileURL.path.hasPrefix(WriteLocalStore.defaultDirectory.path))
        XCTAssertTrue(WriteTileCache.fileURL(pageId: "x").path.hasPrefix(WriteLocalStore.defaultDirectory.path))
        XCTAssertTrue(WriteUndoList(pageId: "x").fileURL.path.hasPrefix(WriteLocalStore.defaultDirectory.path))

        // Source scan: no App Group id, suite, or container lookup anywhere in Model/.
        let modelDir = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Sources/WriteModel").resolvingSymlinksInPath()
        let files = try FileManager.default.contentsOfDirectory(at: modelDir, includingPropertiesForKeys: nil)
            .filter { $0.pathExtension == "swift" }
        XCTAssertGreaterThan(files.count, 5)
        for f in files {
            let text = try String(contentsOf: f, encoding: .utf8)
            for banned in ["group.com.yanylevin", "containerURL(forSecurityApplicationGroupIdentifier", "suiteName", "AppGroupStore"] {
                XCTAssertFalse(text.contains(banned), "\(f.lastPathComponent) mentions \(banned)")
            }
        }
    }
}

// MARK: - Fake server

/// Minimal in-memory server that follows the ops and undo contract.
final class FakeSync: WriteSyncing {
    var rev: Int
    var page: WritePage
    var serverTiles: [String: WriteTile]
    var offline = false
    var posted: [WriteOpsRequest] = []
    var undone: [String] = []
    var history: [WriteHistoryCall] = []
    var historyQueries: [(by: String?, since: String?)] = []
    var fetchedKeys: [[String]] = []
    var sinceResponse: WriteOpsSince?
    var failure: Error?
    var replyDelay: Duration = .zero
    /// Runs once, after the server took a call and before the iPad hears about it.
    var beforeReply: (() async -> Void)?
    /// Runs once, after an `ops?since` answer was made and before it arrives.
    var beforeSince: (() async -> Void)?

    init(page: WritePage, tiles: [WriteTile] = []) {
        self.page = page
        rev = page.rev
        serverTiles = Dictionary(uniqueKeysWithValues: tiles.map { ($0.key.description, $0) })
    }

    var snapshot: WritePageSnapshot {
        WritePageSnapshot(page: page, tiles: serverTiles.keys.sorted().compactMap { serverTiles[$0] })
    }

    private func check() throws { if let failure { throw failure }; if offline { throw URLError(.notConnectedToInternet) } }

    func openPage(_ pageId: String) async throws -> WritePageSnapshot { try check(); return snapshot }

    func tiles(_ pageId: String, keys: [WriteTileKey]) async throws -> [WriteTile] {
        try check()
        fetchedKeys.append(keys.map(\.description))
        return keys.compactMap { serverTiles[$0.description] }
    }

    func opsSince(_ pageId: String, rev: Int) async throws -> WriteOpsSince {
        try check()
        let answer = sinceResponse ?? WriteOpsSince(rev: self.rev, ops: [], reload: nil, tiles: nil)
        if let hook = beforeSince { beforeSince = nil; await hook() }
        return answer
    }

    func postOps(_ pageId: String, _ request: WriteOpsRequest) async throws -> WriteOpsResult {
        try check()
        posted.append(request)
        rev += 1
        let result = WriteOpsResult(ok: true, rev: rev, call: request.call)
        if replyDelay > .zero { try await Task.sleep(for: replyDelay) }
        if let hook = beforeReply { beforeReply = nil; await hook() }
        return result
    }

    func undo(_ pageId: String, _ request: WriteUndoRequest) async throws -> WriteUndoResult {
        try check()
        let call = request.call ?? ""
        undone.append(call)
        rev += 1
        if let i = history.firstIndex(where: { $0.call == call }) { history[i].undone = true }
        return WriteUndoResult(ok: true, undid: call, call: WriteCallID.undoCall(of: call), rev: rev)
    }

    func history(_ pageId: String, by: String?, since: String?, limit: Int?) async throws -> [WriteHistoryCall] {
        try check()
        historyQueries.append((by, since))
        return history
    }
}
