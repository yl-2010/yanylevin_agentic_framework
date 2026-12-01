import Foundation

enum WriteULID {
    private static let alphabet = Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ")

    /// 26-char Crockford base32: 48-bit ms timestamp, then 80 random bits.
    static func make(date: Date = Date()) -> String {
        var ms = UInt64(max(0, date.timeIntervalSince1970 * 1000))
        var time = [Character](repeating: "0", count: 10)
        for i in stride(from: 9, through: 0, by: -1) {
            time[i] = alphabet[Int(ms & 31)]
            ms >>= 5
        }
        var rng = SystemRandomNumberGenerator()
        let random = (0..<16).map { _ in alphabet[Int(rng.next() & 31)] }
        return String(time + random)
    }
}

enum WriteCallID {
    /// One Pencil gesture is one call: a stroke, an erase pass, a lasso move,
    /// a text edit, or a PDF print.
    static func newGesture() -> String { "ipad:\(WriteULID.make())" }

    static func undoCall(of call: String) -> String { "undo:\(call)" }
}

/// Where Write keeps local state: the app's own Application Support folder.
/// Never the App Group container, which a free Personal Team cannot provision.
enum WriteLocalStore {
    static var defaultDirectory: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return base.appendingPathComponent("Write", isDirectory: true)
    }

    private static let clientIdKey = "write.clientId"

    /// Stable per-install id sent as `clientId` on every ops request.
    static var clientId: String {
        let defaults = UserDefaults.standard
        if let id = defaults.string(forKey: clientIdKey), !id.isEmpty { return id }
        let id = "ipad-\(WriteULID.make())"
        defaults.set(id, forKey: clientIdKey)
        return id
    }

    static func readJSON<T: Decodable>(_ type: T.Type, at url: URL) -> T? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(T.self, from: data)
    }

    static func writeJSON<T: Encodable>(_ value: T, to url: URL) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        let data = try JSONEncoder().encode(value)
        try data.write(to: url, options: [.atomic])
    }
}
