import PhotosUI
import QuickLook
import SwiftUI
import UIKit
import UniformTypeIdentifiers

private enum ChatBackend: Equatable {
    case publicChat
    case educationAgent
}

struct ChatView: View {
    @EnvironmentObject private var auth: AuthStore
    @EnvironmentObject private var educationFocus: EducationFocusStore
    @EnvironmentObject private var nav: AppNavigationStore
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.ylKeyboardReservedBottom) private var keyboardReservedBottom
    @Environment(\.ylKeyboardLift) private var keyboardLift
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @StateObject private var visitorStore = VisitorChatStore()
    @StateObject private var educationStore = EducationStore(followsTree: false)
    @StateObject private var draftStore = ChatDraftStore()
    @State private var draft = ""
    /// Server draft the composer writes to. Nil on a blank chat until the
    /// first keystroke or attachment.
    @State private var activeDraftId: String?
    /// Thread the composer belongs to; its draft id is `s-<sessionId>`.
    @State private var activeDraftSessionId: String?
    /// Last draft id restored into the composer, so late list refreshes fill it at most once.
    @State private var restoredDraftBinding: String?
    /// Bumped whenever the composer is pointed at another thread or draft.
    @State private var composerBindingGeneration = 0
    @State private var backend: ChatBackend = .publicChat
    @State private var didChooseBackend = false
    @State private var pendingAttachments: [PendingChatAttachment] = []
    @State private var showFileImporter = false
    @State private var showPhotoPicker = false
    @State private var chatFilePreview: ChatOpenedFile?
    @State private var chatFileError: String?
    @State private var composerFocused = false
    /// Glass field in window space, snapshotted on send as the flight origin.
    @State private var composerFieldGlobalFrame: CGRect = .zero
    @State private var pendingSendFlights: [ChatSendFlightPending] = []
    @State private var sendFlight: ChatSendFlightState?
    @State private var sendFlightGeneration = 0
    /// Bumped to cancel/restart SSE + polling (same as Home tab).
    @State private var liveSessionID = 0
    /// 0 = closed, 1 = open. Tracks the finger while dragging.
    /// iPad landscape starts open so the column is there on the first frame.
    @State private var historyReveal: CGFloat = ChatView.initialPadLandscape() ? 1 : 0
    @State private var historyDragging = false
    /// True from latch through the settle spring when this open swipe also hides the keyboard.
    @State private var historyScrubbingKeyboard = false
    @State private var historyDragOrigin: CGFloat = 0
    @State private var historyMeasuredWidth: CGFloat = 280
    @State private var historyContainerWidth: CGFloat = ChatView.initialWindowWidth()
    @State private var historyContainerHeight: CGFloat = ChatView.initialWindowBounds().height
    @State private var historyChromeTop: CGFloat = 0
    /// Top of this chat view in window space, so the column starts under the nav bar.
    @State private var historyOverlayTop: CGFloat = 0
    /// iPad window is wider than it is tall. Portrait and iPhone stay on the overlay drawer.
    @State private var padLandscape = ChatView.initialPadLandscape()
    /// Kept through the portrait-close spring so the column eases back to center.
    @State private var historyColumnShift = ChatView.initialPadLandscape()
    @State private var historyHapticGate = YLHalfwayHapticGate()
    @State private var historySwipeBlocks = ChatHistorySwipeBlocks()
    /// Stays true until the close slide finishes so SwiftUI does not fade the
    /// panel out (default `if` removal) while it is still on screen.
    @State private var historyPanelMounted = ChatView.initialPadLandscape()
    /// One-shot off-screen mount at idle so the first swipe does not pay the
    /// panel's first-time view construction / Liquid Glass setup mid-gesture.
    @State private var historyPanelWarming = false
    @State private var didWarmHistoryPanel = false
    @State private var chatRowsMemo = ChatRowsMemo()
    /// The model button is up, in place of the chat title.
    @State private var showsModels = false
    /// The title slot in window space. The model button is drawn over it.
    @State private var titleSlots: [String: CGRect] = [:]
    @State private var historyMemo = ChatHistoryMemo()
    /// Subagents pushed over the chat.
    @StateObject private var opened = SubagentStack()

    private static let historyHideExtra: CGFloat = 64
    /// Matches the history panel's leading inset.
    private static let historyLeadingInset: CGFloat = 8
    /// Past the last bubble + composer clearance so `scrollTo` can hit true bottom.
    private static let chatScrollEndID = "chat-scroll-end"

    /// The stream and the polls stop in the background, where location keeps the
    /// app running. Coming back changes this id, which refreshes everything.
    private var liveTaskID: String {
        "\(auth.session?.token ?? "")-\(liveSessionID)-\(usesEducation)-\(educationFocus.workspace)-\(scenePhase == .background)"
    }

    private var isWide: Bool {
        AdaptiveLayout.isWideLayout(
            horizontalSizeClass: horizontalSizeClass,
            verticalSizeClass: verticalSizeClass
        )
    }

    private var chatPagePadding: CGFloat {
        isWide ? 24 : 16
    }

    private var usesEducation: Bool {
        auth.hasFullAccess && backend == .educationAgent
    }

    /// Personal and JYPE chats show their model here instead (`ModelSelector`).
    /// Until the server has sent the models, a named thread uses its list title,
    /// and a new chat says "Personal Agent" or "JYPE".
    private var chatNavigationTitle: String {
        if !usesEducation { return "Chat about Yan" }
        if let title = openChatTitle { return title.spoken }
        return educationFocus.isJype ? "JYPE" : "Personal Agent"
    }

    private var modelStore: AgentModelStore { educationStore.thread.modelStore }

    private var openChatTitle: ChatTitle? {
        guard let row = openChatRow else { return nil }
        let title = (row.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return title.isEmpty ? nil : row.chatTitle
    }

    private var openChatRow: AgentChatListItem? {
        guard let sid = educationStore.agentSessionId, !sid.isEmpty else { return nil }
        return educationStore.chatHistory.first { $0.sessionId == sid }
    }

    /// iPad only. The open thread is a Write chat, so the chip can jump back
    /// to that page and select the same chat in the Write panel.
    private var openWritePageId: String? {
        guard AdaptiveLayout.isPad, usesEducation else { return nil }
        return openChatRow?.writePage
    }

    /// JYPE tints chat. Debate stays on the personal agent (standard orange).
    private var palette: YLPalette {
        usesEducation && educationFocus.isJype ? .jype : .standard
    }

    private var messages: [ChatMessage] {
        usesEducation ? educationStore.agentMessages : visitorStore.messages
    }

    private var isBusy: Bool {
        usesEducation ? educationStore.agentBusy : visitorStore.isSending
    }

    private var canSend: Bool {
        let hasText = !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let hasFiles = usesEducation && !pendingAttachments.isEmpty
        guard hasText || hasFiles else { return false }
        if usesEducation {
            // Queue-full still allows hold-to-interrupt (not a queue slot).
            return !educationStore.thread.isOpeningChat
        }
        return !isBusy
    }

    /// Cheap stand-in for `messages.map(\.queued)` so animation does not allocate.
    private var queuedAnimationSignature: Int {
        var hash = 5381
        for msg in messages {
            hash = ((hash << 5) &+ hash) &+ (msg.queued ? 1 : 0) &+ (msg.pending ? 2 : 0)
        }
        return hash
    }

    /// Drives the full-screen beam in `YanLevinApp`.
    private var chatBeamActive: Bool {
        usesEducation && educationStore.agentWorking
    }

    private var historySections: [ChatHistorySection] {
        historyMemo.sections(
            chats: educationStore.chatHistory,
            drafts: draftStore.drafts,
            pending: educationStore.pendingSends
        )
    }

    private var canAttach: Bool {
        // Attachments stay allowed while the education agent is busy (queued turns).
        let busyBlocks = usesEducation ? false : isBusy
        return !busyBlocks && pendingAttachments.count < 16
    }

    /// Message list rows. Working stays hidden while a send is still faded,
    /// then sits under that message. Queued bubbles keep it above them.
    private var chatRows: [ChatRow] {
        chatRowsMemo.rows(
            messages: messages,
            isBusy: isBusy,
            usesEducation: usesEducation,
            workingLabel: usesEducation ? educationStore.agentWorkingLabel : "Working",
            subagents: subagents
        )
    }

    private var subagents: [SubagentRow] {
        usesEducation ? educationStore.agentSubagents : []
    }

    var body: some View {
        NavigationStack(path: $opened.path) {
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(spacing: 0) {
                        LazyVStack(alignment: .leading, spacing: 12) {
                            if messages.isEmpty && !usesEducation {
                                ChatEmptyState(colorScheme: colorScheme)
                                    .equatable()
                            }
                            ForEach(chatRows) { row in
                                switch row {
                                case .message(let msg):
                                    chatBubbleRow(
                                        msg: msg,
                                        flying: sendFlight?.messageID == msg.id
                                    )
                                    .id(msg.id)
                                case .ended(_, let subagents):
                                    subagentBoxes(nil, subagents)
                                case .working(let label, let subagents):
                                    subagentBoxes(label, subagents)
                                        .id("working-indicator")
                                }
                            }
                        }
                        .padding(.horizontal, chatPagePadding)
                        .padding(.top, isWide ? 24 : 16)
                        // Extra bottom clearance so the last bubble can scroll fully
                        // above the floating composer (safeAreaPadding alone is tight).
                        .padding(.bottom, isWide ? 72 : 64)
                        .adaptiveReadableWidth(chatColumnWidth)
                        .animation(.spring(response: 0.38, dampingFraction: 0.86), value: isBusy)
                        .animation(.spring(response: 0.38, dampingFraction: 0.86), value: educationStore.agentWorkingLabel)
                        .animation(.spring(response: 0.38, dampingFraction: 0.86), value: queuedAnimationSignature)
                        .animation(.spring(response: 0.38, dampingFraction: 0.86), value: subagents.map(\.sessionId))
                        .offset(x: historyContentShift)
                        .animation(historyDragging ? nil : YLEdgeDrawer.spring, value: historyContentShift)

                        Color.clear
                            .frame(height: 1)
                            .id(Self.chatScrollEndID)
                            .accessibilityHidden(true)
                    }
                }
                .scrollClipDisabled()
                .scrollDismissesKeyboard(
                    (historyDragging || historyScrubbingKeyboard) ? .never : .interactively
                )
                // Blocks are tracked per view via `onGeometryChange` into a plain
                // class (no preference tree, no SwiftUI invalidation) so scrolling
                // does not recompute a bound preference on every frame.
                .environment(\.chatHistorySwipeBlocks, historySwipeBlocks)
                .simultaneousGesture(historyOpenDragGesture)
                .simultaneousGesture(TapGesture().onEnded { closeModelTray() })
                .onGeometryChange(for: CGFloat.self) { proxy in
                    proxy.frame(in: .global).minY
                } action: { y in
                    guard abs(y - historyChromeTop) > 0.5 else { return }
                    historyChromeTop = y
                }
                .refreshable {
                    if usesEducation {
                        await reloadAndRestartLiveSession()
                    }
                }
                .onChange(of: messages.count) { _, _ in
                    bindSendFlightIfNeeded()
                    if let id = sendFlight?.messageID,
                       !messages.contains(where: { $0.id == id })
                    {
                        finishSendFlight()
                    }
                    scrollChatToEnd(proxy: proxy)
                }
                .onChange(of: isBusy) { wasBusy, busy in
                    scrollChatToEnd(proxy: proxy)
                    guard usesEducation, wasBusy, !busy else { return }
                    guard padLandscape || historyReveal < 0.5, opened.path.isEmpty else { return }
                    guard let sid = educationStore.agentSessionId,
                          let token = auth.session?.token else { return }
                    Task { await educationStore.markChatRead(sessionId: sid, token: token) }
                }
                .onChange(of: educationStore.queuedMessageCount) { _, _ in
                    scrollChatToEnd(proxy: proxy)
                }
                .onChange(of: subagents.isEmpty) { _, _ in
                    scrollChatToEnd(proxy: proxy)
                }
                .onChange(of: nav.tabReselectGeneration) { _, _ in
                    handleChatTabReselect(proxy: proxy)
                }
            }
            .ylPageBackground()
            .ylBusyHaptics(isBusy && opened.path.isEmpty)
            .navigationTitle(chatNavigationTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if let pageId = openWritePageId {
                    ToolbarItem(placement: .topBarLeading) {
                        Button("Open in Write") {
                            if let sid = educationStore.agentSessionId, !sid.isEmpty {
                                WriteAgentHandoff.shared.open(sessionId: sid)
                            }
                            nav.openWritePage(pageId: pageId)
                        }
                    }
                }
                if usesEducation, showsModels {
                    ToolbarItem(placement: .principal) { modelSlot("") }
                } else if usesEducation, let title = openChatTitle, title.label != nil {
                    ToolbarItem(placement: .principal) {
                        title
                            .styled(
                                labelFont: .subheadline.weight(.bold),
                                color: YLTheme.chatSend(colorScheme, palette: palette)
                            )
                            .font(.headline)
                            .lineLimit(1)
                            .accessibilityLabel(chatNavigationTitle)
                            .accessibilityAddTraits(.isHeader)
                    }
                }
                if auth.hasFullAccess {
                    ToolbarItem(placement: .topBarTrailing) {
                        backendToggle
                    }
                }
            }
            .onAppear {
                educationStore.draftStore = draftStore
                draftStore.workspace = educationFocus.workspace
                draftStore.token = auth.session?.token
                // Convert a lock-screen pending flag into a handoff BEFORE the
                // default backend entry, or cold launch would start two chats.
                nav.consumePendingNewChatIfNeeded()
                applyDefaultBackendIfNeeded()
                consumeChatHandoff()
            }
            .onChange(of: auth.hasFullAccess) { _, _ in
                nav.consumePendingNewChatIfNeeded()
                didChooseBackend = false
                applyDefaultBackendIfNeeded()
                consumeChatHandoff()
            }
            .onChange(of: auth.session?.token) { _, _ in
                consumeChatHandoff()
            }
            .onChange(of: nav.chatHandoffID) { _, _ in
                consumeChatHandoff()
            }
            .onChange(of: usesEducation) { _, edu in
                closeModelTray()
                opened.closeAll()
                if !edu {
                    pendingAttachments = []
                    closeChatHistory(animated: false)
                } else if padLandscape {
                    historyColumnShift = true
                    settleHistory(open: true, animated: false)
                }
            }
            .onChange(of: educationStore.agentNavigate) { _, _ in
                applyAgentEducationNavigate()
            }
            .onChange(of: educationStore.treeEpoch) { _, _ in
                applyPendingAgentEducationNavigate()
            }
            .onChange(of: composerFocused) { _, focused in
                if focused, !padLandscape { closeChatHistory() }
            }
            .onChange(of: draft) { _, text in
                syncDraftText(text)
            }
            .onReceive(educationStore.thread.lateSends) { clearLateSend($0) }
            .onChange(of: draftStore.drafts) { _, _ in
                restoreActiveDraftIfIdle()
            }
            .onChange(of: chatBeamActive, initial: true) { _, active in
                if nav.chatWorking != active { nav.chatWorking = active }
            }
            .sheet(item: $chatFilePreview) { item in
                EducationQuickLookPreview(url: item.url)
                    .ignoresSafeArea()
            }
            .alert("Couldn't open file", isPresented: Binding(
                get: { chatFileError != nil },
                set: { if !$0 { chatFileError = nil } }
            )) {
                Button("OK", role: .cancel) { chatFileError = nil }
            } message: {
                Text(chatFileError ?? "")
            }
            .fileImporter(
                isPresented: $showFileImporter,
                allowedContentTypes: [.item, .image, .pdf, .data],
                allowsMultipleSelection: true
            ) { result in
                switch result {
                case .success(let urls):
                    Task { await ingestFileURLs(urls) }
                case .failure:
                    break
                }
            }
            // Photos presentation lives HERE — inside the NavigationStack,
            // the same stable hierarchy that makes fileImporter reliable —
            // never in the accessory host or an extra UIWindow.
            .background {
                ChatPhotoPickerHost(
                    isPresented: $showPhotoPicker,
                    maxSelection: max(1, 16 - pendingAttachments.count)
                ) { results in
                    Task { await ingestPickerResults(results) }
                }
                .allowsHitTesting(false)
            }
            .navigationDestination(for: SubagentRef.self) { ref in
                SubagentThreadView(
                    ref: ref,
                    stack: opened,
                    isWide: isWide,
                    columnWidth: chatColumnWidth,
                    contentShift: historyContentShift,
                    isOnScreen: opened.path.last == ref,
                    uiContext: agentUiContext,
                    onOpenSubagent: { openSubagent($0, from: ref) }
                )
                .toolbar {
                    // Keeps the title out of the bar, where the model button goes.
                    ToolbarItem(placement: .principal) { modelSlot(ref.sessionId) }
                }
                // The covered chat does not report a rotation.
                .onGeometryChange(for: CGFloat.self) { proxy in
                    proxy.frame(in: .global).minY
                } action: { y in
                    if abs(y - historyChromeTop) > 0.5 { historyChromeTop = y }
                }
                .ylPageBackground()
                .navigationTitle(ref.title)
                .navigationBarTitleDisplayMode(.inline)
                .ylSwipeBackHaptics()
            }
        }
        .onChange(of: educationStore.agentSessionId) { _, _ in
            opened.closeAll()
        }
        .onChange(of: opened.path.isEmpty) { _, back in
            if back { markVisibleChatReadIfIdle() }
        }
        .followsSubagents(opened)
        .task(id: liveTaskID) {
            guard scenePhase != .background, usesEducation, let token = auth.session?.token else { return }
            educationStore.workspace = educationFocus.workspace
            educationStore.draftStore = draftStore
            draftStore.workspace = educationFocus.workspace
            draftStore.token = token
            consumeChatHandoff()
            if !educationStore.isStartingNewChat, !nav.chatHandoffStartNew {
                await educationStore.resumeAgentChat(
                    email: auth.session?.email,
                    token: token
                )
            }
            educationStore.thread.reloadModelOptions()
            await educationStore.loadChatList(token: token)
            guard !Task.isCancelled else { return }
            // After the chat, which is what is on screen. Only page context reads it here.
            Task {
                await educationStore.load(token: token, maxAge: 30)
                applyPendingAgentEducationNavigate()
            }
            await educationStore.runLiveSession(token: token)
        }
        .onChange(of: educationFocus.workspace) { _, ws in
            educationStore.workspace = ws
            educationStore.presentBlankChat()
            draftStore.reset()
            draftStore.workspace = ws
            bindComposer(toSession: nil, forceClear: true)
            liveSessionID += 1
        }
        .onChange(of: auth.session?.email) { old, _ in
            guard old != nil else { return }
            draftStore.reset()
            draftStore.token = auth.session?.token
            bindComposer(toSession: nil, forceClear: true)
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background {
                let flushTask = UIApplication.shared.beginBackgroundTask(withName: "chat-draft-flush")
                Task {
                    await draftStore.flushAll()
                    UIApplication.shared.endBackgroundTask(flushTask)
                }
            }
            if phase == .active {
                consumeChatHandoff()
            }
        }
        // Outside NavigationStack so Liquid Glass finger-stretch on attach/send
        // isn’t clipped under the page / nav content slab.
        .ylKeyboardAccessory(isActive: opened.path.isEmpty) {
            YLHostedFocus(isFocused: $composerFocused) { focus in
                composer(focus: focus)
            }
        }
        .onReceive(modelStore.$shown) { shown in
            if showsModels != shown { showsModels = shown }
        }
        .onReceive(modelStore.$trayOpen.removeDuplicates()) { open in
            // A limit can start or end while the chat sits open.
            if open { educationStore.thread.reloadModelOptions() }
        }
        .overlay(alignment: .topLeading) {
            if usesEducation, padLandscape {
                landscapeHistoryColumn
                    // Taller than the room above the keys, it would move down.
                    .frame(minHeight: 0, maxHeight: .infinity, alignment: .top)
                    .ignoresSafeArea(edges: .bottom)
            }
        }
        // Above the landscape column, which the open tray can reach.
        .overlay {
            if usesEducation, let store = shownModelStore {
                ModelSelector(store: store, palette: palette, anchor: titleSlot)
                    .equatable()
                    .id(ObjectIdentifier(store))
            }
        }
        .overlay {
            ZStack {
                if let flight = sendFlight {
                    ChatSendFlightOverlay(flight: flight, colorScheme: colorScheme)
                }
                if usesEducation, !padLandscape, opened.path.isEmpty {
                    chatHistoryOverlay
                }
            }
        }
        .background {
            GeometryReader { geo in
                Color.clear
                    .onAppear {
                        syncPadLandscape(geo.size, animated: false)
                    }
                    .onChange(of: geo.size) { _, size in
                        syncPadLandscape(size, animated: true)
                    }
                    .onGeometryChange(for: CGFloat.self) { proxy in
                        proxy.frame(in: .global).minY
                    } action: { y in
                        if abs(y - historyOverlayTop) > 0.5 {
                            historyOverlayTop = y
                        }
                    }
            }
            // With the keys up, a tall iPad would count as landscape, and lose the focus.
            .ignoresSafeArea(.keyboard, edges: .bottom)
            .allowsHitTesting(false)
        }
        .ylIgnoresLeftoverKeyboard()
        .environment(\.ylPalette, palette)
    }

    @ViewBuilder
    private func chatBubbleRow(msg: ChatMessage, flying: Bool) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            ChatBubbleView(
                msg: msg,
                usesEducation: usesEducation,
                isWide: isWide,
                chatPagePadding: chatPagePadding,
                colorScheme: colorScheme,
                palette: palette,
                reportsBubbleFrame: flying,
                onInterruptQueued: {
                    let id = msg.id
                    guard let token = auth.session?.token else { return }
                    Task { await educationStore.interruptQueued(messageID: id, token: token) }
                },
                onOpenFile: { file in
                    let pending = msg.pending
                    Task { await openSentFile(file, pending: pending) }
                },
                onBubbleFrame: { frame in
                    updateSendFlightDest(frame)
                }
            )
            .equatable()
            if let resume = msg.resume {
                ChatResumeButton(store: modelStore, resume: resume, palette: palette) {
                    await resumeReply(resume.id)
                }
                .id(resume.id)
            }
            if let block = msg.blocked {
                ChatChoiceButtons(store: modelStore, block: block, palette: palette) { choice in
                    await resumeReply(block.id, answer: choice)
                }
                .id(block.id)
            }
        }
        .opacity(flying ? 0 : 1)
        .animation(nil, value: flying)
    }

    private func subagentBoxes(_ mainLabel: String?, _ subagents: [SubagentBoxItem]) -> some View {
        ChatWorkingRow(
            mainLabel: mainLabel,
            subagents: subagents,
            pagePadding: chatPagePadding,
            onOpen: { openSubagent($0, from: nil) }
        )
        .equatable()
    }

    private func openSubagent(_ ref: SubagentRef, from parent: SubagentRef?) {
        closeModelTray()
        composerFocused = false
        guard opened.open(ref, from: parent, base: educationStore.thread.base) else { return }
        titleSlots[ref.sessionId] = nil
    }

    private func resumeReply(_ id: String, answer: ChatBlock.Choice? = nil) async {
        guard let token = auth.session?.token else { return }
        closeModelTray()
        await educationStore.resumeAgentReply(id, answer: answer, uiContext: agentUiContext(), token: token)
    }

    /// The screen this person has open, and where the phone is.
    private func agentUiContext() -> AgentUiContext {
        var ui = educationFocus.agentUiContext(tree: educationStore.tree)
        if AdaptiveLayout.isPhone {
            ui.phoneLocation = PhoneLocationReporter.shared.snapshot
            PhoneLocationReporter.shared.refresh()
        }
        return ui
    }

    private func openSentFile(_ file: ChatMessageFile, pending: Bool) async {
        if let data = file.localData, !data.isEmpty {
            let dir = FileManager.default.temporaryDirectory
                .appendingPathComponent("chat-files", isDirectory: true)
            let folder = dir.appendingPathComponent(UUID().uuidString, isDirectory: true)
            do {
                try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
                let destName = URL(fileURLWithPath: file.name).lastPathComponent
                let dest = folder.appendingPathComponent(destName.isEmpty ? "file" : destName)
                try data.write(to: dest, options: .atomic)
                chatFilePreview = ChatOpenedFile(url: dest)
            } catch {
                if !pending { chatFileError = "Couldn't open \(file.name)" }
            }
            return
        }
        guard let token = auth.session?.token, let sid = educationStore.agentSessionId, !sid.isEmpty else {
            if !pending { chatFileError = "Couldn't open \(file.name)" }
            return
        }
        do {
            let url = try await educationStore.downloadChatFile(sessionId: sid, name: file.name, token: token)
            chatFilePreview = ChatOpenedFile(url: url)
        } catch {
            if !pending { chatFileError = "Couldn't open \(file.name)" }
        }
    }

    /// The title's place in the bar of the page on screen.
    private var titleSlot: CGRect {
        titleSlots[opened.path.last?.sessionId ?? ""] ?? titleSlots[""] ?? .zero
    }

    /// Each page has its own. One that slides away reports a wrong place last.
    private func modelSlot(_ page: String) -> some View {
        ModelTitleSlot { frame in
            // One that is off screen reports its own origin.
            if frame.minY > 1 { titleSlots[page] = frame }
        }
    }

    /// The one of the thread on screen.
    private var shownModelStore: AgentModelStore? {
        guard let open = opened.path.last else { return modelStore }
        return opened.thread(open)?.modelStore
    }

    private func closeModelTray() {
        if modelStore.trayOpen { modelStore.trayOpen = false }
    }

    private func scrollChatToEnd(proxy: ScrollViewProxy) {
        withAnimation(.spring(response: 0.38, dampingFraction: 0.86)) {
            proxy.scrollTo(Self.chatScrollEndID, anchor: .bottom)
        }
    }

    private func handleChatTabReselect(proxy: ScrollViewProxy) {
        guard nav.selectedTab == .chat else { return }
        if usesEducation && !padLandscape && (historyReveal > 0.5 || historyPanelMounted) {
            closeChatHistory()
            return
        }
        if !opened.path.isEmpty {
            opened.closeAll()
            return
        }
        scrollChatToEnd(proxy: proxy)
    }

    /// Same as Home tab: tear down SSE/polling, reload agent+tree, restart live path.
    private func reloadAndRestartLiveSession() async {
        guard let token = auth.session?.token else { return }
        liveSessionID += 1
        await educationStore.load(token: token)
        await educationStore.resumeAgentChat(
            email: auth.session?.email,
            token: token
        )
        applyPendingAgentEducationNavigate()
    }

    private func applyAgentEducationNavigate() {
        guard let nav = educationStore.agentNavigate else { return }
        let tree = educationStore.tree ?? AppGroupStore.loadCachedEducationTree()
        if educationFocus.applyAgentNavigate(nav, tree: tree) { return }
        // The page is newer than this tree. The reload applies the waiting jump.
        guard let token = auth.session?.token else { return }
        Task { await educationStore.load(token: token) }
    }

    private func applyPendingAgentEducationNavigate() {
        let tree = educationStore.tree ?? AppGroupStore.loadCachedEducationTree()
        educationFocus.applyPendingNavigate(tree: tree)
    }

    private var backendToggle: some View {
        Button {
            YLHaptics.tap()
            toggleBackend()
        } label: {
            Group {
                if backend == .educationAgent {
                    Image(systemName: "person.fill")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(YLTheme.fg(colorScheme))
                } else {
                    YLMarkIcon()
                        .frame(width: 22, height: 22)
                }
            }
            .frame(width: 36, height: 36)
            .contentShape(Circle())
            .modifier(BackendToggleChrome())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(backend == .educationAgent ? "Personal Agent" : "Public chat")
        .accessibilityHint(
            "Switch between Personal Agent and public chat. Opening the Personal Agent starts a new chat."
        )
    }

    private func historyPanelWidth(_ containerWidth: CGFloat) -> CGFloat {
        if AdaptiveLayout.isPad {
            return min(360, max(320, containerWidth * 0.34))
        }
        if AdaptiveLayout.isPhoneLandscape(verticalSizeClass: verticalSizeClass) {
            return min(300, containerWidth * 0.40)
        }
        // Portrait: 1.33× the previous 0.52 fraction so titles fit.
        return containerWidth * 0.69
    }

    /// Finger-follow drawer. Closed: swipe the page background (not a bubble
    /// or widget). Open: swipe anywhere (same gradual + halfway haptic as
    /// Education swipe-back).
    private var historyOpenDragGesture: some Gesture {
        DragGesture(minimumDistance: 12, coordinateSpace: .global)
            .onChanged { value in
                handleHistoryDragChanged(value)
            }
            .onEnded { value in
                handleHistoryDragEnded(value)
            }
    }

    /// Overlay is outside the scroll named-space, so closing uses local coords.
    private var historyCloseDragGesture: some Gesture {
        DragGesture(minimumDistance: 12, coordinateSpace: .local)
            .onChanged { value in
                handleHistoryDragChanged(value)
            }
            .onEnded { value in
                handleHistoryDragEnded(value)
            }
    }

    private var chatHistoryOverlay: some View {
        GeometryReader { geo in
            let width = historyPanelWidth(geo.size.width)
            let hideTravel = width + Self.historyHideExtra
            let x = (historyReveal - 1) * hideTravel
            let overlayTop = geo.frame(in: .global).minY
            let topPad = max(6, historyChromeTop - overlayTop)
            let bottomPad = max(keyboardReservedBottom, IMessageComposer.height + 24) + 10
            let showPanel = historyDragging || historyPanelMounted
            // Warm-up renders the panel at its resting off-screen offset
            // (fully outside the clipped overlay) — never visible.
            let mountPanel = showPanel || historyPanelWarming
            // Landscape column: only the panel itself takes hits, so the thread
            // stays tappable. Portrait and iPhone keep the full-screen catcher.
            let panelHits = showPanel && (historyDragging || historyReveal > 0.02)

            ZStack(alignment: .topLeading) {
                if !padLandscape {
                    Color.clear
                        .contentShape(Rectangle())
                        .onTapGesture { closeChatHistory() }
                        .accessibilityLabel("Dismiss past chats")
                        .accessibilityAddTraits(.isButton)
                        .allowsHitTesting(historyOverlayHits)
                        .simultaneousGesture(historyCloseDragGesture)
                }

                if mountPanel {
                    VStack(spacing: 0) {
                        Color.clear
                            .frame(height: topPad)
                            .allowsHitTesting(false)

                        ChatHistoryPanel(
                            sections: historySections,
                            isLoading: educationStore.chatHistoryLoading,
                            width: width,
                            onSelect: selectHistoryChat
                        )
                        .padding(.leading, Self.historyLeadingInset)
                        .padding(.bottom, bottomPad)
                        .frame(maxHeight: .infinity, alignment: .top)
                    }
                    .frame(width: width + Self.historyLeadingInset, alignment: .leading)
                    .offset(x: x)
                    .accessibilityHidden(!showPanel)
                    .allowsHitTesting(panelHits)
                    .simultaneousGesture(historyCloseDragGesture)
                    .transition(.identity)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .modifier(
                HistoryColumnHitShape(
                    enabled: padLandscape,
                    width: max(0, Self.historyLeadingInset + width + x),
                    height: geo.size.height
                )
            )
            .onAppear {
                historyMeasuredWidth = width
                if abs(geo.size.width - historyContainerWidth) > 0.5 {
                    historyContainerWidth = geo.size.width
                }
                warmUpHistoryPanelIfNeeded()
            }
            .onChange(of: width) { _, newWidth in
                historyMeasuredWidth = newWidth
            }
            .onChange(of: geo.size.width) { _, newWidth in
                if abs(newWidth - historyContainerWidth) > 0.5 {
                    historyContainerWidth = newWidth
                }
            }
        }
        .clipped()
        .modifier(
            HistoryColumnHitShape(
                enabled: padLandscape,
                width: historyContentShift * 2,
                height: 10000
            )
        )
        .modifier(
            YLProgressMonitor(progress: historyReveal) { progress in
                historyHapticGate.handle(progress)
                if historyScrubbingKeyboard {
                    YLKeyboardScrub.setProgress(min(max(progress, 0), 1))
                }
            }
        )
        .allowsHitTesting(padLandscape ? historyContentShift > 0.5 : historyOverlayHits)
    }

    /// iPad landscape column. Keyboard down: the bottom inset matches the left
    /// inset, measured from the screen corner. Keyboard up: the old clearance
    /// above the keys.
    private var landscapeHistoryColumn: some View {
        let width = historyPanelWidth(max(historyContainerWidth, 1))
        let strip = width + Self.historyLeadingInset
        let hideTravel = width + Self.historyHideExtra
        let x = (historyReveal - 1) * hideTravel
        let topPad = max(6, historyChromeTop - historyOverlayTop)
        let keyboardUp = keyboardLift > 20
        let safeBottom = Self.windowSafeAreaBottom()
        let bottomPad: CGFloat
        let dropBelowSafeArea: CGFloat
        if keyboardUp {
            bottomPad = max(keyboardReservedBottom, IMessageComposer.height + 24) + 10
            dropBelowSafeArea = 0
        } else if safeBottom > Self.historyLeadingInset {
            bottomPad = 0
            dropBelowSafeArea = safeBottom - Self.historyLeadingInset
        } else {
            bottomPad = Self.historyLeadingInset - safeBottom
            dropBelowSafeArea = 0
        }
        let panelHeight = max(0, historyContainerHeight - topPad + dropBelowSafeArea)
        let showPanel = historyDragging || historyPanelMounted
        let mountPanel = showPanel || historyPanelWarming
        let panelHits = showPanel && (historyDragging || historyReveal > 0.02)

        return Group {
            if mountPanel {
                ChatHistoryPanel(
                    sections: historySections,
                    isLoading: educationStore.chatHistoryLoading,
                    width: width,
                    onSelect: selectHistoryChat
                )
                .padding(.leading, Self.historyLeadingInset)
                .frame(
                    width: strip,
                    height: max(0, panelHeight - bottomPad),
                    alignment: .topLeading
                )
                .clipped()
                .frame(width: strip, height: panelHeight, alignment: .topLeading)
                .offset(x: x, y: topPad)
                .accessibilityHidden(!showPanel)
                .allowsHitTesting(panelHits)
                .simultaneousGesture(historyCloseDragGesture)
            }
        }
        .onAppear {
            historyMeasuredWidth = width
            warmUpHistoryPanelIfNeeded()
        }
        .onChange(of: width) { _, newWidth in
            historyMeasuredWidth = newWidth
        }
        .modifier(
            YLProgressMonitor(progress: historyReveal) { progress in
                historyHapticGate.handle(progress)
                if historyScrubbingKeyboard {
                    YLKeyboardScrub.setProgress(min(max(progress, 0), 1))
                }
            }
        )
    }

    /// Opening stays on the chat scroll gesture so the overlay cannot steal the
    /// finger mid-drag. Closing (and the open resting state) use the overlay so
    /// a swipe from anywhere on the screen, including over the composer, works.
    private var historyOverlayHits: Bool {
        if historyDragging {
            return historyDragOrigin >= 0.5
        }
        return historyReveal > 0.5
    }

    /// Build the panel once off-screen shortly after the overlay appears, then
    /// drop it again. First-time SwiftUI/Liquid Glass construction is the
    /// multi-second hitch on a cold debug session; doing it at idle keeps the
    /// first real swipe smooth without changing what is on screen.
    private func warmUpHistoryPanelIfNeeded() {
        guard !didWarmHistoryPanel else { return }
        didWarmHistoryPanel = true
        historyPanelWarming = true
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_200_000_000)
            historyPanelWarming = false
        }
    }

    private func historySwipeStartsOnChrome(_ point: CGPoint) -> Bool {
        historySwipeBlocks.frames.values.contains { $0.contains(point) }
    }

    private func handleHistoryDragChanged(_ value: DragGesture.Value) {
        guard usesEducation else { return }
        let dx = value.translation.width
        let dy = value.translation.height

        if !historyDragging {
            guard YLEdgeDrawer.isHorizontalStart(dx: dx, dy: dy) else { return }
            let opening = historyReveal < 0.5
            if opening {
                guard YLEdgeDrawer.opens(.leading, dx: dx) else { return }
                guard !historySwipeStartsOnChrome(value.startLocation) else { return }
            }
            closeModelTray()
            historyDragging = true
            historyPanelMounted = true
            historyDragOrigin = YLEdgeDrawer.clamp(historyReveal)
            YLEdgeDrawer.began(origin: historyDragOrigin, gate: historyHapticGate)
            if opening {
                loadHistoryIfNeeded()
                if composerFocused {
                    historyScrubbingKeyboard = true
                    YLKeyboardScrub.begin()
                    YLKeyboardScrub.setProgress(min(max(historyDragOrigin, 0), 1))
                }
            }
        }

        let reveal = YLEdgeDrawer.reveal(
            .leading,
            origin: historyDragOrigin,
            dx: dx,
            width: historyMeasuredWidth,
            gate: historyHapticGate
        )
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction) {
            historyReveal = reveal
        }
        if historyScrubbingKeyboard {
            YLKeyboardScrub.setProgress(min(max(historyReveal, 0), 1))
        }
    }

    private func handleHistoryDragEnded(_ value: DragGesture.Value) {
        guard historyDragging else { return }
        historyDragging = false
        settleHistory(open: YLEdgeDrawer.settlesOpen(.leading, reveal: historyReveal, velocity: value.velocity.width))
    }

    private func loadHistoryIfNeeded() {
        guard let token = auth.session?.token else { return }
        Task { await educationStore.loadChatList(token: token) }
    }

    private func settleHistory(open: Bool, animated: Bool = true, markVisibleRead: Bool = true) {
        guard usesEducation || !open else { return }
        if open {
            loadHistoryIfNeeded()
            historyPanelMounted = true
        } else if markVisibleRead {
            markVisibleChatReadIfIdle()
        }
        let apply = {
            historyReveal = open ? 1 : 0
        }
        if animated {
            withAnimation(YLEdgeDrawer.spring) {
                apply()
            } completion: {
                if !open, !historyDragging, historyReveal < 0.01 {
                    historyPanelMounted = false
                    if !padLandscape {
                        historyColumnShift = false
                    }
                }
                historyHapticGate.reset()
                finishHistoryKeyboardScrub()
            }
        } else {
            var transaction = Transaction()
            transaction.disablesAnimations = true
            withTransaction(transaction, apply)
            historyPanelMounted = open
            if !open, !padLandscape {
                historyColumnShift = false
            }
            historyHapticGate.reset()
            finishHistoryKeyboardScrub()
        }
    }

    /// After the drawer spring finishes, commit or restore the keyboard that
    /// was tracking `historyReveal`. Uses the live reveal so an interrupted
    /// settle (close while still springing open) does not resign by mistake.
    private func finishHistoryKeyboardScrub() {
        guard historyScrubbingKeyboard, !historyDragging else { return }
        if historyReveal >= 0.99 {
            historyScrubbingKeyboard = false
            YLKeyboardScrub.setProgress(1)
            YLKeyboardScrub.commitHide()
            composerFocused = false
        } else if historyReveal <= 0.01 {
            historyScrubbingKeyboard = false
            YLKeyboardScrub.setProgress(0)
            YLKeyboardScrub.cancel()
        }
    }

    private func closeChatHistory(animated: Bool = true, markVisibleRead: Bool = true) {
        guard historyDragging || historyReveal > 0.001 else { return }
        historyDragging = false
        settleHistory(open: false, animated: animated, markVisibleRead: markVisibleRead)
    }

    private func markVisibleChatReadIfIdle() {
        guard usesEducation, !educationStore.agentBusy else { return }
        guard let sid = educationStore.agentSessionId,
              let token = auth.session?.token else { return }
        Task { await educationStore.markChatRead(sessionId: sid, token: token) }
    }

    private func selectHistoryChat(_ entry: ChatHistoryEntry) {
        closeModelTray()
        opened.closeAll()
        switch entry.target {
        case .chat(let sessionId):
            selectHistorySession(sessionId)
        case .draft(let id):
            openDraft(id: id)
        case .pending(let sessionId):
            if let sessionId {
                selectHistorySession(sessionId)
            } else {
                YLHaptics.tap()
                if !padLandscape { closeChatHistory(markVisibleRead: false) }
            }
        }
    }

    private func selectHistorySession(_ sessionId: String) {
        YLHaptics.tap()
        let sameThread = sessionId == educationStore.agentSessionId
        if padLandscape {
            if sameThread {
                markVisibleChatReadIfIdle()
            }
        } else {
            closeChatHistory(markVisibleRead: sameThread)
        }
        guard let token = auth.session?.token else { return }
        Task { await educationStore.markChatRead(sessionId: sessionId, token: token) }
        if sameThread {
            return
        }
        bindComposer(toSession: sessionId)
        Task { await openChat(sessionId, token: token) }
    }

    /// The composer is already on `sessionId`. When that chat does not open, it goes
    /// back to the one on screen, because that is where a message would go.
    private func openChat(_ sessionId: String, token: String) async {
        await educationStore.resumePersistedChat(sessionId: sessionId, token: token)
        let open = educationStore.agentSessionId
        guard open != sessionId, activeDraftSessionId == sessionId, !educationStore.thread.isOpeningChat else { return }
        bindComposer(toSession: open)
    }

    /// Unsent new-chat draft: blank thread, composer refilled, files kept on the server.
    private func openDraft(id: String) {
        YLHaptics.tap()
        if !padLandscape {
            closeChatHistory(markVisibleRead: false)
        }
        guard activeDraftId != id, let saved = draftStore.draft(id: id) else { return }
        educationStore.presentBlankChat()
        bindComposer(to: saved)
    }

    /// Point the composer at a thread. `nil` is a blank new chat. Swaps the
    /// visible text only when it belonged to a draft or the target has one.
    private func bindComposer(toSession sessionId: String?, forceClear: Bool = false) {
        let id = sessionId.map(ChatDraft.sessionDraftId)
        let saved = draftStore.draft(id: id)
        let replace = forceClear || activeDraftId != nil || saved != nil
        composerBindingGeneration += 1
        activeDraftId = id
        activeDraftSessionId = sessionId
        restoredDraftBinding = saved == nil ? nil : id
        guard replace else { return }
        applyComposerContent(
            text: saved?.text ?? "",
            attachments: (saved?.files ?? []).map(PendingChatAttachment.init(draftFile:))
        )
    }

    private func bindComposer(to saved: ChatDraft) {
        composerBindingGeneration += 1
        activeDraftId = saved.id
        activeDraftSessionId = saved.sessionId
        restoredDraftBinding = saved.id
        applyComposerContent(
            text: saved.text,
            attachments: saved.files.map(PendingChatAttachment.init(draftFile:))
        )
    }

    private func applyComposerContent(text: String, attachments: [PendingChatAttachment]) {
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction) {
            draft = text
            pendingAttachments = attachments
        }
        if text.isEmpty {
            YLComposerInput.clearFocusedText()
        }
    }

    private func ensureActiveDraftId() -> String {
        if let activeDraftId { return activeDraftId }
        let id = activeDraftSessionId.map(ChatDraft.sessionDraftId) ?? UUID().uuidString
        activeDraftId = id
        restoredDraftBinding = id
        return id
    }

    private func syncDraftText(_ text: String) {
        guard usesEducation else { return }
        let id: String
        if let activeDraftId {
            id = activeDraftId
        } else {
            guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
            id = ensureActiveDraftId()
        }
        if draftStore.draft(id: id)?.text == text { return }
        if text.isEmpty, draftStore.draft(id: id) == nil, pendingAttachments.isEmpty { return }
        draftStore.token = auth.session?.token
        draftStore.setText(text, draftId: id, sessionId: activeDraftSessionId)
        // A restored draft returned above, so this text was typed.
        if !text.isEmpty { educationStore.thread.typingBegan() }
    }

    /// A chat opened before the draft list arrived gets its saved draft once,
    /// and only while the composer is idle and empty.
    private func restoreActiveDraftIfIdle() {
        guard usesEducation, !composerFocused, draft.isEmpty, pendingAttachments.isEmpty else { return }
        guard let id = activeDraftId ?? activeDraftSessionId.map(ChatDraft.sessionDraftId),
              restoredDraftBinding != id,
              let saved = draftStore.draft(id: id),
              saved.hasContent,
              !educationStore.pendingSends.contains(where: { $0.draftId == id })
        else { return }
        bindComposer(to: saved)
    }

    private func addAttachment(_ attachment: PendingChatAttachment) {
        var item = attachment
        let token = auth.session?.token
        let upload = usesEducation && token != nil && !item.data.isEmpty
        item.uploading = upload
        pendingAttachments.append(item)
        guard upload else { return }
        let id = ensureActiveDraftId()
        draftStore.token = token
        let task = draftStore.upload(item, draftId: id, sessionId: activeDraftSessionId)
        let attachmentID = item.id
        Task { @MainActor in
            let file = await task.value
            guard let i = pendingAttachments.firstIndex(where: { $0.id == attachmentID }) else { return }
            pendingAttachments[i].uploading = false
            pendingAttachments[i].serverFileId = file?.id
        }
    }

    private func removeAttachment(_ item: PendingChatAttachment) {
        withAnimation(.spring(response: 0.3, dampingFraction: 0.82)) {
            pendingAttachments.removeAll { $0.id == item.id }
        }
        guard usesEducation, let id = activeDraftId else { return }
        if let fileId = item.serverFileId {
            draftStore.deleteFile(fileId, draftId: id)
        } else if item.uploading {
            draftStore.cancelUpload(item.id)
        }
    }

    /// Entering the Personal Agent (public → personal toggle, cold launch,
    /// sign-in) lands on an empty composer. The website's open chat is not
    /// pulled in. A server session starts on the first send.
    private func startFreshPersonalChat() {
        guard !nav.chatHandoffStartNew else { return }
        if !padLandscape {
            closeChatHistory(animated: false, markVisibleRead: false)
        }
        educationStore.presentBlankChat()
        bindComposer(toSession: nil)
    }

    /// The chat column, narrowed when the landscape history panel leaves less
    /// than 760pt beside it, as it does with the iPad sidebar open. It changes
    /// once when the panel appears or goes, so a history drag never rewraps the
    /// thread on every frame.
    private var chatColumnWidth: CGFloat {
        let full = AdaptiveLayout.chatMaxWidth
        guard historyColumnShift, usesEducation, historyDragging || historyPanelMounted else { return full }
        let panel = Self.historyLeadingInset + historyPanelWidth(max(historyContainerWidth, 1))
        return min(full, max(320, historyContainerWidth - panel))
    }

    /// Horizontal offset that recenters the chat column in the space beside
    /// the landscape history panel. Zero when that column mode is off, and
    /// zero again once the panel has slid fully away.
    private var historyContentShift: CGFloat {
        guard historyColumnShift, usesEducation else { return 0 }
        let width = historyPanelWidth(max(historyContainerWidth, 1))
        let hideTravel = width + Self.historyHideExtra
        let x = (historyReveal - 1) * hideTravel
        let occupied = max(0, Self.historyLeadingInset + width + x)
        return occupied / 2
    }

    private func syncPadLandscape(_ size: CGSize, animated: Bool) {
        guard size.width > 1, size.height > 1 else { return }
        if abs(size.width - historyContainerWidth) > 0.5 {
            historyContainerWidth = size.width
        }
        if abs(size.height - historyContainerHeight) > 0.5 {
            historyContainerHeight = size.height
        }
        let next = AdaptiveLayout.isPad && size.width > size.height
        guard next != padLandscape else { return }
        padLandscape = next
        if next {
            historyColumnShift = true
            guard usesEducation else { return }
            settleHistory(open: true, animated: animated)
        } else if usesEducation && (historyReveal > 0.001 || historyPanelMounted || historyDragging) {
            settleHistory(open: false, animated: animated)
        } else {
            historyColumnShift = false
        }
    }

    private static func foregroundWindowScene() -> UIWindowScene? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        return scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
    }

    private static func initialWindowBounds() -> CGRect {
        guard let scene = foregroundWindowScene() else { return .zero }
        return scene.windows.first(where: \.isKeyWindow)?.bounds ?? scene.screen.bounds
    }

    private static func initialWindowWidth() -> CGFloat {
        initialWindowBounds().width
    }

    private static func windowSafeAreaBottom() -> CGFloat {
        guard let scene = foregroundWindowScene() else { return 0 }
        let window = scene.windows.first(where: \.isKeyWindow) ?? scene.windows.first
        return window?.safeAreaInsets.bottom ?? 0
    }

    /// Landscape iPad only. Phone landscape is still a phone.
    private static func initialPadLandscape() -> Bool {
        guard AdaptiveLayout.isPad, let scene = foregroundWindowScene() else { return false }
        if scene.interfaceOrientation.isLandscape { return true }
        if scene.interfaceOrientation.isPortrait { return false }
        let bounds = initialWindowBounds()
        return bounds.width > bounds.height
    }

    private func composer(focus: FocusState<Bool>.Binding) -> some View {
        ChatComposerBar(
            draft: $draft,
            focus: focus,
            attachments: pendingAttachments,
            agent: usesEducation,
            placeholder: usesEducation ? "Ask your personal agent…" : "Message…",
            isBusy: isBusy,
            isQueueFull: educationStore.isQueueFull,
            isOpeningChat: educationStore.thread.isOpeningChat,
            canAttach: canAttach,
            colorScheme: colorScheme,
            palette: palette,
            onRemoveAttachment: removeAttachment,
            onPhotoLibrary: {
                // Same pipeline as Files (the one attach path that
                // never failed): flip a bool, ChatPhotoPickerHost on
                // the NavigationStack owns the actual presentation.
                showPhotoPicker = true
            },
            onFiles: {
                showFileImporter = true
            },
            onSubmit: { interrupt in
                submitComposer(interrupt: interrupt)
            },
            onFieldFrame: { frame in
                composerFieldGlobalFrame = frame
            }
        )
        .frame(maxWidth: chatColumnWidth)
        .frame(maxWidth: .infinity)
        .offset(x: historyContentShift)
        .animation(historyDragging ? nil : YLEdgeDrawer.spring, value: historyContentShift)
        .modifier(LandscapeHistoryDragModifier(enabled: padLandscape, gesture: historyOpenDragGesture))
        // An opened subagent has a composer of its own. This one keeps its draft.
        .opacity(opened.path.isEmpty ? 1 : 0)
        .animation(.easeOut(duration: 0.2), value: opened.path.isEmpty)
    }

    private func submitComposer(interrupt: Bool = false) {
        guard canSend else { return }
        closeModelTray()
        if usesEducation, !interrupt, educationStore.isQueueFull { return }
        let text = draft
        let files = pendingAttachments
        let sendDraftId = usesEducation ? activeDraftId : nil
        let sendSessionId = activeDraftSessionId
        if let sendDraftId {
            draftStore.beginSend(sendDraftId)
        }
        // Next keystroke opens a fresh draft (s-<sessionId>, or a new UUID).
        activeDraftId = nil
        let binding = composerBindingGeneration
        let account = auth.session?.email
        prepareSendFlight(text: text)
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction) {
            draft = ""
            pendingAttachments = []
        }
        YLComposerInput.clearFocusedText()
        Task { @MainActor in
            if draft.isEmpty {
                YLComposerInput.clearFocusedText()
            }
        }
        let generation = sendFlightGeneration
        Task {
            let ok = await send(text, attachments: files, interrupt: interrupt, draftId: sendDraftId)
            clearPendingSendFlightIfOrphaned(generation: generation)
            guard auth.session?.email == account else { return }
            if let sendDraftId {
                draftStore.endSend(sendDraftId, success: ok)
            }
            if usesEducation, !ok { keepUnsent(text, draftId: sendDraftId, binding: binding) }
            guard usesEducation, binding == composerBindingGeneration else { return }
            if ok {
                adoptSessionAfterSend()
            } else if draft.isEmpty, pendingAttachments.isEmpty {
                let restored = await draftStore.resolveUploads(files)
                guard binding == composerBindingGeneration, draft.isEmpty, pendingAttachments.isEmpty else { return }
                activeDraftId = sendDraftId
                activeDraftSessionId = sendSessionId
                restoredDraftBinding = sendDraftId
                applyComposerContent(text: text, attachments: restored)
            }
        }
    }

    /// A blank-thread send just created a session. Later drafts in this
    /// composer belong to it (`s-<sessionId>`), including text typed mid-send.
    private func adoptSessionAfterSend() {
        guard activeDraftSessionId == nil,
              let sid = educationStore.agentSessionId, !sid.isEmpty
        else { return }
        activeDraftSessionId = sid
        guard let oldId = activeDraftId else { return }
        guard pendingAttachments.isEmpty else { return }
        let newId = ChatDraft.sessionDraftId(sid)
        draftStore.deleteDraft(id: oldId)
        activeDraftId = newId
        restoredDraftBinding = newId
        if !draft.isEmpty {
            draftStore.setText(draft, draftId: newId, sessionId: sid)
        }
    }

    /// A send failed, and its text cannot go back to the composer, because another
    /// chat or newer text is there. Its draft keeps the text. When that draft holds
    /// something newer too, the text gets a row of its own in the history.
    private func keepUnsent(_ text: String, draftId: String?, binding: Int) {
        if binding == composerBindingGeneration, draft.isEmpty, pendingAttachments.isEmpty { return }
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              draftId.flatMap({ draftStore.draft(id: $0) })?.text != text
        else { return }
        draftStore.setText(text, draftId: UUID().uuidString, sessionId: nil)
    }

    /// The chat shows a message whose send was called failed. Its text is still in
    /// the composer or in the chat's draft.
    private func clearLateSend(_ sent: AgentThreadController.LateSend) {
        let own = activeDraftSessionId == nil || activeDraftSessionId == sent.sessionId
        guard usesEducation, own, pendingAttachments.map(\.name) == sent.files,
              draft.trimmingCharacters(in: .whitespacesAndNewlines) == sent.text
        else { return }
        let id = activeDraftId
        activeDraftId = nil
        activeDraftSessionId = sent.sessionId
        applyComposerContent(text: "", attachments: [])
        if let id { draftStore.deleteDraft(id: id) }
    }

    private func prepareSendFlight(text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        sendFlightGeneration += 1
        let generation = sendFlightGeneration
        if sendFlight != nil {
            finishSendFlight()
        }
        guard !reduceMotion,
              !trimmed.isEmpty,
              padLandscape || historyReveal < 0.5,
              composerFieldGlobalFrame.width > 1,
              composerFieldGlobalFrame.height > 1
        else { return }
        pendingSendFlights.append(
            ChatSendFlightPending(
                generation: generation,
                origin: composerFieldGlobalFrame
            )
        )
    }

    private func bindSendFlightIfNeeded() {
        guard !pendingSendFlights.isEmpty else { return }
        guard let last = messages.last, last.role == "user" else { return }
        let pending = pendingSendFlights.removeFirst()
        if sendFlight != nil {
            finishSendFlight()
        }
        sendFlight = ChatSendFlightState(
            generation: pending.generation,
            messageID: last.id,
            text: last.content,
            origin: pending.origin,
            dest: nil,
            progress: 0
        )
        scheduleSendFlightTimeout(generation: pending.generation)
    }

    private func updateSendFlightDest(_ frame: CGRect) {
        guard sendFlight != nil, frame.width > 1, frame.height > 1 else { return }
        let first = sendFlight?.dest == nil
        if sendFlight?.dest != frame {
            var transaction = Transaction()
            transaction.disablesAnimations = true
            withTransaction(transaction) {
                sendFlight?.dest = frame
            }
        }
        if first {
            Task { @MainActor in
                launchSendFlight()
            }
        }
    }

    private func launchSendFlight() {
        guard sendFlight?.dest != nil, sendFlight?.progress == 0 else { return }
        withAnimation(ChatSendFlightMotion.spring) {
            sendFlight?.progress = 1
        } completion: {
            finishSendFlight()
        }
    }

    private func finishSendFlight() {
        sendFlight = nil
    }

    private func clearPendingSendFlightIfOrphaned(generation: Int) {
        pendingSendFlights.removeAll { $0.generation == generation }
    }

    private func scheduleSendFlightTimeout(generation: Int) {
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: ChatSendFlightMotion.timeoutNanoseconds)
            guard sendFlight?.generation == generation else { return }
            finishSendFlight()
        }
    }

    private func applyDefaultBackendIfNeeded() {
        guard !didChooseBackend else { return }
        didChooseBackend = true
        backend = auth.hasFullAccess ? .educationAgent : .publicChat
        if backend == .educationAgent {
            // Cold launch / sign-in: opening the Personal Agent starts fresh.
            // A warm app never re-enters here (didChooseBackend stays true),
            // so returning to a running app picks up where it left off.
            startFreshPersonalChat()
        }
    }

    private func consumeChatHandoff() {
        nav.consumePendingNewChatIfNeeded()
        let files = nav.chatHandoffAttachments
        let preferPersonal = nav.chatHandoffPreferPersonalAgent
        let startNew = nav.chatHandoffStartNew
        let resumeSid = nav.chatHandoffSessionId
        let openExisting = nav.chatHandoffOpenExisting
        guard preferPersonal || startNew || openExisting || resumeSid != nil || !files.isEmpty else { return }
        opened.closeAll()
        if preferPersonal {
            didChooseBackend = true
            if backend != .educationAgent {
                withAnimation(.spring(response: 0.35, dampingFraction: 0.82)) {
                    backend = .educationAgent
                }
            }
        }
        let token = auth.session?.token ?? AppGroupStore.token
        let fullAccess = auth.hasFullAccess || AppGroupStore.hasFullAccess
        if let resumeSid, !resumeSid.isEmpty {
            guard fullAccess, let token, !token.isEmpty else { return }
            if !padLandscape {
                closeChatHistory(animated: false, markVisibleRead: false)
            }
            nav.chatHandoffAttachments = []
            nav.chatHandoffPreferPersonalAgent = false
            nav.chatHandoffStartNew = false
            nav.chatHandoffOpenExisting = false
            nav.chatHandoffSessionId = nil
            if resumeSid != educationStore.agentSessionId {
                bindComposer(toSession: resumeSid)
            }
            Task { await openChat(resumeSid, token: token) }
            return
        }
        if openExisting {
            nav.chatHandoffAttachments = []
            nav.chatHandoffPreferPersonalAgent = false
            nav.chatHandoffStartNew = false
            nav.chatHandoffOpenExisting = false
            nav.chatHandoffSessionId = nil
            return
        }
        if startNew {
            if !padLandscape {
                closeChatHistory(animated: false, markVisibleRead: false)
            }
            bindComposer(toSession: nil, forceClear: true)
            let fullAccess = auth.hasFullAccess || AppGroupStore.hasFullAccess
            if fullAccess {
                educationStore.presentBlankChat()
                nav.chatHandoffAttachments = []
                nav.chatHandoffPreferPersonalAgent = false
                nav.chatHandoffStartNew = false
                return
            }
            if auth.session == nil, AppGroupStore.token != nil {
                return
            }
            visitorStore.messages = []
        } else {
            for att in files {
                guard pendingAttachments.count < 16 else { break }
                if pendingAttachments.contains(where: { $0.name == att.name && $0.data == att.data }) {
                    continue
                }
                addAttachment(att)
            }
        }
        nav.chatHandoffAttachments = []
        nav.chatHandoffPreferPersonalAgent = false
        nav.chatHandoffStartNew = false
        nav.chatHandoffOpenExisting = false
        nav.chatHandoffSessionId = nil
    }

    private func toggleBackend() {
        let next: ChatBackend = backend == .educationAgent ? .publicChat : .educationAgent
        didChooseBackend = true
        if next == .educationAgent, auth.hasFullAccess {
            startFreshPersonalChat()
        }
        withAnimation(.spring(response: 0.35, dampingFraction: 0.82)) {
            backend = next
        }
    }

    /// False when the turn did not reach the server (the caller restores the composer).
    private func send(
        _ text: String,
        attachments: [PendingChatAttachment] = [],
        interrupt: Bool = false,
        draftId: String? = nil
    ) async -> Bool {
        if usesEducation {
            guard let token = auth.session?.token else { return false }
            guard let ticket = educationStore.stageAgentSend(
                text,
                attachments: attachments,
                interrupt: interrupt,
                draftId: draftId
            ) else { return false }
            // Prefetch schedule tree so nowContext stays warm; server still
            // recomputes active class on every agent turn.
            await educationStore.ensureTree(token: token)
            // Match web: education tab open screen is the default edit target.
            // Schedule "in class now" still comes from server-side nowContext.
            return await educationStore.deliverAgentSend(ticket, uiContext: agentUiContext(), token: token)
        } else {
            await visitorStore.send(text)
            return true
        }
    }

    private func ingestPickerResults(_ results: [PHPickerResult]) async {
        await ChatAttachmentIngest.photos(results, current: { pendingAttachments }, add: addAttachment)
    }

    private func ingestFileURLs(_ urls: [URL]) async {
        await ChatAttachmentIngest.files(urls, current: { pendingAttachments }, add: addAttachment)
    }
}

/// Limits hit testing to the visible history strip on iPad landscape.
/// Portrait and iPhone leave the view's own shape alone.
private struct HistoryColumnHitShape: ViewModifier {
    var enabled: Bool
    var width: CGFloat
    var height: CGFloat

    func body(content: Content) -> some View {
        if enabled {
            content.contentShape(Path(CGRect(x: 0, y: 0, width: max(0, width), height: height)))
        } else {
            content
        }
    }
}

/// Composer lives outside the scroll view, so landscape needs the same
/// sideways drag on the field. Phone and portrait keep the overlay catcher.
private struct LandscapeHistoryDragModifier<G: Gesture>: ViewModifier {
    var enabled: Bool
    var gesture: G

    func body(content: Content) -> some View {
        if enabled {
            content.simultaneousGesture(gesture)
        } else {
            content
        }
    }
}

/// Global-space frames of chrome (bubbles / widgets) a history-open swipe must
/// not start on. Plain class so per-frame writes never invalidate SwiftUI —
/// the old PreferenceKey version re-reduced every visible frame while
/// scrolling ("Bound preference tried to update multiple times per frame").
private final class ChatHistorySwipeBlocks {
    var frames: [UUID: CGRect] = [:]
}

private struct ChatHistorySwipeBlocksEnvironmentKey: EnvironmentKey {
    static let defaultValue: ChatHistorySwipeBlocks? = nil
}

private extension EnvironmentValues {
    var chatHistorySwipeBlocks: ChatHistorySwipeBlocks? {
        get { self[ChatHistorySwipeBlocksEnvironmentKey.self] }
        set { self[ChatHistorySwipeBlocksEnvironmentKey.self] = newValue }
    }
}

private struct ChatHistorySwipeBlockModifier: ViewModifier {
    @Environment(\.chatHistorySwipeBlocks) private var blocks
    @State private var blockID = UUID()

    func body(content: Content) -> some View {
        content
            .onGeometryChange(for: CGRect.self) { proxy in
                proxy.frame(in: .global)
            } action: { frame in
                blocks?.frames[blockID] = frame
            }
            .onDisappear {
                blocks?.frames.removeValue(forKey: blockID)
            }
    }
}

extension View {
    /// Frames are tracked unconditionally; whether a swipe may start on chrome
    /// is decided at drag start (same `usesEducation` / reveal / focus gates
    /// the old per-view `enabled` flag encoded).
    func chatHistorySwipeBlock() -> some View {
        modifier(ChatHistorySwipeBlockModifier())
    }
}

private struct ChatEmptyState: View, Equatable {
    let colorScheme: ColorScheme

    var body: some View {
        Text("Ask about Yan’s work, math, ExampleCo, or school.")
        .font(.headline)
        .foregroundStyle(YLTheme.fg(colorScheme))
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .contentShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        .ylGlassRounded(cornerRadius: 18, interactive: true)
        .chatHistorySwipeBlock()
    }
}

/// iOS 26 toolbar already draws one glass circle — don't nest another.
private struct BackendToggleChrome: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 26, *) {
            content
        } else {
            content.glassCircle(interactive: true)
        }
    }
}

/// Holds the middle of the bar for the model button, which is drawn over it.
private struct ModelTitleSlot: View {
    let report: (CGRect) -> Void
    @State private var probe = UIView()
    @State private var settle: Task<Void, Never>?

    var body: some View {
        Color.clear
            .frame(width: 120, height: 36)
            .background(Probe(view: probe))
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { frame in
                report(frame)
                // The bar can still be moving, and the end of that is not always reported.
                settle?.cancel()
                settle = Task {
                    try? await Task.sleep(for: .milliseconds(500))
                    guard !Task.isCancelled, probe.window != nil else { return }
                    report(probe.convert(probe.bounds, to: nil))
                }
            }
            .accessibilityHidden(true)
    }

    private struct Probe: UIViewRepresentable {
        let view: UIView

        func makeUIView(context: Context) -> UIView { view }
        func updateUIView(_ uiView: UIView, context: Context) {}
    }
}
