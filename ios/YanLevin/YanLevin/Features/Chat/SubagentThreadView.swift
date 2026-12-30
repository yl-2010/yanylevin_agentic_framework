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
    /// Tells the stack that loads and follows the thread.
    let onAppeared: () -> Void

    @Environment(\.ylPalette) private var palette
    @Environment(\.colorScheme) private var colorScheme
    @StateObject private var thread: AgentThreadController
    @State private var draft: String
    @State private var composerFocused = false

    init(
        ref: SubagentRef,
        stack: SubagentStack,
        isWide: Bool = false,
        headerTop: CGFloat? = nil,
        columnWidth: CGFloat = .infinity,
        contentShift: CGFloat = 0,
        composerOpacity: Double = 1,
        isOnScreen: Bool = true,
        uiContext: @escaping () -> AgentUiContext,
        onOpenSubagent: @escaping (SubagentRef) -> Void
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
        onAppeared = { stack.appeared(ref) }
        _thread = StateObject(wrappedValue: stack.thread(ref) ?? AgentThreadController(isSubagent: true))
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
        .onAppear(perform: onAppeared)
        .onReceive(thread.modelStore.$trayOpen.removeDuplicates()) { open in
            // A limit can start or end while the chat sits open.
            if open { thread.reloadModelOptions() }
        }
        .overlay {
            if thread.sessionId == nil, !thread.isGone { ProgressView() }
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
            // The bar does not pass on that its page is hidden.
            .accessibilityHidden(composerOpacity < 0.5)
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
