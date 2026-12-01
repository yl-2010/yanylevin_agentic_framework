import PencilKit
import SwiftUI

/// The Write tab: `WriteView` with the canvas and agent panel slots filled.
/// The canvas engine fills `WriteCanvasSlot`, the agent chat fills
/// `WritePanelSlot`. This file only arranges them.
struct WriteTabView: View {
    @StateObject private var model = WriteShellModel(notebooks: [], loadsFromAPI: true)
    @ObservedObject private var pdfInbox = WritePDFInbox.shared
    @EnvironmentObject private var auth: AuthStore
    @EnvironmentObject private var nav: AppNavigationStore
    @Environment(\.scenePhase) private var scenePhase
    @State private var showPDFImporter = false

    var body: some View {
        WriteView(model: model, gap: WriteShellDebug.gap ?? 6) { context in
            WriteCanvasSlot(model: model, context: context)
        } panel: { context in
            WritePanelSlot(context: context)
        }
        .environment(\.writeAskAgent) { req in
            Task { await model.askAgent(req) }
        }
        .environment(\.writeInsertPDF) {
            showPDFImporter = true
        }
        .fileImporter(
            isPresented: $showPDFImporter,
            allowedContentTypes: [.pdf],
            allowsMultipleSelection: false
        ) { result in
            guard case .success(let urls) = result, let url = urls.first,
                  let copy = WritePDFInbox.copyIn(url) else { return }
            Task { await model.importPDF(from: copy) }
        }
        .task {
            await model.loadNotebooks()
            notebooksLoaded = true
            openLinkedPage(clear: true)
        }
        .onAppear { openLinkedPage(clear: notebooksLoaded) }
        .onChange(of: nav.writePageHandoff) { _, _ in
            openLinkedPage(clear: notebooksLoaded)
        }
        .task(id: auth.hasFullAccess ? (auth.session?.token ?? "full") : "guest") {
            await model.liveLoop()
        }
        .onChange(of: scenePhase) { _, phase in
            guard phase == .active else { return }
            Task { await model.loadNotebooks() }
        }
        .onChange(of: pdfInbox.generation) { _, _ in
            guard let url = pdfInbox.take() else { return }
            Task { await model.importPDF(from: url) }
        }
    }

    /// False while the first notebook load is still in flight. A link applied
    /// then stays set so the load can select the page in the real tree.
    @State private var notebooksLoaded = false

    private func openLinkedPage(clear: Bool) {
        guard let handoff = nav.writePageHandoff else { return }
        model.open(pageId: handoff.pageId, notebookId: handoff.notebookId, sectionId: handoff.sectionId)
        if clear { nav.writePageHandoff = nil }
    }
}

/// What a slot needs to lay itself out and talk to the shell.
struct WriteSlotContext {
    var notebook: WriteNavNotebook?
    var section: WriteNavSection?
    var page: WriteNavPage?
    /// Display corner radius. The canvas panel's corners and the panel's
    /// screen corners use it.
    var cornerRadius: CGFloat
    /// Size of the slot. The panel slot is the panel body, without the flare.
    var size: CGSize
    /// Screen safe area that falls inside this slot (status bar, tab pill,
    /// home indicator). The slot draws edge to edge and pads its own controls.
    var safeArea: EdgeInsets
    /// Top of a 44 pt row centered on the floating tab pill. The shell's
    /// corner buttons and the panel header sit on it.
    var chromeRowTop: CGFloat
    /// Where this slot's own header row may start without sitting under the
    /// tab pill: the pill row for the landscape panel, one row lower otherwise.
    var headerRowTop: CGFloat
    /// The page's `background`, or white. The shell paints it behind the
    /// canvas slot.
    var canvasBackground: Color
    var isPanelOpen: Bool
    /// Portrait: the panel floats over a full-width canvas.
    var isPanelOverlay: Bool
    /// The panel's full shape in a frame `flareWidth` wider than the slot on
    /// the leading side. An overlay that must follow the panel outline (the
    /// history drawer) uses `.padding(.leading, -flareWidth)` and clips to it.
    var panelShape: WriteAgentPanelShape
    var flareWidth: CGFloat
    /// Write history over the panel: 0 hidden, 1 open. It follows the finger
    /// during the shell's right-edge swipe; the panel slot draws the drawer.
    var historyProgress: CGFloat
    var isHistoryOpen: Bool
    var openHistory: () -> Void
    /// Call after a chat is picked. The panel stays open.
    var closeHistory: () -> Void
    var togglePanel: () -> Void
    var toggleNavigator: () -> Void
    /// The Write agent turn for this session id just finished.
    var agentTurnEnded: (String) -> Void

    /// Page fields copied from the model at the last split render go stale
    /// while a swipe is moving, so the canvas reads the live page from here.
    @MainActor
    func withLivePage(from model: WriteShellModel) -> WriteSlotContext {
        var copy = self
        copy.notebook = model.notebook
        copy.section = model.section
        copy.page = model.page
        copy.canvasBackground = WriteCanvasBackground.color(for: model.page)
        copy.isPanelOpen = model.isPanelOpen
        copy.historyProgress = model.historyReveal
        copy.isHistoryOpen = model.isHistoryOpen
        return copy
    }
}

/// Shell state shared by the navigator and both slots. The navigator lists
/// notebooks from `GET /api/home/write/notebooks` when `loadsFromAPI` is set.
@MainActor
final class WriteShellModel: ObservableObject {
    @Published var notebooks: [WriteNavNotebook]
    @Published var selectedNotebookID: String?
    @Published var selectedSectionID: String?
    @Published var selectedPageID: String?
    @Published var isPanelOpen: Bool
    @Published var isHistoryOpen = false
    @Published var isNavigatorOpen: Bool
    /// Finger-driven reveal while a swipe is live; nil when settled.
    @Published var panelDrag: CGFloat?
    @Published var historyDrag: CGFloat?
    @Published var navigatorDrag: CGFloat?

    let loadsFromAPI: Bool
    private let sse = MacSSEClient()
    private let pageActions = WritePageActions()
    private var queuedPDF: URL?

    let panelHapticGate = YLHalfwayHapticGate()
    let historyHapticGate = YLHalfwayHapticGate()
    let navigatorHapticGate = YLHalfwayHapticGate()

    /// Strokes to fade when the agent turn that was started from them finishes.
    private var agentFadeBySession: [String: (pageId: String, strokeIds: [String])] = [:]
    @Published private(set) var inkFade: WriteInkFadeRequest?

    var panelReveal: CGFloat { panelDrag ?? (isPanelOpen ? 1 : 0) }
    var historyReveal: CGFloat { historyDrag ?? (isHistoryOpen ? 1 : 0) }
    var navigatorReveal: CGFloat { navigatorDrag ?? (isNavigatorOpen ? 1 : 0) }

    func settleNavigator(open: Bool) {
        withAnimation(YLEdgeDrawer.spring) {
            navigatorDrag = nil
            isNavigatorOpen = open
        } completion: { [weak self] in
            self?.navigatorHapticGate.reset()
        }
    }

    func settlePanel(open: Bool) {
        withAnimation(YLEdgeDrawer.spring) {
            panelDrag = nil
            isPanelOpen = open
            if !open {
                historyDrag = nil
                isHistoryOpen = false
            }
        } completion: { [weak self] in
            self?.panelHapticGate.reset()
            self?.historyHapticGate.reset()
        }
    }

    func settleHistory(open: Bool) {
        withAnimation(YLEdgeDrawer.spring) {
            historyDrag = nil
            isHistoryOpen = open && isPanelOpen
        } completion: { [weak self] in
            self?.historyHapticGate.reset()
        }
    }

    init(notebooks: [WriteNavNotebook] = WriteNavNotebook.placeholders, loadsFromAPI: Bool = false) {
        self.notebooks = notebooks
        self.loadsFromAPI = loadsFromAPI
        isPanelOpen = WriteShellDebug.panelOpen ?? false
        isNavigatorOpen = WriteShellDebug.navigatorOpen ?? false
        isHistoryOpen = isPanelOpen && WriteShellDebug.historyOpen == true
        let notebook = notebooks.first
        let section = notebook?.sections.first
        selectedNotebookID = notebook?.id
        selectedSectionID = section?.id
        selectedPageID = section?.pages.first?.id
    }

    var notebook: WriteNavNotebook? {
        notebooks.first { $0.id == selectedNotebookID } ?? notebooks.first
    }

    var section: WriteNavSection? {
        guard let notebook else { return nil }
        return notebook.sections.first { $0.id == selectedSectionID } ?? notebook.sections.first
    }

    var page: WriteNavPage? {
        section?.pages.first { $0.id == selectedPageID }
    }

    func selectNotebook(_ id: String) {
        selectedNotebookID = id
        let section = notebook?.sections.first
        selectedSectionID = section?.id
        selectedPageID = section?.pages.first?.id
    }

    func selectSection(_ id: String) {
        selectedSectionID = id
        if page == nil {
            selectedPageID = section?.pages.first?.id
        }
    }

    func selectPage(_ id: String) {
        selectedPageID = id
    }

    /// Deep link from a home chip. Selects the page, or inserts a stub until the tree has it.
    func open(pageId: String, notebookId: String? = nil, sectionId: String? = nil) {
        let id = pageId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !id.isEmpty else { return }
        if let hit = notebookAndSection(containing: id) {
            selectedNotebookID = hit.notebook
            selectedSectionID = hit.section
            selectedPageID = id
            isNavigatorOpen = false
            return
        }
        if let notebookId, notebooks.contains(where: { $0.id == notebookId }) {
            selectedNotebookID = notebookId
        }
        if let sectionId, notebook?.sections.contains(where: { $0.id == sectionId }) == true {
            selectedSectionID = sectionId
        }
        insertLinkedPage(id)
        selectedPageID = id
        isNavigatorOpen = false
    }

    private func notebookAndSection(containing pageId: String) -> (notebook: String, section: String)? {
        for notebook in notebooks {
            for section in notebook.sections where section.pages.contains(where: { $0.id == pageId }) {
                return (notebook.id, section.id)
            }
        }
        return nil
    }

    private func insertLinkedPage(_ id: String) {
        let stub = WriteNavPage(id: id, title: "Page", updated: Date())
        guard let nbIndex = notebooks.firstIndex(where: { $0.id == notebook?.id }) ?? notebooks.indices.first else {
            let section = WriteNavSection(id: "linked", title: "Linked", colorHex: "#E0803A", pages: [stub])
            notebooks = [WriteNavNotebook(id: "linked", title: "Notebook", sections: [section])]
            selectedNotebookID = "linked"
            selectedSectionID = "linked"
            return
        }
        guard let secIndex = notebooks[nbIndex].sections.firstIndex(where: { $0.id == section?.id })
            ?? notebooks[nbIndex].sections.indices.first
        else { return }
        if !notebooks[nbIndex].sections[secIndex].pages.contains(where: { $0.id == id }) {
            notebooks[nbIndex].sections[secIndex].pages.insert(stub, at: 0)
        }
        selectedNotebookID = notebooks[nbIndex].id
        selectedSectionID = notebooks[nbIndex].sections[secIndex].id
    }

    /// Local stand-in when this shell is not talking to the API.
    func addPage() {
        if loadsFromAPI {
            Task { await createPageOnServer() }
            return
        }
        guard let nb = notebooks.firstIndex(where: { $0.id == notebook?.id }),
              let sec = notebooks[nb].sections.firstIndex(where: { $0.id == section?.id })
        else { return }
        let count = notebooks[nb].sections[sec].pages.count
        let page = WriteNavPage(id: UUID().uuidString, title: "Page \(count + 1)", updated: Date())
        notebooks[nb].sections[sec].pages.append(page)
        selectedPageID = page.id
    }

    /// Swaps the placeholders for the store's tree. Keeps the current
    /// selection when that page is still in the tree.
    func loadNotebooks() async {
        guard loadsFromAPI else { return }
        let keepPage = selectedPageID
        do {
            let next = try await WriteAPI.notebooks()
            notebooks = next
            if let keepPage, page(keepPage) != nil {
                alignSelection(toPage: keepPage)
            } else if let first = notebooks.first {
                selectNotebook(first.id)
            } else {
                selectedNotebookID = nil
                selectedSectionID = nil
                selectedPageID = nil
            }
            if let url = queuedPDF, selectedPageID != nil {
                queuedPDF = nil
                await importPDF(from: url)
            }
        } catch {
            // A failed refresh leaves the open page alone.
        }
    }

    func renamePage(_ id: String, to title: String) {
        let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty, let old = locatePage(id)?.3.title, old != title else { return }
        updatePage(id) { $0.title = title }
        Task {
            do { try await pageActions.rename(id, to: title) } catch { updatePage(id) { $0.title = old } }
        }
    }

    func deletePage(_ id: String) {
        guard let (nb, sec, index, page) = locatePage(id) else { return }
        notebooks[nb].sections[sec].pages.remove(at: index)
        if selectedPageID == id {
            let pages = notebooks[nb].sections[sec].pages
            selectedPageID = pages.indices.contains(index) ? pages[index].id : pages.last?.id
        }
        Task {
            do {
                try await pageActions.delete(id)
            } catch {
                let count = notebooks[nb].sections[sec].pages.count
                notebooks[nb].sections[sec].pages.insert(page, at: min(index, count))
            }
        }
    }

    func duplicatePage(_ id: String) {
        guard let (nb, sec, _, page) = locatePage(id) else { return }
        let sectionId = notebooks[nb].sections[sec].id
        Task {
            guard let copy = try? await pageActions.duplicate(
                id, sectionId: sectionId, title: "\(page.title) copy", background: page.background
            ) else { return }
            var row = page
            row.id = copy.id
            row.title = copy.title
            row.updated = Date()
            row.thumbnailURL = nil
            guard let nb = notebooks.firstIndex(where: { $0.sections.contains { $0.id == sectionId } }),
                  let sec = notebooks[nb].sections.firstIndex(where: { $0.id == sectionId })
            else { return }
            notebooks[nb].sections[sec].pages.append(row)
            selectedPageID = row.id
        }
    }

    private func locatePage(_ id: String) -> (Int, Int, Int, WriteNavPage)? {
        for (nb, notebook) in notebooks.enumerated() {
            for (sec, section) in notebook.sections.enumerated() {
                if let index = section.pages.firstIndex(where: { $0.id == id }) {
                    return (nb, sec, index, section.pages[index])
                }
            }
        }
        return nil
    }

    private func updatePage(_ id: String, _ change: (inout WriteNavPage) -> Void) {
        guard let (nb, sec, index, _) = locatePage(id) else { return }
        change(&notebooks[nb].sections[sec].pages[index])
    }

    /// SSE `write` events are instant when the stream stays up. The public
    /// host often resets that stream, so the open page also polls `ops?since`.
    /// Guest test mode has no token and is not on Yan's event stream, so it
    /// only polls.
    func liveLoop() async {
        guard loadsFromAPI else { return }
        if let token = WriteBearer.token() {
            sse.start(path: "api/home/events", bearer: token) { data in
                _ = WriteLiveEvents.ingest(data)
            }
        }
        defer { sse.stop() }
        while !Task.isCancelled {
            if let id = selectedPageID, let session = WriteLiveEvents.session(for: id) {
                await session.catchUp()
            }
            do { try await Task.sleep(for: .seconds(1.5)) } catch { return }
        }
    }

    func askAgent(_ req: WriteAskAgentRequest) async {
        do {
            guard let sid = try await WriteAPI.startAgent(
                pageId: req.pageId,
                batchId: req.batch,
                viewport: WriteAskViewport.latest
            ) else { return }
            noteAgentStarted(sessionId: sid, pageId: req.pageId, strokeIds: req.strokeIds)
            WriteAgentHandoff.shared.open(sessionId: sid)
            settlePanel(open: true)
        } catch {
            return
        }
    }

    func importPDF(from url: URL) async {
        guard loadsFromAPI else { return }
        guard let pageId = selectedPageID else {
            queuedPDF = url
            return
        }
        guard let data = try? Data(contentsOf: url), !data.isEmpty else { return }
        let name = url.lastPathComponent.isEmpty ? "import.pdf" : url.lastPathComponent
        do {
            let assetId = try await WriteAPI.uploadPDF(pageId: pageId, data: data, filename: name)
            try await WriteAPI.printPDF(pageId: pageId, assetId: assetId)
            await WriteLiveEvents.session(for: pageId)?.catchUp(forceReload: true)
        } catch {
            return
        }
    }

    private func createPageOnServer() async {
        guard let sectionId = section?.id else { return }
        let count = section?.pages.count ?? 0
        do {
            let id = try await WriteAPI.createPage(sectionId: sectionId, title: "Page \(count + 1)")
            await loadNotebooks()
            if page(id) != nil {
                alignSelection(toPage: id)
                selectPage(id)
            }
        } catch {
            return
        }
    }

    private func page(_ id: String) -> WriteNavPage? {
        for notebook in notebooks {
            for section in notebook.sections {
                if let page = section.pages.first(where: { $0.id == id }) { return page }
            }
        }
        return nil
    }

    func noteAgentStarted(sessionId: String, pageId: String, strokeIds: [String]) {
        agentFadeBySession[sessionId] = (pageId, strokeIds)
    }

    func noteAgentFinished(sessionId: String) {
        guard let pending = agentFadeBySession.removeValue(forKey: sessionId), !pending.strokeIds.isEmpty else { return }
        inkFade = WriteInkFadeRequest(token: (inkFade?.token ?? 0) + 1, pageId: pending.pageId, strokeIds: pending.strokeIds)
    }

    private func alignSelection(toPage id: String) {
        for notebook in notebooks {
            for section in notebook.sections where section.pages.contains(where: { $0.id == id }) {
                selectedNotebookID = notebook.id
                selectedSectionID = section.id
                selectedPageID = id
                return
            }
        }
    }
}

/// Canvas panel on the left, agent panel on the right with concave left
/// corners concentric with the canvas's right corners. Full screen; the tab
/// pill floats over the canvas.
struct WriteView<Canvas: View, Panel: View>: View {
    @ObservedObject var model: WriteShellModel
    var gap: CGFloat
    private let canvas: (WriteSlotContext) -> Canvas
    private let panel: (WriteSlotContext) -> Panel

    init(
        model: WriteShellModel,
        gap: CGFloat = 6,
        @ViewBuilder canvas: @escaping (WriteSlotContext) -> Canvas,
        @ViewBuilder panel: @escaping (WriteSlotContext) -> Panel
    ) {
        self.model = model
        self.gap = gap
        self.canvas = canvas
        self.panel = panel
    }

    @Environment(\.colorScheme) private var inheritedScheme
    @State private var systemScheme: ColorScheme?

    var body: some View {
        GeometryReader { geo in
            let inset = geo.safeAreaInsets
            let full = CGSize(
                width: geo.size.width + inset.leading + inset.trailing,
                height: geo.size.height + inset.top + inset.bottom
            )
            WriteSplit(
                reveal: model.panelReveal,
                model: model,
                size: full,
                safeArea: inset,
                radius: YLDisplayCorner.radius,
                gap: gap,
                canvas: canvas,
                panel: panel
            )
            .id("\(model.isPanelOpen)-\(model.isHistoryOpen)-\(model.isNavigatorOpen)")
            .frame(width: full.width, height: full.height)
            .offset(x: -inset.leading, y: -inset.top)
            .background {
                Color.clear
                    .frame(width: 0, height: 0)
                    .modifier(YLProgressMonitor(progress: model.panelReveal) { model.panelHapticGate.handle($0) })
                    .modifier(YLProgressMonitor(progress: model.historyReveal) { model.historyHapticGate.handle($0) })
                    .modifier(YLProgressMonitor(progress: model.navigatorReveal) { model.navigatorHapticGate.handle($0) })
                WriteEdgeSwipeInstaller(
                    model: model,
                    panelWidth: WriteLayout.panelWidth(screenWidth: full.width),
                    navigatorWidth: WriteLayout.navigatorWidth(canvasWidth: full.width)
                )
                .allowsHitTesting(false)
            }
        }
        .background(YLPageFillBackground().ignoresSafeArea())
        // The tab's controller is pinned to the style that keeps status bar
        // text readable on the canvas; this puts the app's real appearance
        // back for everything drawn here.
        .environment(\.colorScheme, systemScheme ?? inheritedScheme)
            .background(
                WriteStatusBarHost(
                    darkText: WriteCanvasBackground.isLight(WriteCanvasBackground.color(for: model.page)),
                    systemScheme: $systemScheme
                )
                .frame(width: 0, height: 0)
            )
        .accessibilityAction(named: model.isPanelOpen ? "Close agent panel" : "Open agent panel") {
            model.settlePanel(open: !model.isPanelOpen)
        }
        .accessibilityAction(named: model.isHistoryOpen ? "Close Write chats" : "Open Write chats") {
            if !model.isPanelOpen { model.settlePanel(open: true) }
            model.settleHistory(open: !model.isHistoryOpen)
        }
        .accessibilityAction(named: model.isNavigatorOpen ? "Close notebooks" : "Open notebooks") {
            model.settleNavigator(open: !model.isNavigatorOpen)
        }
    }
}

/// The agentic-pen strokes from one Ask, faded once that turn finishes.
struct WriteInkFadeRequest: Equatable {
    var token: Int
    var pageId: String
    var strokeIds: [String]
}

/// Finger swipes drive the navigator, the agent panel, and its history through
/// `YLEdgeDrawer`, the same haptics as the Chat history drawer. The pan sits
/// on the window so it can take an edge swipe away from the canvas scroll view.
/// Pencil touches are ignored, so the pen still draws at the edge.
/// - Closed, swipe in from the right edge: the panel opens.
/// - Panel open, swipe in from the right edge: history slides over the panel.
/// - History open, swipe the other way: history closes.
/// - Panel open, swipe the other way: the panel closes.
/// - Nothing on the right open, swipe in from the left edge: the navigator opens.
/// - Navigator open, swipe left anywhere: the navigator closes before anything else.
private struct WriteEdgeSwipeInstaller: UIViewRepresentable {
    let model: WriteShellModel
    var panelWidth: CGFloat
    var navigatorWidth: CGFloat

    func makeCoordinator() -> Coordinator {
        Coordinator(model: model, panelWidth: panelWidth, navigatorWidth: navigatorWidth)
    }

    func makeUIView(context: Context) -> Anchor {
        let view = Anchor()
        view.isUserInteractionEnabled = false
        view.backgroundColor = .clear
        view.onWindow = { [weak coordinator = context.coordinator, weak view] in
            guard let coordinator, let view else { return }
            coordinator.install(on: view)
        }
        return view
    }

    func updateUIView(_ uiView: Anchor, context: Context) {
        context.coordinator.panelWidth = panelWidth
        context.coordinator.navigatorWidth = navigatorWidth
        context.coordinator.install(on: uiView)
    }

    static func dismantleUIView(_ uiView: Anchor, coordinator: Coordinator) {
        coordinator.remove()
    }

    final class Anchor: UIView {
        var onWindow: (() -> Void)?
        override func didMoveToWindow() {
            super.didMoveToWindow()
            onWindow?()
        }
    }

    @MainActor
    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        enum Target { case panel, history, navigator }

        static let edgeWidth: CGFloat = 24

        let model: WriteShellModel
        var panelWidth: CGFloat
        var navigatorWidth: CGFloat
        private var target: Target = .panel
        private var origin: CGFloat = 0
        private weak var anchor: UIView?
        private var pan: WriteEdgePan?

        /// Tracks the finger itself. A pan attached to this canvas's hosting
        /// view reaches `.began` and then stays there, so `translation` and
        /// the `.changed` / `.ended` callbacks never describe the swipe.
        final class WriteEdgePan: UIPanGestureRecognizer {
            var onChange: ((CGPoint, CGPoint) -> Void)?
            var onFinish: ((CGPoint, CGPoint) -> Void)?
            private var origin: CGPoint?
            private var last: CGPoint?
            private var lastTimestamp: TimeInterval = 0

            override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
                super.touchesBegan(touches, with: event)
                guard let touch = touches.first else { return }
                origin = touch.location(in: view)
                last = origin
                lastTimestamp = touch.timestamp
            }

            override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
                super.touchesMoved(touches, with: event)
                guard state == .began || state == .changed else { return }
                guard let touch = touches.first, let origin else { return }
                let point = touch.location(in: view)
                onChange?(CGPoint(x: point.x - origin.x, y: point.y - origin.y), velocity(to: point, at: touch.timestamp))
            }

            override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
                super.touchesEnded(touches, with: event)
                finish(touches)
            }

            override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
                super.touchesCancelled(touches, with: event)
                finish(touches)
            }

            private func finish(_ touches: Set<UITouch>) {
                guard let origin else { return }
                let point = touches.first?.location(in: view) ?? last ?? origin
                let timestamp = touches.first?.timestamp ?? lastTimestamp
                let translation = CGPoint(x: point.x - origin.x, y: point.y - origin.y)
                let velocity = velocity(to: point, at: timestamp)
                self.origin = nil
                onFinish?(translation, velocity)
            }

            private func velocity(to point: CGPoint, at timestamp: TimeInterval) -> CGPoint {
                let previous = last ?? point
                let dt = max(timestamp - lastTimestamp, 0.008)
                last = point
                lastTimestamp = timestamp
                return CGPoint(x: (point.x - previous.x) / dt, y: (point.y - previous.y) / dt)
            }
        }

        init(model: WriteShellModel, panelWidth: CGFloat, navigatorWidth: CGFloat) {
            self.model = model
            self.panelWidth = panelWidth
            self.navigatorWidth = navigatorWidth
        }

        func install(on anchor: UIView) {
            self.anchor = anchor
            guard let page = pageView(), page.window != nil else { return }
            if pan?.view !== page {
                if tracking { return }
                remove()
                let pan = WriteEdgePan()
                pan.onChange = { [weak self] translation, _ in
                    self?.handlePan(translation: translation)
                }
                pan.onFinish = { [weak self] translation, velocity in
                    self?.finishPan(translation: translation, velocity: velocity)
                }
                pan.allowedTouchTypes = [
                    NSNumber(value: UITouch.TouchType.direct.rawValue),
                    NSNumber(value: UITouch.TouchType.indirect.rawValue),
                    NSNumber(value: UITouch.TouchType.indirectPointer.rawValue),
                ]
                pan.maximumNumberOfTouches = 1
                // Cancelling the touch in the hosting view also drops the rest
                // of this swipe. The finger keeps moving; the canvas scroll
                // waits on `require(toFail:)` instead.
                pan.cancelsTouchesInView = false
                pan.delegate = self
                page.addGestureRecognizer(pan)
                self.pan = pan
            }
            guard let pan else { return }
            func claim(_ view: UIView) {
                if let scroll = view as? UIScrollView {
                    scroll.panGestureRecognizer.require(toFail: pan)
                }
                if let canvas = view as? PKCanvasView {
                    canvas.drawingGestureRecognizer.require(toFail: pan)
                }
                view.subviews.forEach(claim)
            }
            claim(page)
        }

        func remove() {
            if let pan { pan.view?.removeGestureRecognizer(pan) }
            pan = nil
        }

        /// The Write tab's view. The pan lives here so it sees the canvas, and
        /// so its edges are the landscape edges rather than the window's.
        private func pageView() -> UIView? {
            guard let anchor else { return nil }
            var responder: UIResponder? = anchor
            var fallback: UIView = anchor
            while let next = responder?.next {
                if let view = next as? UIView, !(view is UIWindow) { fallback = view }
                if let vc = next as? UIViewController, vc.parent is UITabBarController, let view = vc.view {
                    return view
                }
                responder = next
            }
            return fallback
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            if let pan {
                var cursor: UIView? = touch.view
                while let current = cursor {
                    if let scroll = current as? UIScrollView {
                        scroll.panGestureRecognizer.require(toFail: pan)
                    }
                    if let canvas = current as? PKCanvasView {
                        canvas.drawingGestureRecognizer.require(toFail: pan)
                    }
                    cursor = current.superview
                }
            }
            guard touch.type != .pencil, let page = pageView(), let window = page.window else { return false }
            let frame = page.convert(page.bounds, to: window)
            guard frame.intersects(window.bounds), frame.width > 100, frame.height > 100 else { return false }
            let windowPoint = touch.location(in: window)
            guard let hit = window.hitTest(windowPoint, with: nil) else { return false }
            guard hit === page || hit.isDescendant(of: page) else { return false }
            let p = touch.location(in: page)
            guard page.bounds.contains(p) else { return false }
            let rightOpen = model.isPanelOpen || model.isHistoryOpen || model.panelReveal > 0.02 || model.historyReveal > 0.02
            let onEdge = p.x <= Self.edgeWidth || p.x >= page.bounds.width - Self.edgeWidth
            let nav = model.isNavigatorOpen || model.navigatorReveal > 0.02
            let take = nav || onEdge || (rightOpen && p.x >= page.bounds.width - panelWidth)
            return take
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            false
        }

        func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
            guard let pan = recognizer as? UIPanGestureRecognizer, let page = pageView() else { return false }
            let v = pan.velocity(in: page)
            let t = pan.translation(in: page)
            guard YLEdgeDrawer.isHorizontalStart(dx: t.x, dy: t.y, minimum: 0)
                || YLEdgeDrawer.isHorizontalStart(dx: v.x, dy: v.y, minimum: 0)
            else { return false }
            let dx = abs(t.x) > 1 ? t.x : v.x
            let inward = YLEdgeDrawer.opens(.trailing, dx: dx)
            let startX = pan.location(in: page).x - t.x
            let width = page.bounds.width
            let fromTrailingEdge = startX >= width - Self.edgeWidth
            let fromLeadingEdge = startX <= Self.edgeWidth
            let onPanel = startX >= width - panelWidth
            let begin: Bool
            if inward {
                if model.isNavigatorOpen {
                    target = .navigator
                    begin = true
                } else if model.isHistoryOpen {
                    begin = false
                } else {
                    target = model.isPanelOpen || model.panelReveal > 0.5 ? .history : .panel
                    begin = fromTrailingEdge
                }
            } else if model.isHistoryOpen || model.isPanelOpen {
                target = model.isHistoryOpen ? .history : .panel
                begin = onPanel || fromLeadingEdge
            } else {
                target = .navigator
                begin = fromLeadingEdge && !model.isNavigatorOpen
            }
            return begin
        }

        private var edge: YLEdgeDrawer.Edge { target == .navigator ? .leading : .trailing }

        private var gate: YLHalfwayHapticGate {
            switch target {
            case .panel: model.panelHapticGate
            case .history: model.historyHapticGate
            case .navigator: model.navigatorHapticGate
            }
        }

        private var reveal: CGFloat {
            switch target {
            case .panel: model.panelReveal
            case .history: model.historyReveal
            case .navigator: model.navigatorReveal
            }
        }

        private var tracking = false
        private var latest: CGFloat = 0

        private func handlePan(translation: CGPoint) {
            guard pageView() != nil else { return }
            if !tracking {
                tracking = true
                origin = YLEdgeDrawer.clamp(reveal)
                YLEdgeDrawer.began(origin: origin, gate: gate)
            }
            let width = max(target == .navigator ? navigatorWidth : panelWidth, 1)
            // Publishing here rebuilds the split and drops the rest of the touch.
            latest = YLEdgeDrawer.reveal(edge, origin: origin, dx: translation.x, width: width, gate: gate)
        }

        private func finishPan(translation: CGPoint, velocity: CGPoint) {
            guard tracking else { return }
            let width = max(target == .navigator ? navigatorWidth : panelWidth, 1)
            let sampled = YLEdgeDrawer.reveal(edge, origin: origin, dx: translation.x, width: width, gate: gate)
            let value = max(sampled, latest)
            let open = YLEdgeDrawer.settlesOpen(edge, reveal: value, velocity: velocity.x)
            tracking = false
            latest = 0
            switch target {
            case .panel: model.settlePanel(open: open)
            case .history: model.settleHistory(open: open)
            case .navigator: model.settleNavigator(open: open)
            }
        }
    }
}

/// Pins the Write tab's controller to light or dark so the system picks
/// dark or light status bar text from the canvas, and reports the window's
/// real appearance back.
private struct WriteStatusBarHost: UIViewControllerRepresentable {
    var darkText: Bool
    @Binding var systemScheme: ColorScheme?

    func makeUIViewController(context: Context) -> Controller {
        let controller = Controller()
        controller.onSystemStyle = { style in
            let scheme: ColorScheme = style == .dark ? .dark : .light
            if systemScheme != scheme { systemScheme = scheme }
        }
        return controller
    }

    func updateUIViewController(_ controller: Controller, context: Context) {
        controller.desired = darkText ? .light : .dark
        controller.apply()
    }

    final class Controller: UIViewController {
        var desired: UIUserInterfaceStyle = .light
        var onSystemStyle: ((UIUserInterfaceStyle) -> Void)?
        private weak var pinned: UIViewController?
        private var observedWindow: UIWindow?

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            observeWindow()
            apply()
        }

        override func viewWillDisappear(_ animated: Bool) {
            super.viewWillDisappear(animated)
            pinned?.overrideUserInterfaceStyle = .unspecified
            pinned?.parent?.setNeedsStatusBarAppearanceUpdate()
        }

        func apply() {
            guard let window = view.window else { return }
            onSystemStyle?(window.traitCollection.userInterfaceStyle)
            guard let tab = tabContent() else { return }
            pinned = tab
            guard tab.overrideUserInterfaceStyle != desired else { return }
            tab.overrideUserInterfaceStyle = desired
            var vc: UIViewController? = tab
            while let current = vc {
                current.setNeedsStatusBarAppearanceUpdate()
                vc = current.parent
            }
        }

        private func observeWindow() {
            guard let window = view.window, window !== observedWindow else { return }
            observedWindow = window
            window.registerForTraitChanges([UITraitUserInterfaceStyle.self]) { [weak self] (w: UIWindow, _) in
                self?.onSystemStyle?(w.traitCollection.userInterfaceStyle)
            }
        }

        /// The tab's own controller: the ancestor whose parent is the tab bar
        /// controller, or the nearest hosting controller when there is none.
        private func tabContent() -> UIViewController? {
            var vc: UIViewController? = parent
            var last: UIViewController?
            while let current = vc {
                if current.parent is UITabBarController { return current }
                last = current
                vc = current.parent
            }
            return last == nil ? nil : parent
        }
    }
}

enum WriteLayout {
    /// Same rule as Chat's landscape history column, a little wider.
    static func panelWidth(screenWidth: CGFloat) -> CGFloat {
        min(420, max(340, screenWidth * 0.34))
    }

    static func navigatorWidth(canvasWidth: CGFloat) -> CGFloat {
        min(360, max(300, canvasWidth * 0.34))
    }

    static let spring = YLEdgeDrawer.spring

    static var statusBarHeight: CGFloat {
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        return scene?.statusBarManager?.statusBarFrame.height ?? 24
    }
}

/// The canvas fill. Pages default to pure white in light and dark; an agent
/// can set `background` (hex) on the page.
enum WriteCanvasBackground {
    static let defaultColor = Color(red: 1, green: 1, blue: 1)

    static func color(for page: WriteNavPage?) -> Color {
        page?.background.flatMap { Color(writeHex: $0) } ?? defaultColor
    }

    static func isLight(_ color: Color) -> Bool {
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        guard UIColor(color).getRed(&r, green: &g, blue: &b, alpha: &a) else { return true }
        func lin(_ c: CGFloat) -> CGFloat { c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4) }
        return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b) > 0.18
    }
}

private struct YLPageFillBackground: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.ylPalette) private var palette

    var body: some View {
        YLTheme.pageFill(colorScheme, palette: palette)
    }
}

/// The panel position is a plain `reveal` input. Reading it off the model
/// inside an observed child did not move the panel; the parent already
/// re-renders, and the new number forces this body to run.
private struct WriteSplit<Canvas: View, Panel: View>: View {
    var reveal: CGFloat
    @ObservedObject var model: WriteShellModel
    let size: CGSize
    let safeArea: EdgeInsets
    let radius: CGFloat
    let gap: CGFloat
    let canvas: (WriteSlotContext) -> Canvas
    let panel: (WriteSlotContext) -> Panel

    var body: some View {
        let W = size.width
        let H = size.height
        let R = radius
        let landscape = W > H || WriteShellDebug.sideBySide
        let panelWidth = WriteLayout.panelWidth(screenWidth: W)
        let travel = panelWidth + gap
        let canvasWidth = landscape ? W - reveal * travel : W
        let panelX = W - panelWidth - R + (1 - reveal) * travel
        let shape = WriteAgentPanelShape(radius: R, gap: gap)

        ZStack(alignment: .topLeading) {
            WriteCanvasPanel(
                model: model,
                context: context(
                    size: CGSize(width: canvasWidth, height: H),
                    safeArea: EdgeInsets(
                        top: safeArea.top,
                        leading: safeArea.leading,
                        bottom: safeArea.bottom,
                        trailing: landscape && reveal > 0.5 ? 0 : safeArea.trailing
                    ),
                    landscape: landscape,
                    isPanel: false,
                    shape: shape
                ),
                radius: R,
                canvas: canvas
            )
            .frame(width: canvasWidth, height: H)

            panel(context(
                size: CGSize(width: panelWidth, height: H),
                safeArea: EdgeInsets(top: safeArea.top, leading: 0, bottom: safeArea.bottom, trailing: safeArea.trailing),
                landscape: landscape,
                isPanel: true,
                shape: shape
            ))
            .frame(width: panelWidth, height: H)
            .padding(.leading, R)
            .frame(width: panelWidth + R, height: H)
            .background {
                YLPageFillBackground()
                    .frame(width: W, height: H)
                    .offset(x: -panelX)
                    .frame(width: panelWidth + R, height: H, alignment: .topLeading)
                    .clipShape(shape)
            }
            .contentShape(shape)
            .modifier(WriteHitTestProbe(shape: shape, safeTop: safeArea.top))
            .offset(x: panelX)
            .opacity(reveal > 0.001 ? 1 : 0)
            .allowsHitTesting(reveal > 0.5)
        }
        .frame(width: W, height: H, alignment: .topLeading)
    }

    /// The top safe area also counts the tab bar, so the pill row is measured
    /// from the status bar instead.
    private func context(
        size: CGSize,
        safeArea: EdgeInsets,
        landscape: Bool,
        isPanel: Bool,
        shape: WriteAgentPanelShape
    ) -> WriteSlotContext {
        let row = WriteLayout.statusBarHeight + 7
        return WriteSlotContext(
            notebook: model.notebook,
            section: model.section,
            page: model.page,
            cornerRadius: radius,
            size: size,
            safeArea: safeArea,
            chromeRowTop: row,
            headerRowTop: isPanel && landscape ? row : row + 52,
            canvasBackground: WriteCanvasBackground.color(for: model.page),
            isPanelOpen: model.isPanelOpen,
            isPanelOverlay: !landscape,
            panelShape: shape,
            flareWidth: radius,
            historyProgress: model.historyReveal,
            isHistoryOpen: model.isHistoryOpen,
            openHistory: { [model] in model.settleHistory(open: true) },
            closeHistory: { [model] in model.settleHistory(open: false) },
            togglePanel: { [model] in model.settlePanel(open: !model.isPanelOpen) },
            toggleNavigator: { [model] in
                model.settleNavigator(open: !model.isNavigatorOpen)
            },
            agentTurnEnded: { [model] id in model.noteAgentFinished(sessionId: id) }
        )
    }
}

/// Paper, the canvas slot, the navigator drawer, and the shell's own chrome,
/// clipped to four continuous display-radius corners.
private struct WriteCanvasPanel<Canvas: View>: View {
    @ObservedObject var model: WriteShellModel
    let context: WriteSlotContext
    let radius: CGFloat
    let canvas: (WriteSlotContext) -> Canvas

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        let navWidth = WriteLayout.navigatorWidth(canvasWidth: context.size.width)

        let live = context.withLivePage(from: model)
        ZStack(alignment: .topLeading) {
            shape.fill(WriteCanvasBackground.color(for: model.page))
            canvas(live)
                .frame(width: context.size.width, height: context.size.height)

            let reveal = YLEdgeDrawer.clamp(model.navigatorReveal)
            if reveal > 0 {
                Color.black.opacity(0.08 * reveal)
                    .contentShape(Rectangle())
                    .onTapGesture { model.settleNavigator(open: false) }
            }

            WriteNavigatorView(model: model, topInset: context.headerRowTop)
                .frame(width: navWidth)
                .padding(.vertical, 8)
                .padding(.leading, 8 + context.safeArea.leading)
                .offset(x: -(1 - model.navigatorReveal) * (navWidth + 24 + context.safeArea.leading))
                .accessibilityHidden(!model.isNavigatorOpen)
        }
        .frame(width: context.size.width, height: context.size.height)
        .clipShape(shape)
    }
}

/// Debug launch arguments for layout screenshots. `-YLWriteGap 0`,
/// `-YLWritePanel YES|NO`, `-YLWriteHistory YES`, `-YLWriteNavigator YES`, `-YLWriteOutlines YES`,
/// `-YLWriteHitTest YES` (counts taps that land on the panel, flare included).
enum WriteShellDebug {
    static var gap: CGFloat? { number("YLWriteGap") }
    static var panelOpen: Bool? { flag("YLWritePanel") }
    static var navigatorOpen: Bool? { flag("YLWriteNavigator") }
    static var historyOpen: Bool? { flag("YLWriteHistory") }
    static var hitTest: Bool { flag("YLWriteHitTest") == true }
    /// Strokes the canvas (blue) and panel (red) outlines over the glass.
    static var outlines: Bool { flag("YLWriteOutlines") == true }
    /// Lays out canvas and panel side by side in portrait too.
    static var sideBySide: Bool { flag("YLWriteSideBySide") == true }

    private static func number(_ key: String) -> CGFloat? {
        #if DEBUG
        guard let value = UserDefaults.standard.object(forKey: key) else { return nil }
        if let n = value as? NSNumber { return CGFloat(n.doubleValue) }
        if let s = value as? String, let d = Double(s) { return CGFloat(d) }
        #endif
        return nil
    }

    private static func flag(_ key: String) -> Bool? {
        #if DEBUG
        guard UserDefaults.standard.object(forKey: key) != nil else { return nil }
        return UserDefaults.standard.bool(forKey: key)
        #else
        return nil
        #endif
    }
}

private struct WriteHitTestProbe: ViewModifier {
    let shape: WriteAgentPanelShape
    let safeTop: CGFloat
    @State private var taps = 0
    @State private var last: CGPoint?

    func body(content: Content) -> some View {
        if WriteShellDebug.hitTest {
            content
                .simultaneousGesture(
                    SpatialTapGesture().onEnded { value in
                        taps += 1
                        last = value.location
                    }
                )
                .overlay(alignment: .center) {
                    Text("panel taps \(taps)" + (last.map { String(format: " @ %.0f,%.0f", $0.x, $0.y) } ?? "") + " · safe top \(Int(safeTop))")
                        .font(.caption.monospacedDigit())
                        .padding(8)
                        .background(.yellow.opacity(0.85), in: Capsule())
                        .allowsHitTesting(false)
                }
        } else {
            content
        }
    }
}
