import Foundation

/// Rename, duplicate, and delete for the navigator's page menu. The notebook
/// list lives on `WriteAPI`. The store has no duplicate route, so a copy is a
/// new page plus `put` ops, with each image and PDF uploaded again because
/// assets live inside their page.
struct WritePageActions {
    var apiBase: URL = APIConfig.apiBaseURL
    var session: URLSession = .shared
    var token: () async -> String? = {
        await MainActor.run { WriteBearer.token() }
    }

    func rename(_ pageId: String, to title: String) async throws {
        _ = try await data("PATCH", "pages/\(pageId)", body: try encode(["title": title]), headers: jsonHeader)
    }

    func delete(_ pageId: String) async throws {
        _ = try await data("DELETE", "pages/\(pageId)")
    }

    func createNotebook(title: String) async throws -> String {
        let made: Created = try await json("POST", "notebooks", body: try encode(["title": title]), headers: jsonHeader)
        return made.id
    }

    func renameNotebook(_ id: String, to title: String) async throws {
        _ = try await data("PATCH", "notebooks/\(id)", body: try encode(["title": title]), headers: jsonHeader)
    }

    /// The store moves the folder to `.trash/`.
    func deleteNotebook(_ id: String) async throws {
        _ = try await data("DELETE", "notebooks/\(id)")
    }

    func createSection(notebookId: String, title: String, color: String) async throws -> String {
        let body = ["notebookId": notebookId, "title": title, "color": color]
        let made: Created = try await json("POST", "sections", body: try encode(body), headers: jsonHeader)
        return made.id
    }

    func renameSection(_ id: String, to title: String) async throws {
        _ = try await data("PATCH", "sections/\(id)", body: try encode(["title": title]), headers: jsonHeader)
    }

    func deleteSection(_ id: String) async throws {
        _ = try await data("DELETE", "sections/\(id)")
    }

    private struct Created: Decodable {
        var id: String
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

/// New, rename, and delete for notebooks and sections. A new notebook or
/// section gets a first page so it opens straight onto a canvas.
extension WriteShellModel {
    static let sectionColors = ["#2BA8A0", "#E0803A", "#7A6FD6", "#D65A7A", "#3A86E0", "#8A7BB8"]

    func addNotebook(titled raw: String) {
        let title = Self.cleanTitle(raw) ?? "Untitled"
        let color = Self.sectionColors[0]
        guard loadsFromAPI else {
            let page = WriteNavPage(id: UUID().uuidString, title: "Page 1", updated: Date())
            let section = WriteNavSection(id: UUID().uuidString, title: "Notes", colorHex: color, pages: [page])
            let notebook = WriteNavNotebook(id: UUID().uuidString, title: title, sections: [section])
            notebooks.append(notebook)
            selectNotebook(notebook.id)
            return
        }
        Task {
            let actions = WritePageActions()
            guard let notebookId = try? await actions.createNotebook(title: title) else { return }
            if let sectionId = try? await actions.createSection(notebookId: notebookId, title: "Notes", color: color) {
                _ = try? await WriteAPI.createPage(sectionId: sectionId, title: "Page 1")
            }
            await loadNotebooks()
            if notebooks.contains(where: { $0.id == notebookId }) { selectNotebook(notebookId) }
        }
    }

    func addSection(titled raw: String) {
        guard let nb = notebooks.firstIndex(where: { $0.id == notebook?.id }) else { return }
        let notebookId = notebooks[nb].id
        let title = Self.cleanTitle(raw) ?? "Untitled"
        let color = Self.sectionColors[notebooks[nb].sections.count % Self.sectionColors.count]
        guard loadsFromAPI else {
            let page = WriteNavPage(id: UUID().uuidString, title: "Page 1", updated: Date())
            let section = WriteNavSection(id: UUID().uuidString, title: title, colorHex: color, pages: [page])
            notebooks[nb].sections.append(section)
            selectSection(section.id)
            return
        }
        Task {
            let actions = WritePageActions()
            guard let sectionId = try? await actions.createSection(notebookId: notebookId, title: title, color: color) else { return }
            _ = try? await WriteAPI.createPage(sectionId: sectionId, title: "Page 1")
            await loadNotebooks()
            guard notebooks.contains(where: { $0.id == notebookId && $0.sections.contains { $0.id == sectionId } }) else { return }
            selectedNotebookID = notebookId
            selectSection(sectionId)
        }
    }

    func renameNotebook(_ id: String, to raw: String) {
        guard let title = Self.cleanTitle(raw),
              let nb = notebooks.firstIndex(where: { $0.id == id }),
              notebooks[nb].title != title
        else { return }
        let old = notebooks[nb].title
        notebooks[nb].title = title
        guard loadsFromAPI else { return }
        Task {
            do { try await WritePageActions().renameNotebook(id, to: title) } catch {
                if let nb = notebooks.firstIndex(where: { $0.id == id }) { notebooks[nb].title = old }
            }
        }
    }

    func renameSection(_ id: String, to raw: String) {
        guard let title = Self.cleanTitle(raw), let (nb, sec) = locateSection(id),
              notebooks[nb].sections[sec].title != title
        else { return }
        let old = notebooks[nb].sections[sec].title
        notebooks[nb].sections[sec].title = title
        guard loadsFromAPI else { return }
        Task {
            do { try await WritePageActions().renameSection(id, to: title) } catch {
                if let (nb, sec) = locateSection(id) { notebooks[nb].sections[sec].title = old }
            }
        }
    }

    func deleteNotebook(_ id: String) {
        guard let nb = notebooks.firstIndex(where: { $0.id == id }) else { return }
        let removed = notebooks.remove(at: nb)
        if selectedNotebookID == id || notebook == nil {
            let next = notebooks.indices.contains(nb) ? notebooks[nb] : notebooks.last
            if let next { selectNotebook(next.id) } else {
                selectedNotebookID = nil
                selectedSectionID = nil
                selectedPageID = nil
            }
        }
        guard loadsFromAPI else { return }
        Task {
            do { try await WritePageActions().deleteNotebook(id) } catch {
                notebooks.insert(removed, at: min(nb, notebooks.count))
            }
        }
    }

    func deleteSection(_ id: String) {
        guard let (nb, sec) = locateSection(id) else { return }
        let notebookId = notebooks[nb].id
        let removed = notebooks[nb].sections.remove(at: sec)
        if selectedSectionID == id {
            let sections = notebooks[nb].sections
            let next = sections.indices.contains(sec) ? sections[sec] : sections.last
            selectedSectionID = next?.id
            selectedPageID = next?.pages.first?.id
        }
        guard loadsFromAPI else { return }
        Task {
            do { try await WritePageActions().deleteSection(id) } catch {
                if let nb = notebooks.firstIndex(where: { $0.id == notebookId }) {
                    notebooks[nb].sections.insert(removed, at: min(sec, notebooks[nb].sections.count))
                }
            }
        }
    }

    private func locateSection(_ id: String) -> (Int, Int)? {
        for (nb, notebook) in notebooks.enumerated() {
            if let sec = notebook.sections.firstIndex(where: { $0.id == id }) { return (nb, sec) }
        }
        return nil
    }

    private static func cleanTitle(_ raw: String) -> String? {
        let title = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return title.isEmpty ? nil : title
    }
}
