import SwiftUI

/// Fills the agent panel body (the flare is not part of this frame) with the
/// Write chat: the Chat tab's bubbles, working orb, and composer on the Home
/// background the shell paints. The Write history drawer slides over it from
/// the right as `context.historyProgress` goes to 1. The shell owns the swipes.
struct WritePanelSlot: View {
    let context: WriteSlotContext

    @EnvironmentObject private var auth: AuthStore
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @StateObject private var thread = AgentThreadController(
        base: "api/home",
        workspace: "write",
        origin: "write"
    )
    @ObservedObject private var agentHandoff = WriteAgentHandoff.shared
    @State private var historyMemo = ChatHistoryMemo()
    @State private var draft = ""
    @State private var pendingAttachments: [PendingChatAttachment] = []
    @State private var composerFocused = false
    @State private var showFileImporter = false
    @State private var showPhotoPicker = false
    @State private var chatFilePreview: ChatOpenedFile?
    @State private var chatRowsMemo = ChatRowsMemo()
    @State private var composerFieldGlobalFrame: CGRect = .zero
    @State private var pendingSendFlights: [ChatSendFlightPending] = []
    @State private var sendFlight: ChatSendFlightState?
    @State private var sendFlightGeneration = 0

    /// The panel is about as wide as an iPhone, so the thread uses the
    /// Chat tab's compact metrics.
    private static let isWide = false
    private static let pagePadding: CGFloat = 16
    private static let scrollEndID = "write-chat-scroll-end"
    private static let palette: YLPalette = .standard
    private static let drawerInset: CGFloat = 8

    private var rows: [ChatRow] {
        chatRowsMemo.rows(
            messages: thread.messages,
            isBusy: thread.busy,
            usesEducation: true,
            workingLabel: thread.workingLabel
        )
    }

    private var queuedAnimationSignature: Int {
        var hash = 5381
        for msg in thread.messages {
            hash = ((hash << 5) &+ hash) &+ (msg.queued ? 1 : 0) &+ (msg.pending ? 2 : 0)
        }
        return hash
    }

    private var historySections: [ChatHistorySection] {
        historyMemo.sections(
            chats: thread.chatHistory,
            drafts: [],
            pending: thread.pendingSends
        )
    }

    var body: some View {
        ZStack(alignment: .topLeading) {
            transcript
                .ylKeyboardAccessory {
                    YLHostedFocus(isFocused: $composerFocused) { focus in
                        composer(focus: focus)
                    }
                }
                .ignoresSafeArea()

            historyDrawer
        }
        .frame(width: context.size.width, height: context.size.height, alignment: .topLeading)
        .overlay {
            if let flight = sendFlight {
                ChatSendFlightOverlay(flight: flight, colorScheme: colorScheme)
                    .ignoresSafeArea()
            }
        }
        .environment(\.ylPalette, Self.palette)
        .ylBusyHaptics(thread.busy)
        .task(id: auth.session?.token) {
            guard let token = auth.session?.token else { return }
            thread.setAccountEmail(auth.session?.email)
            await thread.resumeAgentChat(email: auth.session?.email, token: token)
            if let sid = agentHandoff.ticket?.sessionId, sid != thread.sessionId {
                await thread.resumePersistedChat(sessionId: sid, token: token)
            }
            #if DEBUG
            // `-YLWriteChat <sessionId>` opens that chat at launch for screenshots.
            if let sid = UserDefaults.standard.string(forKey: "YLWriteChat"), !sid.isEmpty,
               sid != thread.sessionId {
                await thread.resumePersistedChat(sessionId: sid, token: token)
            }
            #endif
            await thread.loadChatList(token: token)
            publishVisibleChat()
            await thread.runLiveUpdates(token: token)
        }
        .onChange(of: scenePhase) { _, phase in
            guard phase == .active, let token = auth.session?.token else { return }
            // The safety reads stop in the background.
            thread.followEvents(true)
            Task {
                await thread.resumeAgentChat(email: auth.session?.email, token: token)
                await thread.loadChatList(token: token)
            }
        }
        .onChange(of: auth.session?.email) { old, _ in
            guard old != nil else { return }
            draft = ""
            pendingAttachments = []
        }
        .onChange(of: context.historyProgress > 0.001) { _, showing in
            guard showing, let token = auth.session?.token else { return }
            composerFocused = false
            Task { await thread.loadChatList(token: token) }
        }
        .onChange(of: context.isPanelOpen) { _, open in
            if !open { composerFocused = false }
            agentHandoff.noteVisibleChat(panelOpen: open, sessionId: thread.sessionId)
        }
        .onReceive(thread.lateSends) { sent in
            guard draft.trimmingCharacters(in: .whitespacesAndNewlines) == sent.text,
                  pendingAttachments.map(\.name) == sent.files
            else { return }
            draft = ""
            pendingAttachments = []
        }
        .onChange(of: draft) { _, text in
            if !text.isEmpty { thread.typingBegan() }
        }
        .onChange(of: thread.sessionId) { _, _ in
            publishVisibleChat()
        }
        .onChange(of: agentHandoff.ticket) { _, ticket in
            guard let ticket, let token = auth.session?.token else { return }
            Task { await thread.resumePersistedChat(sessionId: ticket.sessionId, token: token) }
        }
        .sheet(item: $chatFilePreview) { item in
            EducationQuickLookPreview(url: item.url)
                .ignoresSafeArea()
        }
        .fileImporter(
            isPresented: $showFileImporter,
            allowedContentTypes: [.item, .image, .pdf, .data],
            allowsMultipleSelection: true
        ) { result in
            if case .success(let urls) = result {
                Task {
                    await ChatAttachmentIngest.files(urls, current: { pendingAttachments }, add: addAttachment)
                }
            }
        }
        .background {
            ChatPhotoPickerHost(
                isPresented: $showPhotoPicker,
                maxSelection: max(1, 16 - pendingAttachments.count)
            ) { results in
                Task {
                    await ChatAttachmentIngest.photos(results, current: { pendingAttachments }, add: addAttachment)
                }
            }
            .allowsHitTesting(false)
        }
    }

    // MARK: Transcript

    private var transcript: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(spacing: 0) {
                    LazyVStack(alignment: .leading, spacing: 12) {
                        ForEach(rows) { row in
                            switch row {
                            case .message(let msg):
                                bubbleRow(msg: msg, flying: sendFlight?.messageID == msg.id)
                                    .id(msg.id)
                            case .working(let label):
                                ChatOrbBubble(label: label, isWide: Self.isWide)
                                    .equatable()
                                    .id("working-indicator")
                            }
                        }
                    }
                    .padding(.horizontal, Self.pagePadding)
                    .padding(.top, context.headerRowTop)
                    .padding(.bottom, 64)
                    .animation(.spring(response: 0.38, dampingFraction: 0.86), value: thread.busy)
                    .animation(.spring(response: 0.38, dampingFraction: 0.86), value: thread.workingLabel)
                    .animation(.spring(response: 0.38, dampingFraction: 0.86), value: queuedAnimationSignature)

                    Color.clear
                        .frame(height: 1)
                        .id(Self.scrollEndID)
                        .accessibilityHidden(true)
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: thread.messages.count) { _, _ in
                bindSendFlightIfNeeded()
                if let id = sendFlight?.messageID, !thread.messages.contains(where: { $0.id == id }) {
                    finishSendFlight()
                }
                scrollToEnd(proxy)
            }
            .onChange(of: thread.busy) { wasBusy, busy in
                scrollToEnd(proxy)
                if wasBusy, !busy, let sid = thread.sessionId {
                    context.agentTurnEnded(sid)
                }
                guard wasBusy, !busy, !context.isHistoryOpen,
                      let sid = thread.sessionId, let token = auth.session?.token else { return }
                Task { await thread.markChatRead(sessionId: sid, token: token) }
            }
            .onChange(of: thread.queuedMessageCount) { _, _ in
                scrollToEnd(proxy)
            }
            .onChange(of: thread.sessionId) { _, _ in
                scrollToEnd(proxy, animated: false)
            }
        }
    }

    private func bubbleRow(msg: ChatMessage, flying: Bool) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            ChatBubbleView(
                msg: msg,
                usesEducation: true,
                isWide: Self.isWide,
                chatPagePadding: Self.pagePadding,
                colorScheme: colorScheme,
                palette: Self.palette,
                reportsBubbleFrame: flying,
                onInterruptQueued: {
                    let id = msg.id
                    guard let token = auth.session?.token else { return }
                    Task { await thread.interruptQueued(messageID: id, token: token) }
                },
                onOpenFile: { file in
                    Task { await openSentFile(file) }
                },
                onBubbleFrame: { frame in
                    updateSendFlightDest(frame)
                }
            )
            .equatable()
            if let resume = msg.resume {
                ChatResumeButton(store: thread.modelStore, resume: resume, palette: Self.palette) {
                    guard let token = auth.session?.token else { return }
                    await thread.resumeReply(resume.id, uiContext: writeUiContext(), token: token)
                }
                .id(resume.id)
            }
        }
        .opacity(flying ? 0 : 1)
        .animation(nil, value: flying)
    }

    private func scrollToEnd(_ proxy: ScrollViewProxy, animated: Bool = true) {
        guard animated else {
            proxy.scrollTo(Self.scrollEndID, anchor: .bottom)
            return
        }
        withAnimation(.spring(response: 0.38, dampingFraction: 0.86)) {
            proxy.scrollTo(Self.scrollEndID, anchor: .bottom)
        }
    }

    private func openSentFile(_ file: ChatMessageFile) async {
        if let data = file.localData, !data.isEmpty {
            let folder = FileManager.default.temporaryDirectory
                .appendingPathComponent("chat-files", isDirectory: true)
                .appendingPathComponent(UUID().uuidString, isDirectory: true)
            let name = URL(fileURLWithPath: file.name).lastPathComponent
            let dest = folder.appendingPathComponent(name.isEmpty ? "file" : name)
            guard (try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)) != nil,
                  (try? data.write(to: dest, options: .atomic)) != nil
            else { return }
            chatFilePreview = ChatOpenedFile(url: dest)
            return
        }
        guard let token = auth.session?.token, let sid = thread.sessionId else { return }
        if let url = try? await thread.downloadChatFile(sessionId: sid, name: file.name, token: token) {
            chatFilePreview = ChatOpenedFile(url: url)
        }
    }

    // MARK: Composer

    private func composer(focus: FocusState<Bool>.Binding) -> some View {
        ChatComposerBar(
            draft: $draft,
            focus: focus,
            attachments: pendingAttachments,
            agent: true,
            placeholder: "Ask your personal agent…",
            isBusy: thread.busy,
            isQueueFull: thread.isQueueFull,
            isOpeningChat: thread.isOpeningChat,
            canAttach: pendingAttachments.count < 16,
            colorScheme: colorScheme,
            palette: Self.palette,
            onRemoveAttachment: { item in
                withAnimation(.spring(response: 0.3, dampingFraction: 0.82)) {
                    pendingAttachments.removeAll { $0.id == item.id }
                }
            },
            onPhotoLibrary: { showPhotoPicker = true },
            onFiles: { showFileImporter = true },
            onSubmit: { interrupt in submit(interrupt: interrupt) },
            onFieldFrame: { frame in composerFieldGlobalFrame = frame }
        )
        // The composer has its own hosting controller, and the Write tab's
        // controller is pinned to the canvas's status bar style.
        .environment(\.colorScheme, colorScheme)
        // It also sits above the history drawer, so it fades out as the drawer comes in.
        .opacity(1 - min(1, max(0, context.historyProgress)))
        .allowsHitTesting(!context.isHistoryOpen)
    }

    private func addAttachment(_ attachment: PendingChatAttachment) {
        pendingAttachments.append(attachment)
    }

    private func submit(interrupt: Bool) {
        let text = draft
        let files = pendingAttachments
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !files.isEmpty else { return }
        if !interrupt, thread.isQueueFull { return }
        guard let token = auth.session?.token,
              let ticket = thread.stageAgentSend(text, attachments: files, interrupt: interrupt)
        else { return }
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
        let ui = writeUiContext()
        Task {
            let ok = await thread.deliverAgentSend(ticket, uiContext: ui, token: token)
            pendingSendFlights.removeAll { $0.generation == generation }
            guard auth.session?.email == account else { return }
            if !ok {
                draft = draft.isEmpty ? text : "\(text)\n\n\(draft)"
                pendingAttachments = files + pendingAttachments
            }
            await thread.loadChatList(token: token)
        }
    }

    private func writeUiContext() -> AgentUiContext {
        var ui = AgentUiContext(client: "ios", view: "write", title: context.page?.title ?? "Write")
        let pageId = context.page?.id.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !pageId.isEmpty { ui.writePage = pageId }
        return ui
    }

    // MARK: Send flight (same motion as the Chat tab)

    private func prepareSendFlight(text: String) {
        sendFlightGeneration += 1
        if sendFlight != nil { finishSendFlight() }
        guard !reduceMotion,
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !context.isHistoryOpen,
              composerFieldGlobalFrame.width > 1,
              composerFieldGlobalFrame.height > 1
        else { return }
        pendingSendFlights.append(
            ChatSendFlightPending(generation: sendFlightGeneration, origin: composerFieldGlobalFrame)
        )
    }

    private func bindSendFlightIfNeeded() {
        guard !pendingSendFlights.isEmpty,
              let last = thread.messages.last, last.role == "user"
        else { return }
        let pending = pendingSendFlights.removeFirst()
        if sendFlight != nil { finishSendFlight() }
        sendFlight = ChatSendFlightState(
            generation: pending.generation,
            messageID: last.id,
            text: last.content,
            origin: pending.origin,
            dest: nil,
            progress: 0
        )
        let generation = pending.generation
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: ChatSendFlightMotion.timeoutNanoseconds)
            if sendFlight?.generation == generation { finishSendFlight() }
        }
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
        guard first else { return }
        Task { @MainActor in
            guard sendFlight?.dest != nil, sendFlight?.progress == 0 else { return }
            withAnimation(ChatSendFlightMotion.spring) {
                sendFlight?.progress = 1
            } completion: {
                finishSendFlight()
            }
        }
    }

    private func finishSendFlight() {
        sendFlight = nil
    }

    // MARK: History

    /// Same rows and glass as the Chat history list, over the chat, inset
    /// 8 pt from the panel body and the screen edges.
    private var historyDrawer: some View {
        let progress = context.historyProgress
        let inset = Self.drawerInset
        let width = max(0, context.size.width - inset * 2)
        let top = context.headerRowTop
        return ChatHistoryPanel(
            sections: historySections,
            isLoading: thread.chatHistoryLoading,
            width: width,
            emptyText: nil,
            onSelect: selectHistoryEntry
        )
        .frame(height: max(0, context.size.height - top - inset))
        .padding(.leading, inset)
        .padding(.top, top)
        .offset(x: (1 - progress) * (context.size.width + inset * 2))
        .opacity(progress > 0.001 ? 1 : 0)
        .allowsHitTesting(context.isHistoryOpen)
        .accessibilityHidden(!context.isHistoryOpen)
    }

    /// The shell reads this when Ask agent runs. A closed panel clears it,
    /// so the selected chat is not reused after a swipe hides the panel.
    private func publishVisibleChat() {
        agentHandoff.noteVisibleChat(panelOpen: context.isPanelOpen, sessionId: thread.sessionId)
    }

    private func selectHistoryEntry(_ entry: ChatHistoryEntry) {
        YLHaptics.tap()
        context.closeHistory()
        let sessionId: String?
        switch entry.target {
        case .chat(let sid): sessionId = sid
        case .pending(let sid): sessionId = sid
        case .draft: sessionId = nil
        }
        guard let sessionId, let token = auth.session?.token else { return }
        Task { await thread.markChatRead(sessionId: sessionId, token: token) }
        guard sessionId != thread.sessionId else { return }
        Task { await thread.resumePersistedChat(sessionId: sessionId, token: token) }
    }
}
