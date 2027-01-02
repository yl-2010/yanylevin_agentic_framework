import SwiftUI

/// One agent thread: bubbles, working boxes, and a composer. The Write panel and an
/// opened subagent use it. The owner loads the thread and follows its events.
struct AgentThreadPane: View {
    @ObservedObject var thread: AgentThreadController
    @Binding var draft: String
    @Binding var composerFocused: Bool
    var placeholder = "Ask your personal agent…"
    var isWide = false
    var topPadding: CGFloat = 16
    var columnWidth: CGFloat = .infinity
    /// Moves the column to the middle of the space beside the history list.
    var contentShift: CGFloat = 0
    /// Below a half the composer takes no touches. Only the thread on screen shows one.
    var composerOpacity: Double = 1
    let uiContext: () -> AgentUiContext
    let onOpenSubagent: (SubagentRef) -> Void
    /// The main agent of this thread ended a turn.
    var onTurnEnded: (String) -> Void = { _ in }

    @EnvironmentObject private var auth: AuthStore
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.ylPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var pendingAttachments: [PendingChatAttachment] = []
    @State private var showFileImporter = false
    @State private var showPhotoPicker = false
    @State private var chatFilePreview: ChatOpenedFile?
    @State private var chatRowsMemo = ChatRowsMemo()
    @State private var composerFieldGlobalFrame: CGRect = .zero
    @State private var pendingSendFlights: [ChatSendFlightPending] = []
    @State private var sendFlight: ChatSendFlightState?
    @State private var sendFlightGeneration = 0

    private static let scrollEndID = "thread-scroll-end"
    private var pagePadding: CGFloat { isWide ? 24 : 16 }

    private var rows: [ChatRow] {
        chatRowsMemo.rows(
            messages: thread.messages,
            isBusy: thread.busy,
            usesEducation: true,
            workingLabel: thread.workingLabel,
            subagents: thread.subagents
        )
    }

    private var queuedAnimationSignature: Int {
        var hash = 5381
        for msg in thread.messages {
            hash = ((hash << 5) &+ hash) &+ (msg.queued ? 1 : 0) &+ (msg.pending ? 2 : 0)
        }
        return hash
    }

    var body: some View {
        transcript
            .ylKeyboardAccessory(isActive: composerOpacity > 0.5) {
                YLHostedFocus(isFocused: $composerFocused) { focus in
                    composer(focus: focus)
                }
            }
            .overlay {
                if let flight = sendFlight {
                    ChatSendFlightOverlay(flight: flight, colorScheme: colorScheme)
                        .ignoresSafeArea()
                }
            }
            .onChange(of: auth.session?.email) { old, _ in
                guard old != nil else { return }
                draft = ""
                pendingAttachments = []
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
                            case .ended(_, let subagents):
                                boxes(nil, subagents)
                            case .working(let label, let subagents):
                                boxes(label, subagents)
                                    .id("working-indicator")
                            }
                        }
                    }
                    .padding(.horizontal, pagePadding)
                    .padding(.top, topPadding)
                    .padding(.bottom, isWide ? 72 : 64)
                    .adaptiveReadableWidth(columnWidth)
                    .animation(.spring(response: 0.38, dampingFraction: 0.86), value: thread.busy)
                    .animation(.spring(response: 0.38, dampingFraction: 0.86), value: thread.workingLabel)
                    .animation(.spring(response: 0.38, dampingFraction: 0.86), value: queuedAnimationSignature)
                    .animation(.spring(response: 0.38, dampingFraction: 0.86), value: thread.subagents.map(\.sessionId))
                    .offset(x: contentShift)
                    .animation(YLEdgeDrawer.spring, value: contentShift)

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
                if wasBusy, !busy, let sid = thread.sessionId { onTurnEnded(sid) }
            }
            .onChange(of: thread.queuedMessageCount) { _, _ in
                scrollToEnd(proxy)
            }
            .onChange(of: thread.subagents.isEmpty) { _, _ in
                scrollToEnd(proxy)
            }
            .onChange(of: thread.sessionId) { _, _ in
                scrollToEnd(proxy, animated: false)
            }
        }
    }

    private func boxes(_ mainLabel: String?, _ subagents: [SubagentBoxItem]) -> some View {
        ChatWorkingRow(
            mainLabel: mainLabel,
            subagents: subagents,
            pagePadding: pagePadding,
            onOpen: openSubagent
        )
        .equatable()
    }

    private func bubbleRow(msg: ChatMessage, flying: Bool) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            ChatBubbleView(
                msg: msg,
                usesEducation: true,
                isWide: isWide,
                chatPagePadding: pagePadding,
                colorScheme: colorScheme,
                palette: palette,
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
                ChatResumeButton(store: thread.modelStore, resume: resume, palette: palette) {
                    guard let token = auth.session?.token else { return }
                    await thread.resumeReply(resume.id, uiContext: uiContext(), token: token)
                }
                .id(resume.id)
            }
            if let block = msg.blocked {
                ChatChoiceButtons(store: thread.modelStore, block: block, palette: palette) { choice in
                    guard let token = auth.session?.token else { return }
                    await thread.resumeReply(block.id, answer: choice, uiContext: uiContext(), token: token)
                }
                .id(block.id)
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
            placeholder: placeholder,
            isBusy: thread.busy,
            isQueueFull: thread.isQueueFull,
            isOpeningChat: thread.isOpeningChat,
            canAttach: pendingAttachments.count < 16,
            colorScheme: colorScheme,
            palette: palette,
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
        .frame(maxWidth: columnWidth)
        .frame(maxWidth: .infinity)
        .offset(x: contentShift)
        .animation(YLEdgeDrawer.spring, value: contentShift)
        // The composer has its own hosting controller, and the Write tab's
        // controller is pinned to the canvas's status bar style.
        .environment(\.colorScheme, colorScheme)
        .opacity(composerOpacity)
    }

    private func openSubagent(_ ref: SubagentRef) {
        composerFocused = false
        onOpenSubagent(ref)
    }

    private func addAttachment(_ attachment: PendingChatAttachment) {
        pendingAttachments.append(attachment)
    }

    private func submit(interrupt: Bool) {
        if thread.modelStore.trayOpen { thread.modelStore.trayOpen = false }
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
        let ui = uiContext()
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

    // MARK: Send flight (same motion as the Chat tab)

    private func prepareSendFlight(text: String) {
        sendFlightGeneration += 1
        if sendFlight != nil { finishSendFlight() }
        guard !reduceMotion,
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              composerOpacity > 0.5,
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
}
