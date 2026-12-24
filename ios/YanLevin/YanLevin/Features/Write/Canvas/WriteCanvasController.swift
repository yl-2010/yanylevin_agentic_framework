import SwiftUI
import UIKit

/// What the Ask agent button hands to whoever starts the Write chat (O5/G4).
/// `bbox` is `[minX, minY, maxX, maxY]` in page points around the batch.
struct WriteAskAgentRequest: Equatable {
    var pageId: String
    var batch: String
    var strokeIds: [String]
    var bbox: [Double]
}

private struct WriteAskAgentKey: EnvironmentKey {
    static let defaultValue: ((WriteAskAgentRequest) async -> Bool)? = nil
}

private struct WriteInsertPDFKey: EnvironmentKey {
    static let defaultValue: (() -> Void)? = nil
}

extension EnvironmentValues {
    /// Called when Yan taps Ask agent after writing with the agentic pen. The
    /// batch's strokes are already flushed when this runs. True once the chat
    /// that received the batch image is running.
    var writeAskAgent: ((WriteAskAgentRequest) async -> Bool)? {
        get { self[WriteAskAgentKey.self] }
        set { self[WriteAskAgentKey.self] = newValue }
    }

    /// Shows the insert PDF button when set (G4 owns the importer).
    var writeInsertPDF: (() -> Void)? {
        get { self[WriteInsertPDFKey.self] }
        set { self[WriteInsertPDFKey.self] = newValue }
    }
}

struct WriteUndoChip: Identifiable, Equatable {
    let id = UUID()
    var page: CGPoint
    var author: String?
    /// The agent call that made the edit, when the journal named it.
    var call: String?
    var view: CGPoint = .zero
}

/// Per-page canvas state for the slot: the open session, tools, and the overlays
/// (Ask agent, Undo chips, edge chip, toast). Tools live in the system tool picker.
@MainActor
final class WriteCanvasController: ObservableObject {
    @Published private(set) var tool: WriteTool = .pen
    @Published private(set) var pageId: String?
    @Published private(set) var backgroundHex: String?
    @Published private(set) var askAgentAnchor: CGPoint?
    @Published private(set) var undoChips: [WriteUndoChip] = []
    @Published private(set) var edgeChip: (edge: WriteEdge, center: CGPoint)?
    /// Where the recenter button sits. Nil while some content is on screen.
    @Published private(set) var recenterCenter: CGPoint?
    @Published var toast: String?
    @Published private(set) var canRedo = false {
        didSet { host?.canvas.routedUndo.stateChanged() }
    }

    var agentic = WriteAgenticTracker()
    private(set) var session: WritePageSession?
    weak var host: WriteCanvasHostView? {
        didSet {
            host?.canvas.routedUndo.undoable = { [weak self] in self?.session != nil }
            host?.canvas.routedUndo.redoable = { [weak self] in self?.canRedo ?? false }
        }
    }
    var onAskAgent: ((WriteAskAgentRequest) async -> Bool)?
    /// Shown as the tool picker's accessory item when set.
    var onInsertPDF: (() -> Void)? {
        didSet {
            guard (oldValue == nil) != (onInsertPDF == nil) else { return }
            host?.tools.picker.accessoryItem = onInsertPDF == nil ? nil : UIBarButtonItem(
                title: "Insert PDF", image: UIImage(systemName: "doc.badge.plus"),
                primaryAction: UIAction { [weak self] _ in self?.onInsertPDF?() })
        }
    }

    private var lastAgentEdit: CGPoint?
    private var opening: Task<Void, Never>?
    private var toastTask: Task<Void, Never>?
    private let sync: WriteSyncing
    let assets: WriteAssetSource

    var agentUIColor: UIColor { UIColor(YLTheme.chatOrange) }

    init() {
        if let demo = WriteCanvasDemo.shared {
            sync = demo
            assets = demo
        } else {
            let token: () async -> String? = { await MainActor.run { WriteBearer.token() } }
            sync = WriteSyncClient(apiBase: APIConfig.apiBaseURL, token: token)
            assets = WriteRemoteAssets(apiBase: APIConfig.apiBaseURL, token: token)
        }
    }

    // MARK: Session

    func open(pageId: String?, title: String) {
        guard pageId != self.pageId else { return }
        opening?.cancel()
        closeSession()
        self.pageId = pageId
        guard let pageId else {
            backgroundHex = nil
            host?.clearPage()
            return
        }
        opening = Task { [weak self] in
            guard let self else { return }
            let session: WritePageSession
            do {
                session = try await WritePageSession.open(pageId: pageId, sync: self.sync)
            } catch {
                let page = WritePage(schema: 1, id: pageId, title: title, rev: 0)
                session = WritePageSession(pageId: pageId, cache: WriteTileCache(snapshot: WritePageSnapshot(page: page, tiles: [])), sync: self.sync)
            }
            guard !Task.isCancelled, self.pageId == pageId else {
                session.close()
                return
            }
            self.attach(session)
        }
    }

    func attach(_ session: WritePageSession) {
        self.session = session
        backgroundHex = session.cache.page.background?.hex
        session.onChange = { [weak self] change in self?.sessionChanged(change) }
        host?.objectLayer.pageId = session.pageId
        host?.objectLayer.assets = assets
        host?.setNeedsLayout()
        host?.reloadAll(scrollHome: true)
        host?.refreshPen()
        refreshRecenter()
        canRedo = session.canRedo
        WriteCanvasDemo.runScript(controller: self)
    }

    func closeSession() {
        host?.commitOpenInk(closing: true)
        session?.close()
        session = nil
        host?.refreshPen()
        agentic = WriteAgenticTracker()
        askAgentAnchor = nil
        undoChips = []
        edgeChip = nil
        lastAgentEdit = nil
        recenterCenter = nil
    }

    private func sessionChanged(_ change: WriteChange) {
        if let bg = change.background { backgroundHex = bg }
        if change.reloaded { backgroundHex = session?.cache.page.background?.hex }
        let author = change.origins.values.compactMap(\.by).first(where: WriteAgentEditCheck.isAgent)
            ?? change.upserted.first(where: { WriteAgentEditCheck.isAgent($0.by) })?.by
            ?? session.flatMap { WriteLiveEvents.lastEvent[$0.pageId]?.by }
        host?.apply(change, author: author)
        if !change.skipped.isEmpty {
            let n = change.skipped.count
            showToast(n == 1 ? "Skipped 1 item the agent changed" : "Skipped \(n) items the agent changed")
        }
        canRedo = session?.canRedo ?? false
        refreshRecenter()
    }

    func didCommitLocal() {
        canRedo = session?.canRedo ?? false
        refreshOverlays()
        refreshRecenter()
    }

    // MARK: Undo

    func undo() {
        guard let session else { return }
        host?.commitOpenInk()
        Task {
            do {
                _ = try await session.undo()
            } catch {
                showToast("Undo failed. Try again when online.")
            }
            canRedo = session.canRedo
        }
    }

    func redo() {
        guard let session else { return }
        Task {
            _ = try? await session.redo()
            canRedo = session.canRedo
        }
    }

    /// The Undo chip on an agent edit of Yan's ink: undoes that exact call, or the
    /// author's last call when the journal did not name one.
    func undoAgentEdit(_ chip: WriteUndoChip) {
        undoChips.removeAll { $0.id == chip.id }
        guard let session else { return }
        Task {
            do {
                if let call = chip.call {
                    try await session.undoRemote(call: call)
                } else {
                    let by = chip.author ?? WriteLiveEvents.lastEvent[session.pageId]?.by
                    _ = try await sync.undo(session.pageId, WriteUndoRequest(call: nil, by: by, last: true))
                    await session.catchUp(forceReload: true)
                }
                lastAgentEdit = nil
                edgeChip = nil
            } catch {
                showToast("Couldn't undo the agent edit")
            }
        }
    }

    func showUndoChip(at page: CGPoint, author: String?, call: String?) {
        var chip = WriteUndoChip(page: page, author: author, call: call)
        chip.view = host?.viewPoint(page: page) ?? .zero
        undoChips.append(chip)
        let id = chip.id
        Task {
            try? await Task.sleep(for: .seconds(3))
            undoChips.removeAll { $0.id == id }
        }
    }

    // MARK: Agent edits

    func agentEdited(at page: CGPoint) {
        lastAgentEdit = page
        refreshOverlays()
    }

    func scrollToLastAgentEdit() {
        guard let p = lastAgentEdit else { return }
        host?.scrollTo(page: p, animated: true)
    }

    // MARK: Agentic pen

    func askAgent() {
        guard let session, let closed = agentic.close() else { return }
        askAgentAnchor = nil
        let glow = host?.effects.holdBatchGlow()
        let request = WriteAskAgentRequest(pageId: session.pageId, batch: closed.batch, strokeIds: closed.strokeIds,
                                           bbox: WriteCanvasGeometry.bbox(closed.bounds))
        WriteAskViewport.remember(host, bbox: request.bbox)
        let pageId = session.pageId
        let strokeIds = closed.strokeIds
        Task {
            await session.flush()
            let started = if let onAskAgent { await onAskAgent(request) } else { false }
            if started {
                host?.fadeAgenticInk(pageId: pageId, strokeIds: strokeIds, glow: glow)
            } else {
                host?.effects.dropHeldGlow(glow)
            }
        }
    }

    func dismissAskAgent() {
        _ = agentic.close()
        askAgentAnchor = nil
        host?.effects.clearBatchGlow()
    }

    func fadeAgenticInk(pageId: String, strokeIds: [String], glow: CAShapeLayer? = nil) {
        host?.fadeAgenticInk(pageId: pageId, strokeIds: strokeIds, glow: glow)
    }

    // MARK: Tools

    func toolChanged(_ next: WriteTool) {
        tool = next
    }

    // MARK: Overlays

    var showsAskAgent: Bool {
        WriteAskAgentVisibility.isShown(tool: tool, batchOpen: askAgentAnchor != nil)
    }

    func viewportChanged() {
        refreshOverlays()
        refreshRecenter()
    }

    func recenter() {
        host?.recenterOnContent()
    }

    /// Erased and faded agentic ink cannot hold the Ask button.
    private func agenticInkVisible(_ id: String) -> Bool {
        guard let o = session?.cache.object(id) else { return false }
        return !o.isDeleted && o.faded != true
    }

    private func refreshRecenter() {
        let next = host.flatMap { $0.isLostInBlank ? $0.recenterButtonCenter : nil }
        if next != recenterCenter { recenterCenter = next }
    }

    private func refreshOverlays() {
        guard let host else { return }
        if let page = agentic.anchor(drawOrder: host.strokeDrawOrder(), isVisible: { self.agenticInkVisible($0) }) {
            askAgentAnchor = host.viewPoint(page: page)
        } else if askAgentAnchor != nil {
            askAgentAnchor = nil
        }
        if !undoChips.isEmpty {
            undoChips = undoChips.map { var c = $0; c.view = host.viewPoint(page: c.page); return c }
        }
        if let p = lastAgentEdit {
            let placed = WriteEdgeChipPlacement.place(target: host.viewPoint(page: p), in: host.bounds)
            if placed?.edge != edgeChip?.edge || placed?.center != edgeChip?.center { edgeChip = placed }
        }
    }

    func showToast(_ text: String) {
        toast = text
        toastTask?.cancel()
        toastTask = Task {
            try? await Task.sleep(for: .seconds(2.2))
            guard !Task.isCancelled else { return }
            toast = nil
        }
    }
}
