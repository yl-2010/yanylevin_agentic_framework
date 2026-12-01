import Foundation

/// Rename, duplicate, and delete for the navigator's page menu, on the Write
/// store routes under `/api/home/write`. The store has no duplicate route, so
/// a copy is a new page plus `put` ops, with each image and PDF uploaded
/// again because assets live inside their page.
struct WritePageActions {
    var apiBase: URL = APIConfig.apiBaseURL
    var session: URLSession = .shared
    var token: () async -> String? = {
        await MainActor.run { AuthStore.shared.hasFullAccess ? AuthStore.shared.session?.token : nil }
    }

    /// `GET /notebooks`, mapped to the navigator's rows.
    func notebooks() async throws -> [WriteNavNotebook] {
        let tree: Tree = try await json("GET", "notebooks")
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return tree.notebooks.map { nb in
            WriteNavNotebook(id: nb.id, title: nb.title, sections: nb.sections.map { sec in
                WriteNavSection(id: sec.id, title: sec.title, colorHex: sec.color ?? nb.color ?? "#2BA8A0", pages: sec.pages.map { page in
                    WriteNavPage(
                        id: page.id,
                        title: page.title,
                        updated: page.updated.flatMap(iso.date(from:)) ?? Date(),
                        thumbnailURL: page.thumb.flatMap { URL(string: $0, relativeTo: apiBase)?.absoluteURL }
                    )
                })
            })
        }
    }

    private struct Tree: Decodable {
        struct Page: Decodable { var id: String; var title: String; var updated: String?; var thumb: String? }
        struct Section: Decodable { var id: String; var title: String; var color: String?; var pages: [Page] }
        struct Notebook: Decodable { var id: String; var title: String; var color: String?; var sections: [Section] }
        var notebooks: [Notebook]
    }

    func rename(_ pageId: String, to title: String) async throws {
        _ = try await data("PATCH", "pages/\(pageId)", body: try encode(["title": title]), headers: jsonHeader)
    }

    func delete(_ pageId: String) async throws {
        _ = try await data("DELETE", "pages/\(pageId)")
    }

    /// Returns the new page, placed last in `sectionId`.
    func duplicate(_ pageId: String, sectionId: String, title: String, background: String?) async throws -> WritePage {
        let source: WritePageSnapshot = try await json("GET", "pages/\(pageId)")
        let missing = (source.page.tiles ?? []).filter { key in
            !source.tiles.contains { $0.key.description == key }
        }
        var tiles = source.tiles
        if !missing.isEmpty {
            let more: WriteTilesResponse = try await json(
                "GET", "pages/\(pageId)/tiles",
                query: [URLQueryItem(name: "keys", value: missing.joined(separator: ","))]
            )
            tiles += more.tiles
        }

        var body: [String: String] = ["sectionId": sectionId, "title": title]
        if let background { body["background"] = background }
        let copy: WritePage = try await json("POST", "pages", body: try encode(body), headers: jsonHeader)

        var seen = Set<String>()
        var objects: [WriteObject] = []
        for object in tiles.flatMap(\.objects) where !object.isDeleted && seen.insert(object.id).inserted {
            objects.append(object)
        }

        var assetIds: [String: String] = [:]
        for assetId in Set(objects.compactMap(\.asset)) {
            let bytes = try await data("GET", "pages/\(pageId)/assets/\(assetId)")
            let entry = source.page.assets?[assetId]
            let name = entry?.name ?? assetId
            let uploaded: UploadedAsset = try await json(
                "POST", "pages/\(copy.id)/assets",
                body: bytes,
                headers: [
                    "Content-Type": entry?.kind == "pdf" ? "application/pdf" : "application/octet-stream",
                    "X-File-Name": name,
                ]
            )
            assetIds[assetId] = uploaded.assetId
        }

        let ops: [WriteOp] = objects.map { source in
            var object = source
            object.id = WriteULID.make()
            object.rev = nil
            object.by = nil
            object.updated = nil
            if let asset = object.asset { object.asset = assetIds[asset] ?? asset }
            return .put(object)
        }
        var rev = copy.rev
        for start in stride(from: 0, to: ops.count, by: 400) {
            let request = WriteOpsRequest(
                baseRev: rev,
                clientId: WriteULID.make(),
                ops: Array(ops[start..<min(start + 400, ops.count)])
            )
            let result: WriteOpsResult = try await json(
                "POST", "pages/\(copy.id)/ops", body: try encode(request), headers: jsonHeader
            )
            rev = result.rev
        }
        return copy
    }

    private struct UploadedAsset: Decodable {
        var assetId: String
    }

    private let jsonHeader = ["Content-Type": "application/json"]

    private func encode(_ value: some Encodable) throws -> Data {
        try JSONEncoder().encode(value)
    }

    private func json<R: Decodable>(
        _ method: String,
        _ path: String,
        query: [URLQueryItem] = [],
        body: Data? = nil,
        headers: [String: String] = [:]
    ) async throws -> R {
        let bytes = try await data(method, path, query: query, body: body, headers: headers)
        return try JSONDecoder().decode(R.self, from: bytes)
    }

    private func data(
        _ method: String,
        _ path: String,
        query: [URLQueryItem] = [],
        body: Data? = nil,
        headers: [String: String] = [:]
    ) async throws -> Data {
        var comps = URLComponents(url: apiBase.appendingPathComponent("api/home/write/\(path)"), resolvingAgainstBaseURL: false)
        if !query.isEmpty { comps?.queryItems = query }
        guard let url = comps?.url else { throw WriteSyncError.badResponse }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.timeoutInterval = 60
        if let bearer = await token() {
            req.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
        }
        for (field, value) in headers { req.setValue(value, forHTTPHeaderField: field) }
        req.httpBody = body
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse else { throw WriteSyncError.badResponse }
        if http.statusCode == 401 || http.statusCode == 403 { throw WriteSyncError.unauthorized }
        guard (200..<300).contains(http.statusCode) else {
            throw WriteSyncError.http(status: http.statusCode, body: String(decoding: data.prefix(500), as: UTF8.self))
        }
        return data
    }
}
