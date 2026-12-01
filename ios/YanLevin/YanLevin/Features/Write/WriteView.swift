import Combine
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

    /// True while a finger is down on one of the three drawers. The shell
    /// turns its spring off for that time so the drawer stays under the finger.
    @Published var drawerDragging = false

    /// Strokes to fade when the agent turn that was started from them finishes.
    private var agentFadeBySession: [String: (pageId: String, strokeIds: [String])] = [:]
    @Published private(set) var inkFade: WriteInkFadeRequest?

    private var panelGeneration = 0
    private var historyGeneration = 0
    private var navigatorGeneration = 0

    enum Drawer { case panel, history, navigator }

    var panelReveal: CGFloat { panelDrag ?? (isPanelOpen ? 1 : 0) }
    var historyReveal: CGFloat { historyDrag ?? (isHistoryOpen ? 1 : 0) }
    var navigatorReveal: CGFloat { navigatorDrag ?? (isNavigatorOpen ? 1 : 0) }

    /// A new finger on this drawer outranks a spring that has not committed yet.
    func noteDragBegan(_ drawer: Drawer) {
        switch drawer {
        case .panel: panelGeneration += 1
        case .history: historyGeneration += 1
        case .navigator: navigatorGeneration += 1
        }
    }

    func settleNavigator(open: Bool) {
        navigatorGeneration += 1
        let generation = navigatorGeneration
        drawerDragging = false
        withAnimation(YLEdgeDrawer.spring) {
            navigatorDrag = open ? 1 : 0
        } completion: { [weak self] in
            guard let self, self.navigatorGeneration == generation else { return }
            self.commitSettled {
                self.navigatorDrag = nil
                self.isNavigatorOpen = open
            }
            self.navigatorHapticGate.reset()
        }
    }

    func settlePanel(open: Bool) {
        panelGeneration += 1
        let generation = panelGeneration
        var historyGen: Int?
        if !open {
            historyGeneration += 1
            historyGen = historyGeneration
        }
        drawerDragging = false
        withAnimation(YLEdgeDrawer.spring) {
            panelDrag = open ? 1 : 0
            if !open { historyDrag = 0 }
        } completion: { [weak self] in
            guard let self, self.panelGeneration == generation else { return }
            self.commitSettled {
                self.panelDrag = nil
                self.isPanelOpen = open
                if !open, self.historyGeneration == historyGen {
                    self.historyDrag = nil
                    self.isHistoryOpen = false
                }
            }
            self.panelHapticGate.reset()
            if !open { self.historyHapticGate.reset() }
        }
    }

    func settleHistory(open: Bool) {
        historyGeneration += 1
        let generation = historyGeneration
        let show = open && isPanelOpen
        drawerDragging = false
        withAnimation(YLEdgeDrawer.spring) {
            historyDrag = show ? 1 : 0
        } completion: { [weak self] in
            guard let self, self.historyGeneration == generation else { return }
            self.commitSettled {
                self.historyDrag = nil
                self.isHistoryOpen = show
            }
            self.historyHapticGate.reset()
        }
    }

    private func commitSettled(_ apply: () -> Void) {
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction, apply)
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
    /// Measured once the shell lays out. The reader itself does not rerun
    /// while a finger is down, so the drawers are positioned from these.
    @State private var shellWidth: CGFloat = 0
    @State private var shellHeight: CGFloat = 0
    @State private var shellLeading: CGFloat = 0
    @State private var shellTop: CGFloat = 0

    var body: some View {
        GeometryReader { geo in
            let inset = geo.safeAreaInsets
            let full = CGSize(
                width: geo.size.width + inset.leading + inset.trailing,
                height: geo.size.height + inset.top + inset.bottom
            )
            let W = full.width
            let H = full.height
            Color.clear
            .frame(width: W, height: H)
            .overlay(alignment: .topLeading) {
            // GeometryReader keeps the lets from its first pass. Reading the
            // model in this overlay is what actually tracks the finger.
            let reveal = model.panelReveal
            let historyReveal = model.historyReveal
            let R = YLDisplayCorner.radius
            let landscape = W > H || WriteShellDebug.sideBySide
            let panelWidth = WriteLayout.panelWidth(screenWidth: W)
            let travel = panelWidth + gap
            let canvasWidth = landscape ? W - reveal * travel : W
            let shape = WriteAgentPanelShape(radius: R, gap: gap)
            let paper = RoundedRectangle(cornerRadius: R, style: .continuous)
            let canvasContext = slotContext(
                size: CGSize(width: canvasWidth, height: H),
                safeArea: EdgeInsets(
                    top: inset.top,
                    leading: inset.leading,
                    bottom: inset.bottom,
                    trailing: landscape && reveal > 0.5 ? 0 : inset.trailing
                ),
                landscape: landscape,
                isPanel: false,
                shape: shape,
                historyReveal: historyReveal
            )

            ZStack(alignment: .topLeading) {
                ZStack(alignment: .topLeading) {
                    paper.fill(WriteCanvasBackground.color(for: model.page))
                    canvas(canvasContext.withLivePage(from: model))
                        .frame(width: landscape ? W - model.panelReveal * travel : W, height: H)
                }
                .background(WriteDrawerMark(name: "write-mark-canvas"))
                .frame(width: landscape ? W - model.panelReveal * travel : W, height: H)
                .clipShape(paper)
            }
            .onAppear {
                shellWidth = W
                shellHeight = H
                shellLeading = inset.leading
                shellTop = inset.top
            }
            }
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
                    navigatorWidth: WriteLayout.navigatorWidth(canvasWidth: W)
                )
                .allowsHitTesting(false)
            }
        }
        .overlay {
            fingerPanel().ignoresSafeArea()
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


    private func fingerPanel() -> some View {
        let W = shellWidth > 1 ? shellWidth : 1376
        let H = shellHeight > 1 ? shellHeight : 1032
        let R = YLDisplayCorner.radius
        let panelWidth = WriteLayout.panelWidth(screenWidth: W)
        let shape = WriteAgentPanelShape(radius: R, gap: gap)
        return FingerPanelBox(
            model: model,
            width: W,
            height: H,
            gap: gap,
            top: shellTop
        ) { history in
            panel(slotContext(
                size: CGSize(width: panelWidth, height: H),
                safeArea: EdgeInsets(top: shellTop, leading: 0, bottom: 0, trailing: 0),
                landscape: W > H,
                isPanel: true,
                shape: shape,
                historyReveal: history
            ))
        }
    }

    private func slotContext(
        size: CGSize,
        safeArea: EdgeInsets,
        landscape: Bool,
        isPanel: Bool,
        shape: WriteAgentPanelShape,
        historyReveal: CGFloat
    ) -> WriteSlotContext {
        let row = WriteLayout.statusBarHeight + 7
        let radius = YLDisplayCorner.radius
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
            historyProgress: historyReveal,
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

/// The agentic-pen strokes from one Ask, faded once that turn finishes.
struct WriteInkFadeRequest: Equatable {
    var token: Int
    var pageId: String
    var strokeIds: [String]
}

/// Finger swipes drive the navigator, the agent panel, and its history through
/// `YLEdgeDrawer`, the same math and haptics as the Chat history drawer.
/// The drawer stays on the finger. The spring runs after the finger lifts.
/// The pan sits on the page so it can take an edge swipe away from the canvas
/// scroll view. Pencil touches are ignored, so the pen still draws at the edge.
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
        private var catcher: EdgeCatcher?

        /// The finger's view. It stays put while the split lays out, so the
        /// touch is not cancelled when a drawer moves. Hits outside a drawer
        /// gesture fall through to the canvas, the panel, and the navigator.
        final class EdgeCatcher: UIView {
            weak var coordinator: Coordinator?
            private var probing = false

            override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
                // SwiftUI's hosting view calls this again while we look through
                // it. Without the flag that walk never ends.
                if probing || !isUserInteractionEnabled { return nil }
                guard let coordinator else { return nil }
                let claim = MainActor.assumeIsolated { coordinator.claims(point) }
                guard claim else { return nil }
                if event?.allTouches?.contains(where: { $0.type == .pencil }) == true { return nil }
                probing = true
                isUserInteractionEnabled = false
                let below = superview?.hitTest(convert(point, to: superview), with: event)
                isUserInteractionEnabled = true
                probing = false
                let onEdge = point.x <= Coordinator.edgeWidth || point.x >= bounds.width - Coordinator.edgeWidth
                // The screen edge is the drawer's. Buttons inside an open drawer still get their taps.
                if !onEdge, Self.passesThrough(below) { return nil }
                return self
            }

            /// Buttons and rows keep their taps. A swipe that starts on one
            /// still has the screen edge, which this view does take.
            private static func passesThrough(_ view: UIView?) -> Bool {
                var current = view
                var depth = 0
                while let view = current, depth < 8 {
                    if view is UIControl { return true }
                    if view.accessibilityTraits.contains(.button) { return true }
                    current = view.superview
                    depth += 1
                }
                return false
            }
        }

        /// Tracks the finger itself. A pan attached to this canvas's hosting
        /// view reaches `.began` and then stays there, so `translation` and
        /// the `.changed` / `.ended` callbacks never describe the swipe.
        final class WriteEdgePan: UIPanGestureRecognizer {
            var onChange: ((CGPoint, CGPoint) -> Void)?
            var onFinish: ((CGPoint, CGPoint) -> Void)?
            private var origin: CGPoint?
            var startPoint: CGPoint? { origin }
            private var samples: [(CGPoint, TimeInterval)] = []

            override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
                super.touchesBegan(touches, with: event)
                guard let touch = touches.first else { return }
                let point = touch.location(in: view)
                origin = point
                samples = [(point, touch.timestamp)]
                onBegan?(point)
            }

            var onBegan: ((CGPoint) -> Void)?
            var onCancel: (() -> Void)?

            override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
                // Leaving this to the system pan fails the gesture as soon as
                // the drawer lays out. The finger is still down; follow it.
                guard let touch = touches.first, let origin else { return }
                if state == .possible { state = .began }
                if state == .began || state == .changed { state = .changed }
                let point = touch.location(in: view)
                onChange?(CGPoint(x: point.x - origin.x, y: point.y - origin.y), velocity(to: point, at: touch.timestamp))
            }

            override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
                finish(touches)
                if state != .possible { super.touchesEnded(touches, with: event) }
            }

            override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
                onCancel?()
                finish(touches)
                if state != .possible { super.touchesCancelled(touches, with: event) }
            }

            private func finish(_ touches: Set<UITouch>) {
                guard let origin else { return }
                let point = touches.first?.location(in: view) ?? samples.last?.0 ?? origin
                let timestamp = touches.first?.timestamp ?? samples.last?.1 ?? 0
                let translation = CGPoint(x: point.x - origin.x, y: point.y - origin.y)
                let velocity = velocity(to: point, at: timestamp)
                self.origin = nil
                samples = []
                onFinish?(translation, velocity)
            }

            /// Displacement over the last tenth of a second. That is the window
            /// UIKit uses for `velocity(in:)`, which is what the Chat drawer flicks on.
            /// A single frame makes a slow finger look like a flick.
            private func velocity(to point: CGPoint, at timestamp: TimeInterval) -> CGPoint {
                samples.append((point, timestamp))
                let cutoff = timestamp - 0.1
                while samples.count > 2, samples[0].1 < cutoff {
                    samples.removeFirst()
                }
                guard let first = samples.first else { return .zero }
                let dt = timestamp - first.1
                guard dt >= 0.008 else { return .zero }
                return CGPoint(x: (point.x - first.0.x) / dt, y: (point.y - first.0.y) / dt)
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
            ensureCatcher(on: page)
        }

        /// Puts the catcher on the window. A touch that starts on the page is
        /// cancelled when the split lays out under the finger. The window is not.
        private func ensureCatcher(on page: UIView) {
            guard let window = page.window else { return }
            if catcher?.superview !== window {
                if tracking || fingerDown { return }
                catcher?.removeFromSuperview()
                if let pan { pan.view?.removeGestureRecognizer(pan) }
                let catcher = EdgeCatcher()
                catcher.coordinator = self
                catcher.backgroundColor = .clear
                catcher.isAccessibilityElement = false
                catcher.autoresizingMask = [.flexibleWidth, .flexibleHeight]
                window.addSubview(catcher)
                let pan = WriteEdgePan()
                pan.onBegan = { [weak self] _ in
                    self?.fingerDown = true
                }
                pan.onCancel = { [weak self] in
                    self?.fingerDown = false
                    self?.tracking = false
                }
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
                pan.cancelsTouchesInView = false
                pan.delegate = self
                catcher.addGestureRecognizer(pan)
                self.catcher = catcher
                self.pan = pan
            }
            if !tracking, !fingerDown {
                catcher?.frame = page.convert(page.bounds, to: window)
                if let catcher { window.bringSubviewToFront(catcher) }
            }
        }

        func remove() {
            if tracking || fingerDown { return }
            if let pan { pan.view?.removeGestureRecognizer(pan) }
            pan = nil
            catcher?.removeFromSuperview()
            catcher = nil
        }

        /// Where a drawer swipe is allowed to begin. The same places
        /// `gestureRecognizerShouldBegin` will accept once the direction is known.
        func claims(_ point: CGPoint) -> Bool {
            guard let page = pageView() else { return false }
            let width = page.bounds.width
            guard width > 1 else { return false }
            let onEdge = point.x <= Self.edgeWidth || point.x >= width - Self.edgeWidth
            let nav = model.isNavigatorOpen || model.navigatorReveal > 0.02
            let rightOpen = model.isPanelOpen || model.isHistoryOpen || model.panelReveal > 0.02 || model.historyReveal > 0.02
            return nav || onEdge || (rightOpen && point.x >= width - panelWidth)
        }

        /// The Write tab's view. Edges are this view's edges, which in
        /// landscape are the screen edges rather than the window's.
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
            guard touch.type != .pencil, let page = pageView() else { return false }
            // The catcher lives on the window, so it is not inside the page.
            // The finger's page location is still what the drawer rules use.
            let p = touch.location(in: page)
            guard page.bounds.contains(p) else { return false }
            return claims(p)
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            false
        }

        func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
            // The catcher already limited this to a drawer edge. Direction and
            // which drawer is decided in `handlePan`, from the finger itself.
            // The system's translation is still zero here, so it cannot decide.
            recognizer.view != nil
        }

        /// The Chat drawer's routing: which drawer, and whether this finger may take it.
        private func accepts(dx: CGFloat, dy: CGFloat, startX: CGFloat) -> Bool {
            guard let page = pageView() else { return false }
            guard YLEdgeDrawer.isHorizontalStart(dx: dx, dy: dy) else { return false }
            let inward = YLEdgeDrawer.opens(.trailing, dx: dx)
            let width = page.bounds.width
            let fromTrailingEdge = startX >= width - Self.edgeWidth
            let fromLeadingEdge = startX <= Self.edgeWidth
            let onPanel = startX >= width - panelWidth
            if inward {
                if model.isNavigatorOpen {
                    target = .navigator
                    return true
                }
                if model.isHistoryOpen { return false }
                target = model.isPanelOpen || model.panelReveal > 0.5 ? .history : .panel
                return fromTrailingEdge
            }
            if model.isHistoryOpen || model.isPanelOpen {
                target = model.isHistoryOpen ? .history : .panel
                return onPanel || fromLeadingEdge
            }
            target = .navigator
            return fromLeadingEdge && !model.isNavigatorOpen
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
        private var fingerDown = false
        private var latest: CGFloat = 0
        private var followQueued = false
        private var drawer: WriteShellModel.Drawer {
            switch target {
            case .panel: .panel
            case .history: .history
            case .navigator: .navigator
            }
        }

        private func handlePan(translation: CGPoint) {
            guard let page = pageView(), let pan, let start = pan.startPoint else { return }
            if !tracking {
                let startX = pan.view?.convert(start, to: page).x ?? start.x
                let ok = accepts(dx: translation.x, dy: translation.y, startX: startX)
                guard ok else { return }
                tracking = true
                origin = YLEdgeDrawer.clamp(reveal)
                YLEdgeDrawer.began(origin: origin, gate: gate)
                model.noteDragBegan(drawer)
                // The spring has to be off before the first reveal, or it
                // eases the drawer instead of leaving it on the finger.
                model.drawerDragging = true
            }
            let width = max(target == .navigator ? navigatorWidth : panelWidth, 1)
            latest = YLEdgeDrawer.reveal(edge, origin: origin, dx: translation.x, width: width, gate: gate)
            // Off the touch callback. Publishing in the callback drops the finger.
            scheduleFollow()
        }

        private func scheduleFollow() {
            guard !followQueued else { return }
            followQueued = true
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.followQueued = false
                guard self.tracking else { return }
                self.publish(self.latest)
            }
        }

        private func publish(_ value: CGFloat) {
            var transaction = Transaction()
            transaction.disablesAnimations = true
            withTransaction(transaction) {
                model.drawerDragging = true
                switch target {
                case .panel: model.panelDrag = value
                case .history: model.historyDrag = value
                case .navigator: model.navigatorDrag = value
                }
            }
        }

        private func finishPan(translation: CGPoint, velocity: CGPoint) {
            fingerDown = false
            guard tracking else { return }
            tracking = false
            let width = max(target == .navigator ? navigatorWidth : panelWidth, 1)
            let value = YLEdgeDrawer.reveal(edge, origin: origin, dx: translation.x, width: width, gate: gate)
            let open = YLEdgeDrawer.settlesOpen(edge, reveal: value, velocity: velocity.x)
            let finished = drawer
            // Hand the finger position to SwiftUI, then spring with Chat's curve.
            publish(value)
            DispatchQueue.main.async { [weak self] in
                guard let self, !self.tracking else { return }
                switch finished {
                case .panel: self.model.settlePanel(open: open)
                case .history: self.model.settleHistory(open: open)
                case .navigator: self.model.settleNavigator(open: open)
                }
            }
        }
    }
}

/// Marks a drawer so the finger pass can find it after SwiftUI has laid it out.
struct WriteDrawerMark: UIViewRepresentable {
    var name: String

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.isUserInteractionEnabled = false
        view.backgroundColor = .clear
        view.accessibilityIdentifier = name
        return view
    }

    func updateUIView(_ uiView: UIView, context: Context) {
        uiView.accessibilityIdentifier = name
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


/// The shell's geometry reader does not rerun during a drag, so the panel
/// lives in its own hosting view. That view observes the shell and moves
/// with the finger.
private struct FingerPanelBox<Content: View>: UIViewControllerRepresentable {
    var model: WriteShellModel
    var width: CGFloat
    var height: CGFloat
    var gap: CGFloat
    var top: CGFloat
    var content: (CGFloat) -> Content

    final class Host: UIHostingController<FingerPanelLayout<Content>> {
        var onLayout: (() -> Void)?
        override func viewDidLayoutSubviews() {
            super.viewDidLayoutSubviews()
            onLayout?()
        }
    }

    final class Ref {
        var controller: Host?
        var layout: FingerPanelLayout<Content>?
        var token: AnyCancellable?
        var queued = false
        /// The closed origin of each panel piece. SwiftUI leaves these where
        /// the first layout put them, so the finger moves the views themselves.
        var resting: [ObjectIdentifier: CGFloat] = [:]
        var leading: [ObjectIdentifier: CGFloat] = [:]

        func push() {
            guard !queued else { return }
            queued = true
            // The shell notifies before the new reveal is stored. Read it on
            // the next turn, once the value is actually there.
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.queued = false
                guard let controller = self.controller, let layout = self.layout else { return }
                self.place(host: controller.view, layout: layout)
            }
        }

        /// SwiftUI draws each drawer once, parked offscreen, and then ignores
        /// later reveals. These are the views it parked. Sliding them is what
        /// puts the drawer on the finger.
        func place(host: UIView, layout: FingerPanelLayout<Content>) {
            let (reveal, history, navigator) = MainActor.assumeIsolated {
                (layout.model.panelReveal, layout.model.historyReveal, layout.model.navigatorReveal)
            }
            let width = host.bounds.width
            let panelWidth = WriteLayout.panelWidth(screenWidth: max(width, 1))
            let travel = panelWidth + layout.gap
            func show(_ view: UIView) {
                view.clipsToBounds = false
                var parent = view.superview
                while let ancestor = parent, ancestor !== host {
                    if ancestor.alpha < 1 { ancestor.alpha = 1 }
                    ancestor.clipsToBounds = false
                    parent = ancestor.superview
                }
            }
            func walk(_ view: UIView) {
                for sub in view.subviews {
                    let id = ObjectIdentifier(sub)
                    if sub.bounds.width > 280, resting[id] == nil, sub.frame.origin.x > width - 120 {
                        resting[id] = sub.frame.origin.x
                    }
                    if resting[id] != nil {
                        sub.transform = CGAffineTransform(translationX: -reveal * travel, y: 0)
                        sub.alpha = reveal > 0.001 ? 1 : 0
                        if reveal > 0.001 { show(sub) }
                        continue
                    }
                    walk(sub)
                }
            }
            walk(host)
            let navTravel = WriteLayout.navigatorWidth(canvasWidth: max(width - reveal * travel, 1)) + 24
            func walkLeading(_ view: UIView) {
                for sub in view.subviews {
                    let id = ObjectIdentifier(sub)
                    if resting[id] != nil { continue }
                    if leading[id] == nil, sub.frame.origin.x < -8, sub.bounds.width > 160 {
                        leading[id] = sub.frame.origin.x
                    }
                    if let rest = leading[id] {
                        sub.transform = CGAffineTransform(translationX: navigator * max(-rest, navTravel), y: 0)
                        sub.alpha = navigator > 0.001 ? 1 : 0
                        if navigator > 0.001 { show(sub) }
                        continue
                    }
                    walkLeading(sub)
                }
            }
            walkLeading(host)
            func find(_ name: String, in view: UIView) -> UIView? {
                if view.accessibilityIdentifier == name { return view }
                for sub in view.subviews {
                    if let found = find(name, in: sub) { return found }
                }
                return nil
            }
            // History sits inside the panel, a panel-width to the right of the chat.
            if let mark = find("write-mark-history", in: host), let piece = mark.superview {
                let id = ObjectIdentifier(piece)
                if resting[id] == nil { resting[id] = piece.frame.origin.x }
                if let rest = resting[id] {
                    piece.transform = CGAffineTransform(translationX: -history * rest, y: 0)
                    piece.alpha = history > 0.001 ? 1 : 0
                    if history > 0.001 { show(piece) }
                }
            }
        }
    }

    func makeCoordinator() -> Ref { Ref() }

    func makeUIViewController(context: Context) -> Host {
        let controller = Host(rootView: layout)
        controller.view.backgroundColor = .clear
        controller.safeAreaRegions = []
        context.coordinator.controller = controller
        context.coordinator.layout = layout
        let ref = context.coordinator
        controller.onLayout = { [weak controller, weak ref] in
            guard let controller, let ref, let layout = ref.layout else { return }
            ref.place(host: controller.view, layout: layout)
        }
        ref.token = model.objectWillChange.sink { _ in
            ref.push()
        }
        return controller
    }

    func updateUIViewController(_ controller: Host, context: Context) {
        context.coordinator.controller = controller
        context.coordinator.layout = layout
        if !model.drawerDragging {
            controller.rootView = layout
        }
    }

    private var layout: FingerPanelLayout<Content> {
        FingerPanelLayout(model: model, width: width, height: height, gap: gap, top: top, content: content)
    }
}

private struct FingerPanelLayout<Content: View>: View {
    @ObservedObject var model: WriteShellModel
    var width: CGFloat
    var height: CGFloat
    var gap: CGFloat
    var top: CGFloat
    var content: (CGFloat) -> Content

    var body: some View {
        let reveal = model.panelReveal
        let history = model.historyReveal
        let navigator = model.navigatorReveal
        let R = YLDisplayCorner.radius
        let panelWidth = WriteLayout.panelWidth(screenWidth: max(width, 1))
        let travel = panelWidth + gap
        let panelX = width - panelWidth - R + (1 - reveal) * travel
        let shape = WriteAgentPanelShape(radius: R, gap: gap)
        let navWidth = WriteLayout.navigatorWidth(canvasWidth: max(width - reveal * travel, 1))
        let navTravel = navWidth + 24
        ZStack(alignment: .topLeading) {
            content(history)
                .background(WriteDrawerMark(name: "write-mark-panel"))
                .frame(width: panelWidth, height: height)
                .padding(.leading, R)
                .frame(width: panelWidth + R, height: height, alignment: .topLeading)
                .background {
                    YLPageFillBackground()
                        .frame(width: width, height: height)
                        .offset(x: -panelX)
                        .frame(width: panelWidth + R, height: height, alignment: .topLeading)
                        .clipShape(shape)
                }
                .contentShape(shape)
                .offset(x: panelX, y: -top)
                .opacity(reveal > 0.001 ? 1 : 0)
                .allowsHitTesting(reveal > 0.5)

            Color.black.opacity(0.08 * min(navigator, 1))
                .frame(width: max(width - reveal * travel, 0), height: height)
                .onTapGesture { model.settleNavigator(open: false) }
                .allowsHitTesting(navigator > 0.5)
            WriteNavigatorView(model: model, topInset: top + WriteLayout.statusBarHeight + 59)
                .frame(width: navWidth)
                .padding(.vertical, 8)
                .padding(.leading, 8)
                .offset(x: -(1 - navigator) * navTravel, y: -top)
                .opacity(navigator > 0.001 ? 1 : 0)
        }
        .animation(model.drawerDragging ? nil : YLEdgeDrawer.spring, value: reveal)
        .animation(model.drawerDragging ? nil : YLEdgeDrawer.spring, value: history)
        .animation(model.drawerDragging ? nil : YLEdgeDrawer.spring, value: navigator)
        .frame(width: width, height: height, alignment: .topLeading)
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
