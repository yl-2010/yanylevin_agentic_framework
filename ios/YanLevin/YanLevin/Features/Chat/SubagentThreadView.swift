import SwiftUI

/// A subagent, opened from its box, at work or done. It reads and takes
/// messages like any other chat.
struct SubagentThreadView: View {
    let ref: SubagentRef
    var isWide = false
    /// Where the model button goes. Nil when the navigation bar holds it.
    var headerTop: CGFloat?
    var columnWidth: CGFloat = .infinity
    var contentShift: CGFloat = 0
    var composerOpacity: Double = 1
    /// False while something covers it. The keyboard goes then.
    var isOnScreen = true
    let uiContext: () -> AgentUiContext
    let onOpenSubagent: (SubagentRef) -> Void
    /// The server does not have it any more.
    let onGone: () -> Void
    /// The owner draws the button over its navigation bar.
    let onModelStore: (AgentModelStore) -> Void

    @EnvironmentObject private var auth: AuthStore
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.ylPalette) private var palette
    @Environment(\.colorScheme) private var colorScheme
    @StateObject private var thread: AgentThreadController
    @State private var draft: String
    @State private var composerFocused = false

    init(
        ref: SubagentRef,
        base: String,
        isWide: Bool = false,
        headerTop: CGFloat? = nil,
        columnWidth: CGFloat = .infinity,
        contentShift: CGFloat = 0,
        composerOpacity: Double = 1,
        isOnScreen: Bool = true,
        uiContext: @escaping () -> AgentUiContext,
        onOpenSubagent: @escaping (SubagentRef) -> Void,
        onGone: @escaping () -> Void,
        onModelStore: @escaping (AgentModelStore) -> Void = { _ in }
    ) {
        self.ref = ref
        self.isWide = isWide
        self.headerTop = headerTop
        self.columnWidth = columnWidth
        self.contentShift = contentShift
        self.composerOpacity = composerOpacity
        self.isOnScreen = isOnScreen
        self.uiContext = uiContext
        self.onOpenSubagent = onOpenSubagent
        self.onGone = onGone
        self.onModelStore = onModelStore
        _thread = StateObject(wrappedValue: AgentThreadController(base: base, isSubagent: true))
        _draft = State(initialValue: SubagentDrafts[ref.sessionId])
    }

    var body: some View {
        AgentThreadPane(
            thread: thread,
            draft: Binding(
                get: { draft },
                set: {
                    draft = $0
                    SubagentDrafts[ref.sessionId] = $0
                }
            ),
            composerFocused: $composerFocused,
            placeholder: "Message…",
            isWide: isWide,
            topPadding: 4,
            columnWidth: columnWidth,
            contentShift: contentShift,
            composerOpacity: composerOpacity,
            uiContext: uiContext,
            onOpenSubagent: { ref in
                closeModelTray()
                onOpenSubagent(ref)
            }
        )
        .ylTopBar { title }
        .simultaneousGesture(TapGesture().onEnded { closeModelTray() })
        .overlay(alignment: .top) {
            if let headerTop, composerOpacity > 0 {
                ModelSelector(store: thread.modelStore, palette: palette, anchor: .zero)
                    .equatable()
                    .padding(.top, headerTop)
                    .opacity(composerOpacity)
            }
        }
        .onAppear { onModelStore(thread.modelStore) }
        .onReceive(thread.modelStore.$trayOpen.removeDuplicates()) { open in
            // A limit can start or end while the chat sits open.
            if open { thread.reloadModelOptions() }
        }
        .overlay {
            if thread.sessionId == nil, !thread.isGone { ProgressView() }
        }
        .task(id: "\(auth.session?.token ?? "")-\(scenePhase == .background)") {
            guard scenePhase != .background, let token = auth.session?.token else { return }
            thread.setAccountEmail(auth.session?.email)
            while !Task.isCancelled, !thread.isGone {
                await thread.resumePersistedChat(sessionId: ref.sessionId, token: token)
                if thread.sessionId != nil { break }
                try? await Task.sleep(for: .seconds(2))
            }
            guard !Task.isCancelled, !thread.isGone else { return }
            await thread.runLiveUpdates(token: token)
        }
        .onChange(of: thread.isGone) { _, gone in
            if gone { onGone() }
        }
        .onChange(of: isOnScreen) { _, shown in
            guard !shown else { return }
            composerFocused = false
            closeModelTray()
        }
    }

    /// The model has the middle of the bar, so the title goes under it.
    private var title: some View {
        Text(ref.title)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(YLTheme.fg(colorScheme))
            .multilineTextAlignment(.center)
            .lineLimit(2)
            .minimumScaleFactor(0.8)
            .padding(.horizontal, 24)
            .padding(.top, headerTop.map { $0 + 50 } ?? 2)
            .padding(.bottom, 14)
            .frame(maxWidth: .infinity)
            .opacity(composerOpacity)
            .accessibilityAddTraits(.isHeader)
    }

    private func closeModelTray() {
        if thread.modelStore.trayOpen { thread.modelStore.trayOpen = false }
    }
}

private extension View {
    /// Stays on top while the chat scrolls under it. From iOS 26 the system fades the
    /// bubbles there as it does under a navigation bar.
    @ViewBuilder
    func ylTopBar<Bar: View>(@ViewBuilder _ bar: () -> Bar) -> some View {
        if #available(iOS 26, *) {
            safeAreaBar(edge: .top, spacing: 0, content: bar)
        } else {
            safeAreaInset(edge: .top, spacing: 0) { bar().background(.bar) }
        }
    }
}
