import Foundation
import SwiftUI

/// Bearer for `/api/home/write`. DEBUG guest test mode sends no Authorization
/// header unless the session has full access. A signed-in denied session takes
/// the same guest path, because a present token is never treated as a guest.
enum WriteBearer {
    @MainActor
    static func token() -> String? {
        let auth = AuthStore.shared
        #if DEBUG
        if WriteGuestTestAccess.enabled {
            guard auth.hasFullAccess, let token = auth.session?.token, !token.isEmpty else { return nil }
            return token
        }
        #endif
        guard let token = auth.session?.token, !token.isEmpty else { return nil }
        return token
    }
}

/// Last canvas viewport, `[x, y, w, h]` in page points, for `agent/start`.
@MainActor
enum WriteAskViewport {
    static var latest: [Double] = [0, 0, 800, 600]

    static func remember(_ host: WriteCanvasHostView?, bbox: [Double]) {
        if let view = host?.pageViewport(), view.count == 4, view[2] > 1, view[3] > 1 {
            latest = view
            return
        }
        guard bbox.count == 4 else { return }
        latest = [
            bbox[0] - 80,
            bbox[1] - 80,
            max(240, bbox[2] - bbox[0] + 160),
            max(180, bbox[3] - bbox[1] + 160),
        ]
    }
}

/// Opens the Write panel on a chat `POST /agent/start` just created.
@MainActor
final class WriteAgentHandoff: ObservableObject {
    static let shared = WriteAgentHandoff()

    struct Ticket: Equatable {
        var sessionId: String
        var nonce: UUID
    }

    @Published var ticket: Ticket?

    func open(sessionId: String) {
        ticket = Ticket(sessionId: sessionId, nonce: UUID())
    }
}

/// A PDF handed to the app from Files, or copied out of the importer.
@MainActor
final class WritePDFInbox: ObservableObject {
    static let shared = WritePDFInbox()
    @Published private(set) var generation = 0
    private var url: URL?

    /// Copies a PDF into tmp and bumps `generation`. False for anything else.
    @discardableResult
    func offer(_ url: URL) -> Bool {
        guard let copy = Self.copyIn(url) else { return false }
        self.url = copy
        generation += 1
        return true
    }

    func take() -> URL? {
        let next = url
        url = nil
        return next
    }

    static func copyIn(_ url: URL) -> URL? {
        guard url.isFileURL, url.pathExtension.lowercased() == "pdf" else { return nil }
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let dest = FileManager.default.temporaryDirectory
            .appendingPathComponent("write-import-\(UUID().uuidString).pdf")
        do {
            try FileManager.default.copyItem(at: url, to: dest)
            return dest
        } catch {
            return nil
        }
    }
}

/// Notebook list, page create, PDF upload, and Write agent start.
@MainActor
enum WriteAPI {
    static func notebooks() async throws -> [WriteNavNotebook] {
        try await notebooksWithVersion().notebooks
    }

    /// The tree and the `version` the server stamped before it read it.
    static func notebooksWithVersion() async throws -> (version: String?, notebooks: [WriteNavNotebook]) {
        let res: Tree = try await APIClient.shared.request(
            "api/home/write/notebooks",
            bearer: WriteBearer.token()
        )
        return (res.version, res.notebooks.map(nav))
    }

    /// Changes whenever a notebook, section, or page is created, edited, or
    /// deleted, and when the API restarts. Cheap enough to poll.
    static func treeVersion() async throws -> String? {
        let res: TreeVersion = try await APIClient.shared.request(
            "api/home/write/tree-version",
            bearer: WriteBearer.token()
        )
        return res.version
    }

    static func createPage(sectionId: String, title: String) async throws -> String {
        let res: Created = try await APIClient.shared.request(
            "api/home/write/pages",
            method: "POST",
            body: CreatePage(sectionId: sectionId, title: title),
            bearer: WriteBearer.token()
        )
        return res.id
    }

    static func uploadPDF(pageId: String, data: Data, filename: String) async throws -> String {
        let res: Upload = try await APIClient.shared.upload(
            "api/home/write/pages/\(pageId)/assets",
            data: data,
            headers: [
                "Content-Type": "application/pdf",
                "x-file-name": filename,
            ],
            bearer: WriteBearer.token()
        )
        return res.assetId
    }

    static func printPDF(pageId: String, assetId: String) async throws {
        let _: Printed = try await APIClient.shared.request(
            "api/home/write/pages/\(pageId)/print",
            method: "POST",
            body: PrintBody(assetId: assetId, x: 48, y: 48, width: 520),
            bearer: WriteBearer.token()
        )
    }

    /// Nil on 403, including guest test mode, which cannot start an agent.
    static func startAgent(pageId: String, batchId: String, viewport: [Double]) async throws -> String? {
        do {
            let res: Started = try await APIClient.shared.request(
                "api/home/write/agent/start",
                method: "POST",
                body: StartBody(pageId: pageId, batchId: batchId, viewport: viewport),
                bearer: WriteBearer.token()
            )
            let sid = res.sessionId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return sid.isEmpty ? nil : sid
        } catch let APIError.http(code, _) where code == 403 {
            return nil
        }
    }

    private static func nav(_ notebook: TreeNotebook) -> WriteNavNotebook {
        WriteNavNotebook(
            id: notebook.id,
            title: notebook.title.isEmpty ? "Untitled" : notebook.title,
            sections: notebook.sections.map { section in
                WriteNavSection(
                    id: section.id,
                    title: section.title.isEmpty ? "Untitled" : section.title,
                    colorHex: section.color ?? "#3D5A80",
                    pages: section.pages.map { page in
                        WriteNavPage(
                            id: page.id,
                            title: page.title.isEmpty ? "Untitled" : page.title,
                            updated: iso(page.updated ?? page.created),
                            thumbnailURL: absolute(page.thumb)
                        )
                    }
                )
            },
            colorHex: notebook.color
        )
    }

    private static func absolute(_ path: String?) -> URL? {
        guard let path, !path.isEmpty else { return nil }
        if let url = URL(string: path), url.scheme != nil { return url }
        let rel = path.hasPrefix("/") ? String(path.dropFirst()) : path
        return APIConfig.apiBaseURL.appending(path: rel)
    }

    private static func iso(_ raw: String?) -> Date {
        guard let raw else { return Date() }
        return fractional.date(from: raw) ?? plain.date(from: raw) ?? Date()
    }

    private static let fractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private static let plain: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()

    private struct Tree: Decodable {
        var version: String?
        var notebooks: [TreeNotebook]
    }
    private struct TreeVersion: Decodable { var version: String? }
    private struct TreeNotebook: Decodable {
        var id: String
        var title: String
        var color: String?
        var sections: [TreeSection]
    }
    private struct TreeSection: Decodable {
        var id: String
        var title: String
        var color: String?
        var pages: [TreePage]
    }
    private struct TreePage: Decodable {
        var id: String
        var title: String
        var updated: String?
        var created: String?
        var thumb: String?
    }
    private struct CreatePage: Encodable {
        var sectionId: String
        var title: String
    }
    private struct Created: Decodable { var id: String }
    private struct Upload: Decodable { var assetId: String }
    private struct PrintBody: Encodable {
        var assetId: String
        var x: Double
        var y: Double
        var width: Double
    }
    private struct Printed: Decodable { var ok: Bool? }
    private struct StartBody: Encodable {
        var pageId: String
        var batchId: String
        var viewport: [Double]
    }
    private struct Started: Decodable { var sessionId: String? }
}

enum WriteLaunchSync {
    @MainActor
    static func flushQueued() async {
        let sync = WriteSyncClient(apiBase: APIConfig.apiBaseURL) {
            await MainActor.run { WriteBearer.token() }
        }
        await WriteQueueReplay.flushAll(sync: sync)
    }
}
