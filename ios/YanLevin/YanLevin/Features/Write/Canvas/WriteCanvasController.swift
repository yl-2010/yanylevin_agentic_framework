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
    static let defaultValue: ((WriteAskAgentRequest) -> Void)? = nil
}

private struct WriteInsertPDFKey: EnvironmentKey {
    static let defaultValue: (() -> Void)? = nil
}

extension EnvironmentValues {
    /// Called when Yan taps Ask agent after writing with the agentic pen. The
    /// batch's strokes are already flushed to the server when this runs.
    var writeAskAgent: ((WriteAskAgentRequest) -> Void)? {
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

struct WritePaletteRequest: Equatable {
    var row: WritePaletteRow
    var hover: CGPoint?
}

/// Per-page canvas state for the slot: the open session, tools, and the overlays
/// (Ask agent, Undo chips, edge chip, palette, toast).
@MainActor
final class WriteCanvasController: ObservableObject {
    @Published var tools = WriteToolState() {
        didSet {
            host?.apply(tools: tools, agentColor: agentUIColor)
            if agentic.isOpen, WriteAskAgentVisibility.hides(from: oldValue.tool, to: tools.tool) { dismissAskAgent() }
        }
    }
    @Published private(set) var pageId: String?
    @Published private(set) var backgroundHex: String?
    @Published var palette: WritePaletteRequest?
    @Published private(set) var askAgentAnchor: CGPoint?
    @Published private(set) var undoChips: [WriteUndoChip] = []
    @Published private(set) var edgeChip: (edge: WriteEdge, center: CGPoint)?
    @Published var toast: String?
    @Published var isEditingText = false
    @Published private(set) var canRedo = false

    var agentic = WriteAgenticTracker()
    private(set) var session: WritePageSession?
    weak var host: WriteCanvasHostView? {
        didSet { host?.apply(tools: tools, agentColor: agentUIColor) }
    }
    var onAskAgent: ((WriteAskAgentRequest) -> Void)?

    private var lastAgentEdit: CGPoint?
    private var opening: Task<Void, Never>?
    private var toastTask: Task<Void, Never>?
    private var colorPickerDelegate: WriteColorPickerDelegate?
    private let sync: WriteSyncing
    let assets: WriteAssetSource

    var agentUIColor: UIColor { UIColor(YLTheme.chatOrange) }

    init() {
        if let demo = WriteCanvasDemo.shared {
            sync = demo
            assets = demo
        } else {
            let token: () async -> String? = { await MainActor.run { AuthStore.shared.session?.token } }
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
        guard let pageId else { return }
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

    private func attach(_ session: WritePageSession) {
        self.session = session
        backgroundHex = session.cache.page.background?.hex
        session.onChange = { [weak self] change in self?.sessionChanged(change) }
        host?.objectLayer.pageId = session.pageId
        host?.objectLayer.assets = assets
        host?.setNeedsLayout()
        host?.reloadAll(scrollHome: true)
        canRedo = session.canRedo
        WriteCanvasDemo.runScript(controller: self)
    }

    func closeSession() {
        session?.close()
        session = nil
        agentic = WriteAgenticTracker()
        askAgentAnchor = nil
        undoChips = []
        edgeChip = nil
        lastAgentEdit = nil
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
    }

    func didCommitLocal() {
        canRedo = session?.canRedo ?? false
        refreshOverlays()
    }

    // MARK: Undo

    func undo() {
        guard let session, !isEditingText else { return }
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
        guard let session, !isEditingText else { return }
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
                host?.effects.clearAgentEdit()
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
        host?.effects.clearBatchGlow()
        let request = WriteAskAgentRequest(pageId: session.pageId, batch: closed.batch, strokeIds: closed.strokeIds,
                                           bbox: WriteCanvasGeometry.bbox(closed.bounds))
        Task {
            await session.flush()
            onAskAgent?(request)
        }
    }

    func dismissAskAgent() {
        _ = agentic.close()
        askAgentAnchor = nil
        host?.effects.clearBatchGlow()
    }

    // MARK: Pencil

    func handlePencilTap(_ action: WritePencilAction, hover: CGPoint?) {
        var t = tools
        let outcome = t.handleTap(action)
        tools = t
        route(outcome, hover: hover)
    }

    func handlePencilSqueeze(_ action: WritePencilAction, ended: Bool, hover: CGPoint?) {
        var t = tools
        let outcome = t.handleSqueeze(action, ended: ended)
        tools = t
        route(outcome, hover: hover)
    }

    private func route(_ outcome: WritePencilOutcome, hover: CGPoint?) {
        if case .showPalette(let row) = outcome { showPalette(row, at: hover) }
    }

    func showPalette(_ row: WritePaletteRow, at hover: CGPoint?) {
        palette = WritePaletteRequest(row: row, hover: hover ?? host?.lastPencilPoint)
    }

    /// The system picker for colors the row has no dot for, anchored at `source` (window coordinates).
    func showColorPicker(from source: CGRect?) {
        let tool = tools.activePresetTool
        guard tool != .agentic, let host, var presenter = host.window?.rootViewController else { return }
        while let next = presenter.presentedViewController { presenter = next }
        palette = nil
        let picker = UIColorPickerViewController()
        picker.supportsAlpha = false
        picker.selectedColor = UIColor(Color(writeHex: tools.colorHex(for: tool)) ?? .black)
        let delegate = WriteColorPickerDelegate { [weak self] color in
            self?.tools.setColor(WriteDrawingConverter.hex(color), for: tool)
        }
        colorPickerDelegate = delegate
        picker.delegate = delegate
        picker.modalPresentationStyle = .popover
        if let pop = picker.popoverPresentationController {
            pop.sourceView = host
            pop.sourceRect = source.map { host.convert($0, from: nil) }
                ?? CGRect(x: host.bounds.midX, y: host.bounds.maxY - 80, width: 1, height: 1)
            pop.permittedArrowDirections = [.down, .up]
        }
        presenter.present(picker, animated: true)
    }

    // MARK: Overlays

    func viewportChanged() {
        refreshOverlays()
    }

    private func refreshOverlays() {
        guard let host else { return }
        if agentic.isOpen {
            let r = agentic.bounds
            askAgentAnchor = host.viewPoint(page: CGPoint(x: r.maxX, y: r.minY))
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


@MainActor
final class WriteColorPickerDelegate: NSObject, UIColorPickerViewControllerDelegate {
    private let onPick: (UIColor) -> Void

    init(onPick: @escaping (UIColor) -> Void) {
        self.onPick = onPick
    }

    func colorPickerViewController(_ viewController: UIColorPickerViewController, didSelect color: UIColor, continuously: Bool) {
        onPick(color)
    }
}
