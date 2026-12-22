import CryptoKit
import Foundation

/// The chats and chat lists this device holds, each with its revision. A screen
/// draws from here at once, then asks the server for what changed since.
///
/// Memory holds the last few chats and the disk holds more. Both belong to one
/// sign-in and are gone after a sign-out or a rejected session.
@MainActor
final class ChatCopies {
    static let shared = ChatCopies()

    private struct Key: Hashable {
        let scope: String
        let name: String
    }

    private static let chatsInMemory = 12
    /// A running turn changes its chat every few seconds, and each save writes the whole chat.
    private static let idleSaveDelay: Duration = .seconds(2)
    private static let runningSaveDelay: Duration = .seconds(10)

    private var chats: [Key: ChatCopy] = [:]
    /// Oldest use first.
    private var recent: [Key] = []
    private var lists: [Key: ChatListCopy] = [:]
    private var saves: [Key: Task<Void, Never>] = [:]
    private let disk: PrivateDiskCache

    init(disk: PrivateDiskCache = .shared) {
        self.disk = disk
    }

    /// Changes with the account, and with every sign-out.
    static var owner: String {
        "\(HomeTreeCenter.scope(prefix: ""))#\(PrivateDiskCache.shared.currentGeneration)"
    }

    /// The account each sign-in token was first used with.
    private static var tokenAccounts: [String: String] = [:]

    /// False for a token that is not the one in use and that belonged to another
    /// account. A request can outlive a sign-out by a few seconds.
    static func isCurrent(token: String) -> Bool {
        isCurrent(
            token: token,
            inUse: AuthStore.shared.session?.token ?? AppGroupStore.token,
            account: HomeTreeCenter.scope(prefix: "")
        )
    }

    static func isCurrent(token: String, inUse: String?, account: String) -> Bool {
        if token != inUse, let first = tokenAccounts[token] { return first == account }
        // "|" is nobody.
        if !account.hasPrefix("|") { tokenAccounts[token] = account }
        return true
    }

    /// A chat this device saw before. Nil when there is none.
    func chat(_ sessionId: String, base: String) async -> ChatCopy? {
        guard let key = Self.key(base, "chat/\(sessionId)") else { return nil }
        if let hit = chats[key] {
            touch(key)
            return hit
        }
        let started = disk.currentGeneration
        let saved = await disk.saved(ChatCopy.self, kind: .chat, scope: key.scope, name: key.name)
        guard started == disk.currentGeneration else { return nil }
        // An answer may have come while the disk was read. Newer wins.
        if let hit = chats[key] { return hit }
        guard let saved, saved.sessionId == sessionId else { return nil }
        chats[key] = saved
        touch(key)
        return saved
    }

    func save(_ copy: ChatCopy, base: String) {
        // An older server gives no revision, so its copy could never be brought up to date.
        guard !copy.rev.isEmpty, let key = Self.key(base, "chat/\(copy.sessionId)") else { return }
        guard chats[key]?.rev != copy.rev else { return touch(key) }
        chats[key] = copy
        touch(key)
        save(key, kind: .chat, after: copy.status == "running" ? Self.runningSaveDelay : Self.idleSaveDelay) {
            $0.chats[key]
        }
    }

    func drop(_ sessionId: String, base: String) {
        guard let key = Self.key(base, "chat/\(sessionId)") else { return }
        chats[key] = nil
        recent.removeAll { $0 == key }
        saves.removeValue(forKey: key)?.cancel()
        Task { await disk.remove(kind: .chat, scope: key.scope, name: key.name) }
    }

    func list(base: String, origin: String?) async -> ChatListCopy? {
        guard let key = Self.key(base, "list/\(origin ?? "")") else { return nil }
        if let hit = lists[key] { return hit }
        let started = disk.currentGeneration
        let saved = await disk.saved(ChatListCopy.self, kind: .list, scope: key.scope, name: key.name)
        guard started == disk.currentGeneration else { return nil }
        if let hit = lists[key] { return hit }
        lists[key] = saved
        return saved
    }

    func save(_ list: ChatListCopy, base: String, origin: String?) {
        guard !list.cursor.isEmpty, let key = Self.key(base, "list/\(origin ?? "")") else { return }
        guard lists[key]?.cursor != list.cursor else { return }
        lists[key] = list
        save(key, kind: .list, after: Self.idleSaveDelay) { $0.lists[key] }
    }

    /// Sign-out. `PrivateDiskCache.clear` deletes the files.
    func clear() {
        chats = [:]
        recent = []
        lists = [:]
        saves.values.forEach { $0.cancel() }
        saves = [:]
    }

    private static func key(_ base: String, _ name: String) -> Key? {
        let scope = HomeTreeCenter.scope(prefix: base)
        // Nobody is signed in.
        guard !scope.hasPrefix("|") else { return nil }
        return Key(scope: scope, name: name)
    }

    private func touch(_ key: Key) {
        recent.removeAll { $0 == key }
        recent.append(key)
        while recent.count > Self.chatsInMemory {
            let oldest = recent.removeFirst()
            // Still waiting to be saved. It goes when its save is done.
            if saves[oldest] == nil { chats[oldest] = nil }
        }
    }

    /// A save that is already waiting takes the newest copy when it runs.
    private func save<Copy: Codable & Sendable>(
        _ key: Key,
        kind: PrivateDiskCache.Kind,
        after delay: Duration,
        copy: @escaping @MainActor (ChatCopies) -> Copy?
    ) {
        guard saves[key] == nil else { return }
        let generation = disk.currentGeneration
        saves[key] = Task { [weak self, disk] in
            try? await Task.sleep(for: delay)
            guard let self, !Task.isCancelled else { return }
            self.saves[key] = nil
            guard let copy = copy(self) else { return }
            if kind == .chat, !self.recent.contains(key) { self.chats[key] = nil }
            await disk.save(copy, kind: kind, scope: key.scope, name: key.name, generation: generation)
        }
    }

    /// The app is leaving the screen and may not run again. Save now.
    func flush() async {
        let waiting = saves
        saves = [:]
        waiting.values.forEach { $0.cancel() }
        let generation = disk.currentGeneration
        for key in waiting.keys {
            if let chat = chats[key] {
                await disk.save(chat, kind: .chat, scope: key.scope, name: key.name, generation: generation)
            } else if let list = lists[key] {
                await disk.save(list, kind: .list, scope: key.scope, name: key.name, generation: generation)
            }
        }
    }
}

/// Saved chats sit in a folder of their own under the private cache, so they get
/// the same protection and leave with it.
extension PrivateDiskCache {
    enum Kind: String, Sendable {
        case chat, list

        var limits: Limits {
            switch self {
            case .chat: return Limits(files: 40, bytes: 12_000_000, each: 2_000_000)
            case .list: return Limits(files: 6, bytes: 4_000_000, each: 2_000_000)
            }
        }
    }

    struct Limits {
        let files: Int
        let bytes: Int
        /// A larger one is not saved.
        let each: Int
    }

    private struct Saved<Copy: Codable>: Codable {
        /// The build that wrote it. A revision vouches for the server's fields, and a
        /// new build may read one that an older build did not keep.
        let build: String
        let copy: Copy
    }

    private static let build: String = {
        let info = Bundle.main.infoDictionary ?? [:]
        return ["YanSourceHash", "CFBundleShortVersionString", "CFBundleVersion"]
            .map { info[$0] as? String ?? "" }
            .joined(separator: "/")
    }()

    func saved<Copy: Codable>(_ type: Copy.Type, kind: Kind, scope: String, name: String) -> Copy? {
        let url = chatFile(kind, scope, name)
        guard let data = try? Data(contentsOf: url),
              let saved = try? JSONDecoder().decode(Saved<Copy>.self, from: data),
              saved.build == Self.build
        else { return nil }
        // Pruning goes by date, so a chat that is only read stays too.
        try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: url.path)
        return saved.copy
    }

    /// `generation` is the value read before the data was fetched.
    func save<Copy: Codable>(_ copy: Copy, kind: Kind, scope: String, name: String, generation: Int) {
        guard generation == currentGeneration else { return }
        let url = chatFile(kind, scope, name)
        guard let data = try? JSONEncoder().encode(Saved(build: Self.build, copy: copy)),
              data.count <= kind.limits.each
        else {
            // What is there is older than what was just shown.
            try? FileManager.default.removeItem(at: url)
            return
        }
        try? FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        try? data.write(to: url, options: [.atomic, .completeFileProtection])
        prune(kind)
    }

    func remove(kind: Kind, scope: String, name: String) {
        try? FileManager.default.removeItem(at: chatFile(kind, scope, name))
    }

    private func prune(_ kind: Kind) {
        let folder = directory.appendingPathComponent(kind.rawValue, isDirectory: true)
        let keys: Set<URLResourceKey> = [.contentModificationDateKey, .fileSizeKey]
        guard let urls = try? FileManager.default.contentsOfDirectory(
            at: folder,
            includingPropertiesForKeys: Array(keys)
        ) else { return }
        let files = urls.map { url -> (url: URL, date: Date, size: Int) in
            let values = try? url.resourceValues(forKeys: keys)
            return (url, values?.contentModificationDate ?? .distantPast, values?.fileSize ?? 0)
        }.sorted { $0.date > $1.date }
        var bytes = 0
        for (index, file) in files.enumerated() {
            bytes += file.size
            if index >= kind.limits.files || bytes > kind.limits.bytes {
                try? FileManager.default.removeItem(at: file.url)
            }
        }
    }

    private func chatFile(_ kind: Kind, _ scope: String, _ name: String) -> URL {
        let digest = SHA256.hash(data: Data("\(scope)|\(name)".utf8))
        return directory
            .appendingPathComponent(kind.rawValue, isDirectory: true)
            .appendingPathComponent(digest.map { String(format: "%02x", $0) }.joined())
    }
}
