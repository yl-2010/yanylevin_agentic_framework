import Foundation

/// Page-level calls against `/api/home/write`. Notebook and section CRUD and
/// asset upload live in `APIClient` (G4); this covers what a open page needs.
protocol WriteSyncing: AnyObject {
    func openPage(_ pageId: String) async throws -> WritePageSnapshot
    func tiles(_ pageId: String, keys: [WriteTileKey]) async throws -> [WriteTile]
    func opsSince(_ pageId: String, rev: Int) async throws -> WriteOpsSince
    func postOps(_ pageId: String, _ request: WriteOpsRequest) async throws -> WriteOpsResult
    func undo(_ pageId: String, _ request: WriteUndoRequest) async throws -> WriteUndoResult
    func history(_ pageId: String, by: String?, since: String?, limit: Int?) async throws -> [WriteHistoryCall]
}

enum WriteSyncError: Error, Equatable {
    case http(status: Int, body: String)
    case badResponse
    case unauthorized
}

final class WriteSyncClient: WriteSyncing {
    private let apiBase: URL
    private let token: () async -> String?
    private let session: URLSession

    /// `apiBase` is the API origin, e.g. `https://api.yanylevin.com`.
    init(apiBase: URL, session: URLSession = .shared, token: @escaping () async -> String?) {
        self.apiBase = apiBase
        self.session = session
        self.token = token
    }

    func openPage(_ pageId: String) async throws -> WritePageSnapshot {
        try await send("GET", "pages/\(pageId)")
    }

    func tiles(_ pageId: String, keys: [WriteTileKey]) async throws -> [WriteTile] {
        guard !keys.isEmpty else { return [] }
        let joined = keys.map(\.description).joined(separator: ",")
        let res: WriteTilesResponse = try await send("GET", "pages/\(pageId)/tiles", query: [URLQueryItem(name: "keys", value: joined)])
        return res.tiles
    }

    func opsSince(_ pageId: String, rev: Int) async throws -> WriteOpsSince {
        try await send("GET", "pages/\(pageId)/ops", query: [URLQueryItem(name: "since", value: String(rev))])
    }

    func postOps(_ pageId: String, _ request: WriteOpsRequest) async throws -> WriteOpsResult {
        try await send("POST", "pages/\(pageId)/ops", body: request)
    }

    func undo(_ pageId: String, _ request: WriteUndoRequest) async throws -> WriteUndoResult {
        try await send("POST", "pages/\(pageId)/undo", body: request)
    }

    func history(_ pageId: String, by: String?, since: String?, limit: Int?) async throws -> [WriteHistoryCall] {
        var q: [URLQueryItem] = []
        if let by { q.append(URLQueryItem(name: "by", value: by)) }
        if let since { q.append(URLQueryItem(name: "since", value: since)) }
        if let limit { q.append(URLQueryItem(name: "limit", value: String(limit))) }
        let res: WriteHistoryResponse = try await send("GET", "pages/\(pageId)/history", query: q)
        return res.calls
    }

    private struct Empty: Encodable {}

    private func send<R: Decodable>(_ method: String, _ path: String, query: [URLQueryItem] = []) async throws -> R {
        try await send(method, path, query: query, body: Optional<Empty>.none)
    }

    private func send<B: Encodable, R: Decodable>(_ method: String, _ path: String, query: [URLQueryItem] = [], body: B?) async throws -> R {
        var comps = URLComponents(url: apiBase.appendingPathComponent("api/home/write/\(path)"), resolvingAgainstBaseURL: false)
        if !query.isEmpty { comps?.queryItems = query }
        guard let url = comps?.url else { throw WriteSyncError.badResponse }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.timeoutInterval = 30
        if let bearer = await token() {
            req.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
        }
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONEncoder().encode(body)
        }
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse else { throw WriteSyncError.badResponse }
        if http.statusCode == 401 || http.statusCode == 403 { throw WriteSyncError.unauthorized }
        guard (200..<300).contains(http.statusCode) else {
            throw WriteSyncError.http(status: http.statusCode, body: String(decoding: data.prefix(500), as: UTF8.self))
        }
        return try JSONDecoder().decode(R.self, from: data)
    }
}
