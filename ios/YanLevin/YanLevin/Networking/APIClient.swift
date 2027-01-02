import Foundation

enum APIConfig {
    static var siteBaseURL: URL {
        if let raw = Bundle.main.object(forInfoDictionaryKey: "YanSiteBaseURL") as? String,
           let url = URL(string: raw) {
            return url
        }
        return URL(string: "https://yanylevin.com")!
    }

    /// Mac Express via Cloudflare Tunnel (home/fitness data + SSE + agent).
    /// DEBUG builds honor `-YLApiBaseURL http://127.0.0.1:3014` so a simulator
    /// can talk to a second API without changing the shipping plist.
    static var apiBaseURL: URL {
        #if DEBUG
        if let raw = UserDefaults.standard.string(forKey: "YLApiBaseURL")?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           let url = URL(string: raw),
           let scheme = url.scheme?.lowercased(),
           scheme == "http" || scheme == "https",
           url.host != nil {
            return url
        }
        #endif
        if let raw = Bundle.main.object(forInfoDictionaryKey: "YanApiBaseURL") as? String,
           let url = URL(string: raw) {
            return url
        }
        return URL(string: "https://api.yanylevin.com")!
    }

    static let privacyURL = URL(string: "https://yanylevin.com/privacy/")!
    static let linkedinURL = URL(string: "https://github.com/yl-2010/yanylevin_agentic_framework")!
    static let githubURL = URL(string: "https://github.com/yl-2010")!
    static let mailURL = URL(string: "mailto:you@example.com")!

    /// Auth stays on Vercel; home/fitness hit the Mac API directly.
    static func usesMacAPI(_ path: String) -> Bool {
        let p = path.hasPrefix("/") ? String(path.dropFirst()) : path
        return p.hasPrefix("api/home/") || p.hasPrefix("api/fitness/") || p.hasPrefix("api/jype/")
    }
}

/// A 4xx that says why in `code`. The agent routes send these for a send they refuse.
struct APIRefusal: Decodable, Equatable {
    static let codes: Set<String> = [
        "model_limit", "model_not_allowed", "queue_full",
        "resume_gone", "resume_not_yours", "resume_files_gone",
        "block_gone", "block_not_yours", "block_files_gone",
    ]

    let code: String
    let error: String?
    let model: String?
    let resetAt: String?

    init?(_ data: Data) {
        guard let value = try? JSONDecoder().decode(APIRefusal.self, from: data),
              Self.codes.contains(value.code) else { return nil }
        self = value
    }
}

enum APIError: LocalizedError {
    case http(Int, String)
    case refused(APIRefusal)
    case decoding
    case offline(String)
    case unauthorized

    var errorDescription: String? {
        switch self {
        case .http(let code, let msg): return "HTTP \(code): \(msg)"
        case .refused(let refusal): return refusal.error ?? "The Mac did not take that message."
        case .decoding: return "Could not read server response."
        case .offline(let msg): return msg
        case .unauthorized: return "Please sign in again."
        }
    }
}

struct APIClient {
    static let shared = APIClient()
    static let encoder = JSONEncoder()
    static let decoder = JSONDecoder()

    private let session: URLSession = {
        let c = URLSessionConfiguration.default
        c.timeoutIntervalForRequest = 120
        c.timeoutIntervalForResource = 300
        // Answers are private. The system would write them to a file that can be read
        // while the phone is locked, and no request here ever reads that file.
        c.urlCache = nil
        if !UserDefaults.standard.bool(forKey: "yl.clearedURLCache") {
            URLCache.shared.removeAllCachedResponses()
            UserDefaults.standard.set(true, forKey: "yl.clearedURLCache")
        }
        return URLSession(configuration: c)
    }()

    func request<T: Decodable>(
        _ path: String,
        method: String = "GET",
        body: (any Encodable)? = nil,
        bearer: String? = nil,
        query: [URLQueryItem] = [],
        timeout: TimeInterval? = nil
    ) async throws -> T {
        guard let url = Self.makeURL(path: path, query: query) else { throw APIError.offline("Bad URL") }

        var req = URLRequest(url: url)
        req.httpMethod = method
        req.cachePolicy = .reloadIgnoringLocalCacheData
        if let timeout { req.timeoutInterval = timeout }
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let bearer, !bearer.isEmpty {
            req.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
        }
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try Self.encoder.encode(AnyEncodable(body))
        }

        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await session.data(for: req)
        } catch {
            throw APIError.offline("Yan’s Mac is offline or unreachable. Try again later.")
        }

        guard let http = response as? HTTPURLResponse else { throw APIError.decoding }
        if http.statusCode == 401 { throw APIError.unauthorized }
        if !(200..<300).contains(http.statusCode) {
            let msg = String(data: data, encoding: .utf8) ?? ""
            if http.statusCode >= 500 {
                throw APIError.offline("Yan’s Mac is offline or the API failed. (\(http.statusCode))")
            }
            if let refusal = APIRefusal(data) { throw APIError.refused(refusal) }
            throw APIError.http(http.statusCode, msg.prefix(240).description)
        }
        do {
            return try Self.decoder.decode(T.self, from: data)
        } catch {
            throw APIError.decoding
        }
    }

    func requestRaw(
        _ path: String,
        method: String = "GET",
        body: (any Encodable)? = nil,
        bearer: String? = nil,
        query: [URLQueryItem] = [],
        timeout: TimeInterval? = nil,
        etag: String? = nil
    ) async throws -> (Data, HTTPURLResponse) {
        guard let url = Self.makeURL(path: path, query: query) else { throw APIError.offline("Bad URL") }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.cachePolicy = .reloadIgnoringLocalCacheData
        if let timeout { req.timeoutInterval = timeout }
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let bearer, !bearer.isEmpty {
            req.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
        }
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try Self.encoder.encode(AnyEncodable(body))
        }
        if let etag, !etag.isEmpty {
            req.setValue(etag, forHTTPHeaderField: "If-None-Match")
        }
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse else { throw APIError.decoding }
        return (data, http)
    }

    /// GET that sends the last ETag. A nil `value` means nothing changed since then.
    /// Errors match `request`.
    func requestIfChanged<T: Decodable>(
        _ path: String,
        bearer: String? = nil,
        query: [URLQueryItem] = [],
        etag: String?
    ) async throws -> (value: T?, etag: String?) {
        let (data, http): (Data, HTTPURLResponse)
        do {
            (data, http) = try await requestRaw(path, bearer: bearer, query: query, etag: etag)
        } catch {
            throw APIError.offline("Yan’s Mac is offline or unreachable. Try again later.")
        }
        if http.statusCode == 304 { return (nil, etag) }
        if http.statusCode == 401 { throw APIError.unauthorized }
        if !(200..<300).contains(http.statusCode) {
            let msg = String(data: data, encoding: .utf8) ?? ""
            if http.statusCode >= 500 {
                throw APIError.offline("Yan’s Mac is offline or the API failed. (\(http.statusCode))")
            }
            throw APIError.http(http.statusCode, msg.prefix(240).description)
        }
        do {
            let value = try Self.decoder.decode(T.self, from: data)
            return (value, http.value(forHTTPHeaderField: "Etag"))
        } catch {
            throw APIError.decoding
        }
    }

    /// Raw body upload (not JSON). Decodes a JSON response like `request`.
    func upload<T: Decodable>(
        _ path: String,
        method: String = "POST",
        data body: Data,
        headers: [String: String],
        bearer: String? = nil
    ) async throws -> T {
        guard let url = Self.makeURL(path: path) else { throw APIError.offline("Bad URL") }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.cachePolicy = .reloadIgnoringLocalCacheData
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let bearer, !bearer.isEmpty {
            req.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
        }
        for (key, value) in headers {
            req.setValue(value, forHTTPHeaderField: key)
        }
        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await session.upload(for: req, from: body)
        } catch {
            throw APIError.offline("Yan’s Mac is offline or unreachable. Try again later.")
        }
        guard let http = response as? HTTPURLResponse else { throw APIError.decoding }
        if http.statusCode == 401 { throw APIError.unauthorized }
        guard (200..<300).contains(http.statusCode) else {
            let msg = String(data: data, encoding: .utf8) ?? ""
            throw APIError.http(http.statusCode, msg.prefix(240).description)
        }
        do {
            return try Self.decoder.decode(T.self, from: data)
        } catch {
            throw APIError.decoding
        }
    }
}

private struct AnyEncodable: Encodable {
    private let encodeFunc: (Encoder) throws -> Void
    init(_ value: any Encodable) {
        encodeFunc = { encoder in try value.encode(to: encoder) }
    }
    func encode(to encoder: Encoder) throws { try encodeFunc(encoder) }
}
