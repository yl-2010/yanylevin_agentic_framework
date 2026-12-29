import SwiftUI

/// Fills the agent panel body (the flare is not part of this frame) with the
/// Write chat: the Chat tab's bubbles, working orb, and composer on the Home
/// background the shell paints. The Write history drawer slides over it from
/// the right as `context.historyProgress` goes to 1. The shell owns the swipes.
struct WritePanelSlot: View {
    let context: WriteSlotContext

    @EnvironmentObject private var auth: AuthStore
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
    @State private var composerFocused = false
    /// Subagents opened over the chat, the one on screen last.
    @State private var subagentPath: [SubagentRef] = []

    private static let palette: YLPalette = .standard
    private static let drawerInset: CGFloat = 8

    private var historySections: [ChatHistorySection] {
        historyMemo.sections(
            chats: thread.chatHistory,
            drafts: [],
            pending: thread.pendingSends
        )
    }

    var body: some View {
        ZStack(alignment: .topLeading) {
            AgentThreadPane(
                thread: thread,
                draft: $draft,
                composerFocused: $composerFocused,
                topPadding: context.headerRowTop,
                composerOpacity: subagentPath.isEmpty ? composerOpacity : 0,
                uiContext: writeUiContext,
                onOpenSubagent: openSubagent,
                onTurnEnded: turnEnded
            )
            .writePaneSafeArea(context)
            .opacity(subagentPath.isEmpty ? 1 : 0)
            .allowsHitTesting(subagentPath.isEmpty)
            .accessibilityHidden(!subagentPath.isEmpty)

            if let ref = subagentPath.last {
                subagentPane(ref)
                    .id(ref)
                    .transition(reduceMotion ? .opacity : .move(edge: .trailing).combined(with: .opacity))
            }

            historyDrawer
        }
        .frame(width: context.size.width, height: context.size.height, alignment: .topLeading)
        .environment(\.ylPalette, Self.palette)
        .ylBusyHaptics(thread.busy && subagentPath.isEmpty)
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
        .onChange(of: context.historyProgress > 0.001) { _, showing in
            guard showing, let token = auth.session?.token else { return }
            composerFocused = false
            Task { await thread.loadChatList(token: token) }
        }
        .onChange(of: context.isPanelOpen) { _, open in
            if !open { composerFocused = false }
            agentHandoff.noteVisibleChat(panelOpen: open, sessionId: thread.sessionId)
        }
        .onChange(of: thread.sessionId) { _, _ in
            subagentPath = []
            publishVisibleChat()
        }
        .onChange(of: agentHandoff.ticket) { _, ticket in
            guard let ticket, let token = auth.session?.token else { return }
            subagentPath = []
            Task { await thread.resumePersistedChat(sessionId: ticket.sessionId, token: token) }
        }
    }

    // MARK: Subagents

    /// The composers sit above the history drawer, so they fade out as it comes in.
    /// So does the header of an opened subagent.
    private var composerOpacity: Double {
        1 - min(1, max(0, context.historyProgress))
    }

    private func subagentPane(_ ref: SubagentRef) -> some View {
        SubagentThreadView(
            ref: ref,
            base: thread.base,
            headerTop: context.headerRowTop,
            composerOpacity: composerOpacity,
            isOnScreen: context.isPanelOpen && !context.isHistoryOpen,
            uiContext: writeUiContext,
            onOpenSubagent: openSubagent,
            onGone: closeSubagent
        )
        .writePaneSafeArea(context)
        .overlay(alignment: .topLeading) {
            Button {
                YLHaptics.medium()
                closeSubagent()
            } label: {
                Image(systemName: "chevron.left")
                    .font(.system(size: 17, weight: .semibold))
                    .ylSizedGlassCircle(side: 44)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Back")
            .padding(.leading, 16)
            .padding(.top, context.headerRowTop)
            .opacity(composerOpacity)
        }
    }

    private func openSubagent(_ ref: SubagentRef) {
        withAnimation(.spring(response: 0.38, dampingFraction: 0.9)) { subagentPath.append(ref) }
    }

    private func closeSubagent() {
        withAnimation(.spring(response: 0.38, dampingFraction: 0.9)) { _ = subagentPath.popLast() }
    }

    private func turnEnded(_ sid: String) {
        context.agentTurnEnded(sid)
        guard !context.isHistoryOpen, subagentPath.isEmpty, let token = auth.session?.token else { return }
        Task { await thread.markChatRead(sessionId: sid, token: token) }
    }

    private func writeUiContext() -> AgentUiContext {
        var ui = AgentUiContext(client: "ios", view: "write", title: context.page?.title ?? "Write")
        let pageId = context.page?.id.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !pageId.isEmpty { ui.writePage = pageId }
        return ui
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
        if !subagentPath.isEmpty { withAnimation(.spring(response: 0.38, dampingFraction: 0.9)) { subagentPath = [] } }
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

private extension View {
    /// The shell lays the panel out over the whole window, and SwiftUI gives no safe area
    /// to a view that reaches past it. Ending at its edge brings the keyboard inset back,
    /// which lifts the composer in portrait. It stays down for a floating keyboard.
    func writePaneSafeArea(_ context: WriteSlotContext) -> some View {
        ignoresSafeArea(YLLeftoverKeyboard.shared.isFloating ? .all : .container)
            .padding(.bottom, context.safeArea.bottom)
    }
}
