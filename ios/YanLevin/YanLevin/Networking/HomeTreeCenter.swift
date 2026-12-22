import CryptoKit
import Foundation
import os

/// A saved API response, for painting a screen before the network answers.
///
/// The files hold private data. They are encrypted while the phone is locked,
/// named by a hash of the account and the path, never backed up, and deleted
/// on sign-out.
actor PrivateDiskCache {
    static let shared = PrivateDiskCache()

    struct Entry: Sendable {
        var etag: String?
        var body: Data
    }

    /// Saved chats keep their folders in here too (`ChatCopies`).
    let directory: URL
    /// Bumped by `invalidate`, so a save that was already on its way cannot
    /// bring back data from the account that just signed out.
    private nonisolated let generation = OSAllocatedUnfairLock(initialState: 0)

    init(directory: URL? = nil) {
        self.directory = directory ?? FileManager.default
            .urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("yl-private", isDirectory: true)
    }

    nonisolated var currentGeneration: Int { generation.withLock { $0 } }

    func read(account: String, path: String) -> Entry? {
        guard let raw = try? Data(contentsOf: file(account: account, path: path)),
              let split = raw.firstIndex(of: 0x0A)
        else { return nil }
        let etag = String(decoding: raw[..<split], as: UTF8.self)
        return Entry(etag: etag.isEmpty ? nil : etag, body: Data(raw[(split + 1)...]))
    }

    /// `generation` is the value read before the data was fetched.
    func write(_ entry: Entry, account: String, path: String, generation expected: Int) {
        guard expected == currentGeneration, !account.isEmpty else { return }
        var raw = Data((entry.etag ?? "").replacingOccurrences(of: "\n", with: "").utf8)
        raw.append(0x0A)
        raw.append(entry.body)
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try? raw.write(
            to: file(account: account, path: path),
            options: [.atomic, .completeFileProtection]
        )
    }

    /// Sign-out. Pending saves are void from this call on; the files go right after.
    nonisolated func clear() {
        generation.withLock { $0 += 1 }
        Task { await self.removeFiles() }
    }

    func removeFiles() {
        try? FileManager.default.removeItem(at: directory)
    }

    private func file(account: String, path: String) -> URL {
        let digest = SHA256.hash(data: Data("\(account.lowercased())|\(path)".utf8))
        let name = digest.map { String(format: "%02x", $0) }.joined()
        return directory.appendingPathComponent("\(name).cache")
    }
}

/// Tells whether two API payloads say the same thing.
enum PayloadFingerprint {
    /// Hash of a payload. `nowContext` carries the current minute, so it is left
    /// out. Hashing the bytes costs a few milliseconds on a 5 MB tree. Parsing
    /// and re-serializing it, as before, cost hundreds.
    static func of(_ data: Data) -> Data {
        var hash = SHA256()
        if let skip = nowContextRange(in: data) {
            hash.update(data: data[data.startIndex..<skip.lowerBound])
            hash.update(data: data[skip.upperBound..<data.endIndex])
        } else {
            hash.update(data: data)
        }
        return Data(hash.finalize())
    }

    /// Byte range of the `"nowContext":{…}` value. Nil when it is not an object.
    static func nowContextRange(in data: Data) -> Range<Data.Index>? {
        guard let key = data.range(of: Data("\"nowContext\":{".utf8)) else { return nil }
        var index = data.index(before: key.upperBound)
        var depth = 0
        var inString = false
        var escaped = false
        while index < data.endIndex {
            let byte = data[index]
            if inString {
                if escaped {
                    escaped = false
                } else if byte == 0x5C {
                    escaped = true
                } else if byte == 0x22 {
                    inString = false
                }
            } else if byte == 0x22 {
                inString = true
            } else if byte == 0x7B {
                depth += 1
            } else if byte == 0x7D {
                depth -= 1
                if depth == 0 { return key.lowerBound..<data.index(after: index) }
            }
            index = data.index(after: index)
        }
        return nil
    }
}

/// The Home tree, fetched and decoded once for every screen that reads it.
///
/// Home and Chat each keep an `EducationStore`. They used to download and parse
/// the whole payload separately, on the main actor, every 20 seconds. Here one
/// request serves both, it sends the last ETag, and hashing, decoding, the
/// widget copy, and the disk copy all run off the main actor.
@MainActor
final class HomeTreeCenter {
    static let shared = HomeTreeCenter()

    struct Snapshot {
        let tree: EducationTreeResponse
        /// Changes only when the content does.
        let fingerprint: Data
        let fetchedAt: Date
        /// False for a copy restored from disk that no request has confirmed.
        let confirmed: Bool
    }

    private struct Key: Hashable {
        let account: String
        let prefix: String
    }

    private struct Flight {
        let id = UUID()
        let live: Bool
        let task: Task<Snapshot, Error>
    }

    private var snapshots: [Key: Snapshot] = [:]
    private var etags: [Key: String] = [:]
    private var flights: [Key: Flight] = [:]
    private var restores: [Key: Task<(Snapshot, String?)?, Never>] = [:]
    private var saves: [Key: Task<Void, Never>] = [:]
    /// Widget copies are written one after another, so an older tree never lands last.
    private var widgetWrite: Task<Void, Never>?
    private var generation = 0

    private init() {}

    private static var account: String {
        let email = AuthStore.shared.session?.email ?? AppGroupStore.email ?? ""
        return email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    /// Identifies whose tree a store is showing.
    static func scope(prefix: String) -> String { "\(account)|\(prefix)" }

    /// The copy in memory, or the one saved by an earlier launch.
    func saved(prefix: String) async -> Snapshot? {
        let key = Key(account: Self.account, prefix: prefix)
        guard !key.account.isEmpty else { return nil }
        if let hit = snapshots[key] { return hit }
        let task: Task<(Snapshot, String?)?, Never>
        if let running = restores[key] {
            task = running
        } else {
            task = Task.detached(priority: .userInitiated) { () -> (Snapshot, String?)? in
                guard let entry = await PrivateDiskCache.shared.read(account: key.account, path: prefix),
                      let tree = try? JSONDecoder().decode(EducationTreeResponse.self, from: entry.body)
                else { return nil }
                let snapshot = Snapshot(
                    tree: tree,
                    fingerprint: PayloadFingerprint.of(entry.body),
                    fetchedAt: .distantPast,
                    confirmed: false
                )
                return (snapshot, entry.etag)
            }
            restores[key] = task
        }
        let started = generation
        let restored = await task.value
        restores[key] = nil
        guard started == generation else { return nil }
        // A request may have answered while the disk was read. Newer wins.
        if let hit = snapshots[key] { return hit }
        guard let (snapshot, etag) = restored else { return nil }
        snapshots[key] = snapshot
        etags[key] = etag
        return snapshot
    }

    /// Latest tree. `maxAge` accepts a copy fetched that recently, for polls.
    /// `live` asks the server to refresh Canvas first.
    func fetch(
        prefix: String,
        token: String,
        query: [URLQueryItem],
        live: Bool,
        maxAge: TimeInterval
    ) async throws -> Snapshot {
        let key = Key(account: Self.account, prefix: prefix)
        if !live, maxAge > 0, let hit = snapshots[key], hit.confirmed,
           Date().timeIntervalSince(hit.fetchedAt) < maxAge {
            return hit
        }
        // A live request also satisfies a plain one that arrives while it runs,
        // but it can take seconds, so a plain one starts its own. A plain one
        // never satisfies a live one.
        if let flight = flights[key], flight.live == live {
            return try await flight.task.value
        }
        let previous = snapshots[key]
        let etag = previous == nil ? nil : etags[key]
        let started = generation
        let diskGeneration = PrivateDiskCache.shared.currentGeneration
        let task = Task.detached(priority: .userInitiated) { () throws -> (Snapshot, String?, Data?) in
            let (data, http) = try await APIClient.shared.requestRaw(
                "\(prefix)/data",
                bearer: token,
                query: query,
                etag: etag
            )
            if http.statusCode == 304, let previous {
                return (previous.confirmedNow(), etag, nil)
            }
            guard (200..<300).contains(http.statusCode) else {
                let msg = String(data: data, encoding: .utf8) ?? ""
                throw HomeTreeError.http("HTTP \(http.statusCode): \(msg.prefix(120))")
            }
            let next = http.value(forHTTPHeaderField: "Etag")
            let print = PayloadFingerprint.of(data)
            if let previous, previous.fingerprint == print {
                return (previous.confirmedNow(), next, nil)
            }
            let tree = try JSONDecoder().decode(EducationTreeResponse.self, from: data)
            return (
                Snapshot(tree: tree, fingerprint: print, fetchedAt: Date(), confirmed: true),
                next,
                data
            )
        }
        let finish = Task { @MainActor () throws -> Snapshot in
            let (snapshot, nextTag, body) = try await task.value
            guard started == self.generation else { return snapshot }
            // "Nothing new" is about the copy it was asked for with. A live request
            // may have brought a newer one since.
            if body == nil, let now = self.snapshots[key], now.fingerprint != snapshot.fingerprint { return now }
            self.snapshots[key] = snapshot
            self.etags[key] = nextTag
            // An error payload is shown, but it must not replace the saved copy.
            if let body, snapshot.tree.classes != nil {
                self.store(body, etag: nextTag, key: key, diskGeneration: diskGeneration)
            }
            return snapshot
        }
        let flight = Flight(live: live, task: finish)
        flights[key] = flight
        defer { if flights[key]?.id == flight.id { flights[key] = nil } }
        return try await finish.value
    }

    /// Sign-out. Nothing of this account stays in memory or on disk.
    func clear() {
        generation += 1
        snapshots = [:]
        etags = [:]
        flights = [:]
        restores = [:]
        saves.values.forEach { $0.cancel() }
        saves = [:]
        ChatCopies.shared.clear()
        PrivateDiskCache.shared.clear()
    }

    /// Widgets and Live Activities read the slim copy, so that one is written now.
    /// The full copy waits for a quiet moment. An agent at work can change the
    /// tree every few seconds, and it is about 5 MB.
    private func store(_ body: Data, etag: String?, key: Key, diskGeneration: Int) {
        if key.prefix == "api/home" {
            let write = widgetWrite
            widgetWrite = Task.detached(priority: .utility) {
                await write?.value
                guard PrivateDiskCache.shared.currentGeneration == diskGeneration else { return }
                AppGroupStore.cacheEducationData(body)
                await LiveActivityCoordinator.shared.scheduleSync()
            }
        }
        saves[key]?.cancel()
        saves[key] = Task.detached(priority: .utility) {
            try? await Task.sleep(for: .seconds(4))
            guard !Task.isCancelled else { return }
            await PrivateDiskCache.shared.write(
                .init(etag: etag, body: body),
                account: key.account,
                path: key.prefix,
                generation: diskGeneration
            )
        }
    }
}

private extension HomeTreeCenter.Snapshot {
    func confirmedNow() -> Self {
        .init(tree: tree, fingerprint: fingerprint, fetchedAt: Date(), confirmed: true)
    }
}

enum HomeTreeError: LocalizedError {
    case http(String)

    var errorDescription: String? {
        switch self {
        case .http(let text): return text
        }
    }
}
