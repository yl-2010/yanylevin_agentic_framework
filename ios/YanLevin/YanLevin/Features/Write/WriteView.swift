import Combine
import PencilKit
import SwiftUI

/// The Write tab: `WriteView` with the canvas and agent panel slots filled.
/// The canvas engine fills `WriteCanvasSlot`, the agent chat fills
/// `WritePanelSlot`. This file only arranges them.
struct WriteTabView: View {
    @StateObject private var model = WriteShellDebug.placeholders
        ? WriteShellModel(notebooks: WriteNavNotebook.placeholders, loadsFromAPI: false, memory: .standard)
        : WriteShellModel(notebooks: [], loadsFromAPI: true)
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
            await model.askAgent(req)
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
        .task(id: "\(auth.hasFullAccess ? (auth.session?.token ?? "full") : "guest")-\(scenePhase == .background)") {
            guard scenePhase != .background else { return }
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
}

/// Shell state shared by the navigator and both slots. The navigator lists
/// notebooks from `GET /api/home/write/notebooks` when `loadsFromAPI` is set.
@MainActor
final class WriteShellModel: ObservableObject {
    @Published var notebooks: [WriteNavNotebook]
    @Published var selectedNotebookID: String?
    @Published var selectedSectionID: String?
    @Published var selectedPageID: String?
    /// 0 closed, 1 open. A finger sets these directly; `settle` springs them.
    @Published private(set) var panelReveal: CGFloat
    @Published private(set) var historyReveal: CGFloat
    @Published private(set) var navigatorReveal: CGFloat

    var isPanelOpen: Bool { panelReveal >= 0.5 }
    var isHistoryOpen: Bool { historyReveal >= 0.5 }
    var isNavigatorOpen: Bool { navigatorReveal >= 0.5 }

    let loadsFromAPI: Bool
    let navMemory: WriteNavMemory
    var navSaveSink: AnyCancellable?
    /// Saved selection is written only after it has been applied, so the
    /// empty tree at launch cannot overwrite it.
    var navMemoryApplied = false
    private let sse = MacSSEClient()
    private let pageActions = WritePageActions()
    private var queuedPDF: URL?
    private var treeVersion: String?

    let panelHapticGate = YLHalfwayHapticGate()
    let historyHapticGate = YLHalfwayHapticGate()
    let navigatorHapticGate = YLHalfwayHapticGate()

    enum Drawer: Hashable { case panel, history, navigator }

    /// What is on screen mid-spring. A finger that catches a moving drawer
    /// starts from here rather than from where the spring is headed.
    private var shown: [Drawer: CGFloat] = [:]
    private var settleGeneration: [Drawer: Int] = [:]

    func reveal(_ drawer: Drawer) -> CGFloat {
        switch drawer {
        case .panel: panelReveal
        case .history: historyReveal
        case .navigator: navigatorReveal
        }
    }

    func presented(_ drawer: Drawer) -> CGFloat { shown[drawer] ?? reveal(drawer) }

    func hapticGate(_ drawer: Drawer) -> YLHalfwayHapticGate {
        switch drawer {
        case .panel: panelHapticGate
        case .history: historyHapticGate
        case .navigator: navigatorHapticGate
        }
    }

    /// Points the drawer slides between closed and open, so a finger moving
    /// that far moves the reveal by 1.
    func travel(_ drawer: Drawer, screen: CGSize, safeLeading: CGFloat, gap: CGFloat) -> CGFloat {
        switch drawer {
        case .panel: WriteLayout.panelTravel(screenWidth: screen.width, gap: gap)
        case .history: WriteLayout.historyTravel(screenWidth: screen.width)
        case .navigator: WriteLayout.navigatorTravel(canvasWidth: screen.width, safeLeading: safeLeading)
        }
    }

    /// Animated progress from the shell, once per frame.
    func noteShown(_ drawer: Drawer, _ value: CGFloat) {
        shown[drawer] = value
        hapticGate(drawer).handle(value)
    }

    /// Puts the drawer under the finger with no animation.
    func follow(_ drawer: Drawer, to value: CGFloat) {
        settleGeneration[drawer, default: 0] += 1
        shown[drawer] = value
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction) { set(drawer, value) }
    }

    /// Springs the drawer open or closed with Chat's spring, starting at
    /// `revealVelocity` (reveal per second toward open) when a finger let go.
    /// Closing the panel closes history with it. History only opens over an
    /// open panel.
    func settle(_ drawer: Drawer, open: Bool, revealVelocity: CGFloat = 0) {
        let target: CGFloat = open && (drawer != .history || isPanelOpen) ? 1 : 0
        settleGeneration[drawer, default: 0] += 1
        let generation = settleGeneration[drawer]
        let animation = YLEdgeDrawer.settleAnimation(from: presented(drawer), to: target, revealVelocity: revealVelocity)
        withAnimation(animation) {
            set(drawer, target)
            if drawer == .panel, target == 0 { historyReveal = 0 }
        } completion: { [weak self] in
            guard let self, self.settleGeneration[drawer] == generation else { return }
            self.hapticGate(drawer).reset()
        }
    }

    func settlePanel(open: Bool) { settle(.panel, open: open) }
    func settleHistory(open: Bool) { settle(.history, open: open) }
    func settleNavigator(open: Bool) { settle(.navigator, open: open) }

    private func set(_ drawer: Drawer, _ value: CGFloat) {
        switch drawer {
        case .panel: panelReveal = value
        case .history: historyReveal = value
        case .navigator: navigatorReveal = value
        }
    }

    init(
        notebooks: [WriteNavNotebook] = WriteNavNotebook.placeholders,
        loadsFromAPI: Bool = false,
        memory: WriteNavMemory? = nil
    ) {
        self.notebooks = notebooks
        self.loadsFromAPI = loadsFromAPI
        navMemory = memory ?? (loadsFromAPI ? .standard : WriteNavMemory(defaults: nil))
        let panelOpen = WriteShellDebug.panelOpen ?? false
        panelReveal = panelOpen ? 1 : 0
        navigatorReveal = WriteShellDebug.navigatorOpen == true ? 1 : 0
        historyReveal = panelOpen && WriteShellDebug.historyOpen == true ? 1 : 0
        let notebook = notebooks.first
        let section = notebook?.sections.first
        selectedNotebookID = notebook?.id
        selectedSectionID = section?.id
        selectedPageID = section?.pages.first?.id
        if !loadsFromAPI { restoreNavSelection() }
        startSavingNavSelection()
    }

    var notebook: WriteNavNotebook? {
        notebooks.first { $0.id == selectedNotebookID } ?? notebooks.first { !$0.hidden }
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
        alignSelection(toPage: id)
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
            settleNavigator(open: false)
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
        settleNavigator(open: false)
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
    func addPage(inSection sectionID: String? = nil) {
        let target = sectionID ?? section?.id
        if loadsFromAPI {
            Task { await createPageOnServer(sectionID: target) }
            return
        }
        guard let nb = notebooks.firstIndex(where: { $0.id == notebook?.id }),
              let sec = notebooks[nb].sections.firstIndex(where: { $0.id == target })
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
        do {
            let (version, next) = try await WriteAPI.notebooksWithVersion()
            treeVersion = version
            show(next)
            if let url = queuedPDF, selectedPageID != nil {
                queuedPDF = nil
                await importPDF(from: url)
            }
        } catch {
            // A failed refresh leaves the open page alone.
        }
    }

    /// Keeps the open page when `next` still has it, unless its notebook was
    /// just hidden. A page opened by a link in an already hidden notebook stays.
    func show(_ next: [WriteNavNotebook]) {
        let shown = Set(notebooks.filter { !$0.hidden }.map(\.id))
        notebooks = next
        navMemoryApplied = true
        if let open = selectedPageID, let hit = notebookAndSection(containing: open),
           !(shown.contains(hit.notebook) && next.contains { $0.id == hit.notebook && $0.hidden }) {
            alignSelection(toPage: open)
        } else {
            restoreNavSelection()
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
    /// host often resets that stream, so the open page also polls `ops?since`,
    /// fast while the stream is down and slowly while it is healthy.
    /// No token means no event stream, so that case only polls.
    func liveLoop() async {
        guard loadsFromAPI else { return }
        if let token = WriteBearer.token() {
            sse.start(path: "api/home/events", bearer: token) { [weak self] event in
                switch event {
                case .write(let data):
                    if WriteLiveEvents.ingest(data) { return }
                    if data.contains("\"type\":\"tree\"") { Task { await self?.refreshTreeIfChanged() } }
                case .ready, .resync:
                    Task { await self?.catchUpOpenPage() }
                case .change, .chat, .chats:
                    break
                }
            }
        }
        defer { sse.stop() }
        while !Task.isCancelled {
            await catchUpOpenPage()
            let live = MacSSEClient.isLive(path: "api/home/events")
            do { try await Task.sleep(for: .seconds(live ? 8 : 1.5)) } catch { return }
        }
    }

    private func catchUpOpenPage() async {
        await refreshTreeIfChanged()
        if let id = selectedPageID, let session = WriteLiveEvents.session(for: id) {
            await session.catchUp()
        }
    }

    /// Colors, names, and sections are data on the server (the agent edits
    /// them), so a changed `tree-version` reloads the tree.
    private func refreshTreeIfChanged() async {
        guard let version = try? await WriteAPI.treeVersion(), version != treeVersion else { return }
        await loadNotebooks()
    }

    /// True once the batch image has been sent and that chat is running.
    /// The canvas then fades the sent ink. A demo page never starts a real chat.
    func askAgent(_ req: WriteAskAgentRequest) async -> Bool {
        if WriteCanvasDemo.isEnabled {
            settlePanel(open: true)
            return true
        }
        do {
            let continueSession = WriteAskTarget.continueSession(
                panelOpen: isPanelOpen,
                sessionId: WriteAgentHandoff.shared.visibleSessionId
            )
            guard let sid = try await WriteAPI.startAgent(
                pageId: req.pageId,
                batchId: req.batch,
                viewport: WriteAskViewport.latest,
                sessionId: continueSession
            ) else { return false }
            WriteAgentHandoff.shared.open(sessionId: sid)
            settlePanel(open: true)
            return true
        } catch {
            return false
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

    private func createPageOnServer(sectionID: String?) async {
        guard let sectionId = sectionID ?? section?.id else { return }
        let count = notebook?.sections.first { $0.id == sectionId }?.pages.count ?? 0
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
    @State private var statusBarHeight: CGFloat = 24

    var body: some View {
        GeometryReader { geo in
            let inset = geo.safeAreaInsets
            let full = CGSize(
                width: geo.size.width + inset.leading + inset.trailing,
                height: geo.size.height + inset.top + inset.bottom
            )
            WriteSplit(
                panelReveal: model.panelReveal,
                historyReveal: model.historyReveal,
                navigatorReveal: model.navigatorReveal,
                model: model,
                size: full,
                safeArea: inset,
                statusBarHeight: statusBarHeight,
                gap: gap,
                canvas: canvas,
                panel: panel
            )
            .frame(width: full.width, height: full.height)
            .offset(x: -inset.leading, y: -inset.top)
        }
        .background {
            ZStack {
                Color.clear
                    .modifier(YLProgressMonitor(progress: model.panelReveal) { model.noteShown(.panel, $0) })
                    .modifier(YLProgressMonitor(progress: model.historyReveal) { model.noteShown(.history, $0) })
                    .modifier(YLProgressMonitor(progress: model.navigatorReveal) { model.noteShown(.navigator, $0) })
                WriteDrawerPanInstaller(model: model, gap: gap)
                #if DEBUG
                if WriteShellDebug.probe { WriteShellProbe(model: model) }
                #endif
            }
            .allowsHitTesting(false)
        }
        .background(YLPageFillBackground().ignoresSafeArea())
        // The tab's controller is pinned to the style that keeps status bar
        // text readable on the canvas; this puts the app's real appearance
        // back for everything drawn here.
        .environment(\.colorScheme, systemScheme ?? inheritedScheme)
        .background(
            WriteStatusBarHost(
                darkText: WriteCanvasBackground.isLight(WriteCanvasBackground.color(for: model.page)),
                systemScheme: $systemScheme,
                statusBarHeight: $statusBarHeight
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

/// Lays out the canvas, the navigator, the agent panel, and (inside the
/// panel slot) history from the three reveals. SwiftUI animates the reveals,
/// so the canvas's right edge and the panel body move together frame by
/// frame and the gap and concentric corners hold the whole way.
private struct WriteSplit<Canvas: View, Panel: View>: View, Animatable {
    var panelReveal: CGFloat
    var historyReveal: CGFloat
    var navigatorReveal: CGFloat
    @ObservedObject var model: WriteShellModel
    let size: CGSize
    let safeArea: EdgeInsets
    let statusBarHeight: CGFloat
    let gap: CGFloat
    let canvas: (WriteSlotContext) -> Canvas
    let panel: (WriteSlotContext) -> Panel

    var animatableData: AnimatablePair<CGFloat, AnimatablePair<CGFloat, CGFloat>> {
        get { AnimatablePair(panelReveal, AnimatablePair(historyReveal, navigatorReveal)) }
        set {
            panelReveal = newValue.first
            historyReveal = newValue.second.first
            navigatorReveal = newValue.second.second
        }
    }

    var body: some View {
        let W = size.width
        let H = size.height
        let R = YLDisplayCorner.radius
        let landscape = W > H || WriteShellDebug.sideBySide
        let panelWidth = WriteLayout.panelWidth(screenWidth: W)
        let travel = WriteLayout.panelTravel(screenWidth: W, gap: gap)
        let canvasWidth = landscape ? W - panelReveal * travel : W
        let panelX = W - panelWidth - R + (1 - panelReveal) * travel
        let shape = WriteAgentPanelShape(radius: R, gap: gap)
        let paper = RoundedRectangle(cornerRadius: R, style: .continuous)
        let navWidth = WriteLayout.navigatorWidth(canvasWidth: canvasWidth)
        let navTravel = WriteLayout.navigatorTravel(canvasWidth: canvasWidth, safeLeading: safeArea.leading)
        let canvasContext = context(
            size: CGSize(width: canvasWidth, height: H),
            safeArea: EdgeInsets(
                top: safeArea.top,
                leading: safeArea.leading,
                bottom: safeArea.bottom,
                trailing: landscape && panelReveal > 0.5 ? 0 : safeArea.trailing
            ),
            landscape: landscape,
            isPanel: false,
            shape: shape
        )

        ZStack(alignment: .topLeading) {
            ZStack(alignment: .topLeading) {
                paper.fill(WriteCanvasBackground.color(for: model.page))
                canvas(canvasContext)
                    .frame(width: canvasWidth, height: H)
                // No backdrop: the list floats over the page, and the page
                // beside it keeps taking the Pencil.
                WriteNavigatorView(model: model, topInset: canvasContext.headerRowTop)
                    .frame(width: navWidth)
                    .padding(.vertical, 8)
                    .padding(.leading, 8 + safeArea.leading)
                    .offset(x: -(1 - navigatorReveal) * navTravel)
                    .opacity(navigatorReveal > 0.001 ? 1 : 0)
                    .allowsHitTesting(navigatorReveal > 0.02)
                    .accessibilityHidden(!model.isNavigatorOpen)
            }
            .frame(width: canvasWidth, height: H, alignment: .topLeading)
            .clipShape(paper)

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
            // Home's full-screen page fill, cut to the panel shape, so the
            // panel and the gap read as one surface with the Home tab's color.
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
            .opacity(panelReveal > 0.001 ? 1 : 0)
            .allowsHitTesting(panelReveal > 0.02)
            // A plain `false` would show VoiceOver what the panel itself hides.
            .accessibilityHidden(true, isEnabled: !model.isPanelOpen)

            if WriteShellDebug.outlines {
                paper
                    .stroke(Color.blue, lineWidth: 1)
                    .frame(width: canvasWidth, height: H)
                    .allowsHitTesting(false)
                shape.stroke(Color.red, lineWidth: 1)
                    .frame(width: panelWidth + R, height: H)
                    .offset(x: panelX)
                    .opacity(panelReveal > 0.001 ? 1 : 0)
                    .allowsHitTesting(false)
            }
        }
        .frame(width: W, height: H, alignment: .topLeading)
    }

    private func context(
        size: CGSize,
        safeArea: EdgeInsets,
        landscape: Bool,
        isPanel: Bool,
        shape: WriteAgentPanelShape
    ) -> WriteSlotContext {
        let row = statusBarHeight + 7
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
            toggleNavigator: { [model] in model.settleNavigator(open: !model.isNavigatorOpen) },
            agentTurnEnded: { _ in }
        )
    }
}

#if DEBUG
/// `-YLWriteProbe YES`: the drawer reveals as an accessibility value, for UI tests.
private struct WriteShellProbe: View {
    @ObservedObject var model: WriteShellModel

    var body: some View {
        Color.clear
            .frame(width: 1, height: 1)
            .accessibilityElement()
            .accessibilityIdentifier("write-shell-probe")
            .accessibilityValue(String(
                format: "panel=%.2f history=%.2f navigator=%.2f",
                model.panelReveal, model.historyReveal, model.navigatorReveal
            ))
    }
}
#endif

/// Pins the Write tab's controller to light or dark so the system picks
/// dark or light status bar text from the canvas, and reports the window's
/// real appearance and the status bar height back. Reading the status bar
/// manager from a view body stops SwiftUI from ever updating that view again.
private struct WriteStatusBarHost: UIViewControllerRepresentable {
    var darkText: Bool
    @Binding var systemScheme: ColorScheme?
    @Binding var statusBarHeight: CGFloat

    func makeUIViewController(context: Context) -> Controller {
        let controller = Controller()
        controller.onSystemStyle = { style in
            let scheme: ColorScheme = style == .dark ? .dark : .light
            if systemScheme != scheme { systemScheme = scheme }
        }
        controller.onStatusBarHeight = { height in
            if statusBarHeight != height { statusBarHeight = height }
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
        var onStatusBarHeight: ((CGFloat) -> Void)?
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

        override func viewDidLayoutSubviews() {
            super.viewDidLayoutSubviews()
            reportStatusBar()
        }

        private func reportStatusBar() {
            guard let manager = view.window?.windowScene?.statusBarManager else { return }
            let height = manager.isStatusBarHidden ? 0 : manager.statusBarFrame.height
            DispatchQueue.main.async { [weak self] in self?.onStatusBarHeight?(height) }
        }

        func apply() {
            guard let window = view.window else { return }
            onSystemStyle?(window.traitCollection.userInterfaceStyle)
            reportStatusBar()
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

    /// The canvas's right edge and the panel body move this far together.
    static func panelTravel(screenWidth: CGFloat, gap: CGFloat) -> CGFloat {
        panelWidth(screenWidth: screenWidth) + gap
    }

    /// History slides in from past the panel's right edge, inset 8 pt each side.
    static func historyTravel(screenWidth: CGFloat) -> CGFloat {
        panelWidth(screenWidth: screenWidth) + 16
    }

    /// The navigator starts 8 pt in from the safe area and parks past the left edge.
    static func navigatorTravel(canvasWidth: CGFloat, safeLeading: CGFloat) -> CGFloat {
        navigatorWidth(canvasWidth: canvasWidth) + 24 + safeLeading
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


/// Debug launch arguments for layout screenshots. `-YLWriteGap 0`,
/// `-YLWritePanel YES|NO`, `-YLWriteHistory YES`, `-YLWriteNavigator YES`, `-YLWriteOutlines YES`,
/// `-YLWriteHitTest YES` (counts taps that land on the panel, flare included),
/// `-YLWritePlaceholders YES`, `-YLWriteProbe YES`.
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
    /// The sample notebooks instead of the API tree. Pair with `WRITE_CANVAS_DEMO=1`
    /// so every page opens on the in-memory page server.
    static var placeholders: Bool { flag("YLWritePlaceholders") == true }
    /// Adds the `write-shell-probe` accessibility element for UI tests.
    static var probe: Bool { flag("YLWriteProbe") == true }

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
