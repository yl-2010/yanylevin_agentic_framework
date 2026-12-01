import SwiftUI

enum RootTab: Hashable {
    case home
    case fitness
    case chat
    case education
    case voice
    /// iPad only, in Voice's slot. Guest iPads keep Voice (their sign-in screen).
    case write

    static func defaultTab(fullAccess: Bool) -> RootTab {
        fullAccess ? .chat : .home
    }

    /// Write is Yan only in v1, on iPad. Everyone else keeps Voice there,
    /// except signed-out iPads while `WriteGuestTestAccess` is on.
    static func showsWrite(fullAccess: Bool, email: String?) -> Bool {
        guard AdaptiveLayout.isPad else { return false }
        if fullAccess {
            return false
        }
        return WriteGuestTestAccess.enabled
    }

    /// iOS 27 TabView crashes if selection points at a tab that is not in the
    /// current set (Apple 164516837). Signed-in chrome has no portfolio Home.
    /// Guests have no Fitness or Education. Write and Voice share one slot, so
    /// each maps to the other when its tab is not shown.
    static func clamped(_ tab: RootTab, fullAccess: Bool, write: Bool = false) -> RootTab {
        if write, tab == .voice { return .write }
        if !write, tab == .write { return .voice }
        if fullAccess {
            switch tab {
            case .home:
                return .chat
            case .fitness, .education, .voice, .write, .chat:
                return tab
            }
        }
        switch tab {
        case .fitness, .education:
            return .home
        case .home, .voice, .write, .chat:
            return tab
        }
    }
}

/// App entry behavior:
/// - Cold launch from the app icon → Chat tab, fresh Personal Agent thread
///   (ChatView starts fresh whenever it first enters the Personal Agent).
/// - Warm foreground from the app icon → untouched; picks up where it left off.
/// - Lock-screen Chat control / `yanylevin://chat` → always Chat tab + fresh
///   thread, warm or cold, via the `chatHandoffStartNew` handoff below
///   (backed by the App Group pending flag when the intent runs out of process).
/// - Todo widget title tap / `yanylevin://todo` → Home tab, that todo's
///   expanded view (circle tap checks the item without opening the app).
@MainActor
final class AppNavigationStore: ObservableObject {
    static let shared = AppNavigationStore()

    @Published var selectedTab: RootTab

    private init() {
        selectedTab = RootTab.defaultTab(fullAccess: AppGroupStore.hasFullAccess)
    }

    /// Keep `selectedTab` inside the tabs the current auth state actually shows.
    /// Call this in the same turn as `AuthStore.session` changes; `onChange` is
    /// too late (the TabView has already laid out). Voice stays put. It is a
    /// legal tab before and after sign-in. Signing out still lands on Home.
    func adoptAccess(fullAccess: Bool) {
        if fullAccess {
            if selectedTab == .home {
                selectedTab = .chat
            }
            return
        }
        selectedTab = .home
    }

    @Published var chatHandoffID = UUID()
    @Published var chatHandoffAttachments: [PendingChatAttachment] = []
    @Published var chatHandoffPreferPersonalAgent = false
    @Published var chatHandoffStartNew = false
    /// Widget / `yanylevin://todo` handoff until Education has a tree to open.
    @Published var educationTodoHandoff: PendingOpenTodo?
    /// Home chip / `yanylevin://write?page=` until the Write tab selects that page.
    @Published var writePageHandoff: WritePageHandoff?
    /// Live Activity / `yanylevin://class` handoff until Education has a tree.
    @Published var educationClassHandoff: String?
    /// Live Activity / `yanylevin://chat?sessionId=` resume.
    @Published var chatHandoffSessionId: String?
    /// Live Activity banner: open Chat without starting a new thread.
    @Published var chatHandoffOpenExisting = false
    /// Bumped when the user taps the already-selected tab (UIKit intercept).
    @Published var tabReselectGeneration = 0
    /// The thread open in the Chat tab has an agent turn running. Set by ChatView.
    @Published var chatWorking = false

    func openChat(startNew: Bool = false, sessionId: String? = nil) {
        selectedTab = .chat
        if let sessionId {
            let sid = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
            if !sid.isEmpty {
                chatHandoffPreferPersonalAgent = true
                chatHandoffStartNew = false
                chatHandoffOpenExisting = false
                chatHandoffSessionId = sid
                chatHandoffID = UUID()
                return
            }
        }
        guard startNew else { return }
        chatHandoffPreferPersonalAgent = true
        chatHandoffStartNew = true
        chatHandoffOpenExisting = false
        chatHandoffSessionId = nil
        chatHandoffID = UUID()
    }

    func openExistingChat() {
        selectedTab = .chat
        chatHandoffPreferPersonalAgent = true
        chatHandoffStartNew = false
        chatHandoffOpenExisting = true
        chatHandoffSessionId = nil
        chatHandoffID = UUID()
    }

    func noteTabReselect() {
        tabReselectGeneration += 1
    }

    func handleOpenURL(_ url: URL) {
        guard url.scheme == "yanylevin" else { return }
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        func val(_ name: String) -> String? {
            items.first(where: { $0.name == name })?.value.flatMap { $0.isEmpty ? nil : $0 }
        }
        if url.host == "chat" {
            if let sessionId = val("sessionId") {
                openChat(sessionId: sessionId)
                return
            }
            if val("open") == "1" {
                openExistingChat()
                return
            }
            openChat(startNew: true)
            return
        }
        if url.host == "class" {
            openEducationClass(classId: val("id") ?? "")
            return
        }
        if url.host == "write" {
            openWriteLink(pageId: val("page") ?? "", notebookId: val("notebook"), sectionId: val("section"))
            return
        }
        if url.host == "todo" {
            openEducationTodo(from: url)
        }
    }

    /// iPad switches to Write and opens the page. iPhone opens the public viewer.
    func openWritePage(pageId: String, notebookId: String? = nil, sectionId: String? = nil) {
        openWriteLink(pageId: pageId, notebookId: notebookId, sectionId: sectionId)
    }

    private func openWriteLink(pageId: String, notebookId: String?, sectionId: String?) {
        let id = pageId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !id.isEmpty else { return }
        if AdaptiveLayout.isPad {
            writePageHandoff = WritePageHandoff(
                pageId: id,
                notebookId: notebookId.flatMap { $0.isEmpty ? nil : $0 },
                sectionId: sectionId.flatMap { $0.isEmpty ? nil : $0 }
            )
            selectedTab = .write
            return
        }
        var parts = URLComponents(string: "https://yanylevin.com/write/")
        parts?.queryItems = [URLQueryItem(name: "page", value: id)]
        if let url = parts?.url {
            UIApplication.shared.open(url)
        }
    }

    func openEducationTodo(from url: URL) {
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        func val(_ name: String) -> String? {
            items.first(where: { $0.name == name })?.value.flatMap { $0.isEmpty ? nil : $0 }
        }
        guard let todoId = val("id") else {
            selectedTab = .education
            return
        }
        openEducationTodo(todoId: todoId, classId: val("classId"), projectId: val("projectId"))
    }

    func openEducationTodo(todoId: String, classId: String?, projectId: String?) {
        selectedTab = .education
        educationTodoHandoff = PendingOpenTodo(
            todoId: todoId,
            classId: classId.flatMap { $0.isEmpty ? nil : $0 },
            projectId: projectId.flatMap { $0.isEmpty ? nil : $0 },
            stamp: Date().timeIntervalSince1970
        )
    }

    func openEducationClass(classId: String) {
        let id = classId.trimmingCharacters(in: .whitespacesAndNewlines)
        selectedTab = .education
        guard !id.isEmpty else { return }
        educationClassHandoff = id
    }

    func consumePendingNewChatIfNeeded() {
        if educationTodoHandoff != nil || AppGroupStore.hasPendingOpenTodo() { return }
        if educationClassHandoff != nil || AppGroupStore.hasPendingOpenClass() { return }
        if chatHandoffSessionId != nil || AppGroupStore.hasPendingOpenChat() { return }
        if chatHandoffStartNew {
            _ = AppGroupStore.consumePendingNewChat()
            selectedTab = .chat
            return
        }
        guard AppGroupStore.consumePendingNewChat() else { return }
        openChat(startNew: true)
    }

    func consumePendingOpenTodoIfNeeded() {
        if educationTodoHandoff != nil {
            selectedTab = .education
            _ = AppGroupStore.consumePendingOpenTodo()
            return
        }
        guard let pending = AppGroupStore.consumePendingOpenTodo() else { return }
        selectedTab = .education
        educationTodoHandoff = pending
    }

    func consumePendingOpenClassIfNeeded() {
        if educationClassHandoff != nil {
            selectedTab = .education
            _ = AppGroupStore.consumePendingOpenClass()
            return
        }
        guard let pending = AppGroupStore.consumePendingOpenClass() else { return }
        openEducationClass(classId: pending.classId)
    }

    func consumePendingOpenChatIfNeeded() {
        if chatHandoffSessionId != nil || chatHandoffOpenExisting {
            selectedTab = .chat
            _ = AppGroupStore.consumePendingOpenChat()
            return
        }
        guard let pending = AppGroupStore.consumePendingOpenChat() else { return }
        if let sid = pending.sessionId, !sid.isEmpty {
            openChat(sessionId: sid)
        } else {
            openExistingChat()
        }
    }

    func openPersonalAgent(attaching files: [PendingChatAttachment]) {
        chatHandoffAttachments = files
        chatHandoffPreferPersonalAgent = true
        chatHandoffID = UUID()
        openChat()
    }
}

struct WritePageHandoff: Equatable {
    var pageId: String
    var notebookId: String?
    var sectionId: String?
}

struct RootTabView: View {
    @EnvironmentObject private var auth: AuthStore
    @EnvironmentObject private var theme: ThemeStore
    @EnvironmentObject private var nav: AppNavigationStore
    @EnvironmentObject private var educationFocus: EducationFocusStore
    @Environment(\.colorScheme) private var colorScheme
    @State private var didApplyAuthorizedDefault = false

    private var chromePalette: YLPalette {
        if educationFocus.isJype && (nav.selectedTab == .education || nav.selectedTab == .chat) {
            return .jype
        }
        if educationFocus.isDebate && nav.selectedTab == .education {
            return .debate
        }
        return .standard
    }

    private var educationTabTitle: String {
        if educationFocus.isJype { return "JYPE" }
        if educationFocus.isDebate { return "Debate" }
        return "Home"
    }

    private var fullAccess: Bool {
        #if DEBUG && targetEnvironment(simulator)
        if SimulatorPreview.forcesFullAccess { return true }
        #endif
        return auth.hasFullAccess
    }

    private var showsWrite: Bool {
        #if DEBUG && targetEnvironment(simulator)
        if SimulatorPreview.forcesFullAccess { return AdaptiveLayout.isPad }
        #endif
        return RootTab.showsWrite(fullAccess: auth.hasFullAccess, email: auth.session?.email)
    }

    private var tabSetID: String {
        (fullAccess ? "tabs-full" : "tabs-guest") + (showsWrite ? "-write" : "")
    }

    var body: some View {
        Group {
            if AdaptiveLayout.isPhone {
                phoneTabView
            } else {
                padTabView
            }
        }
        .modifier(AdaptiveTabStyleModifier())
        .modifier(LiquidTabBarModifier(selectedTab: nav.selectedTab))
        // Rebuild when the tab set changes so iOS 27 cannot keep a
        // sidebar/split selection that is no longer in the tree
        // (Apple 164516837).
        .id(tabSetID)
        .environment(\.ylPalette, chromePalette)
        .background {
            TabReselectObserver {
                nav.noteTabReselect()
            }
        }
        .background {
            if AdaptiveLayout.isPad {
                PadTabBarPin()
            }
        }
        .background(YLTheme.pageFill(colorScheme, palette: chromePalette).ignoresSafeArea())
        // Keyboard avoidance is owned by `ylKeyboardAccessory` (UIKit guide pin).
        .ignoresSafeArea(.keyboard, edges: .bottom)
        .onAppear {
            #if DEBUG && targetEnvironment(simulator)
            if let tab = SimulatorPreview.initialTab { nav.selectedTab = tab }
            SimulatorPreview.applyOrientation()
            #endif
            applyAuthorizedDefaultIfNeeded()
            syncWriteSlot()
        }
        .onChange(of: auth.hasFullAccess) { _, full in
            nav.adoptAccess(fullAccess: full)
            if full {
                applyAuthorizedDefaultIfNeeded()
            } else {
                didApplyAuthorizedDefault = false
            }
            syncWriteSlot()
        }
        .onChange(of: showsWrite) { _, _ in syncWriteSlot() }
    }

    /// Keep `nav.selectedTab` naming the tab on screen when Voice and Write swap.
    private func syncWriteSlot() {
        let tab = RootTab.clamped(nav.selectedTab, fullAccess: fullAccess, write: showsWrite)
        if tab != nav.selectedTab, tab == .write || tab == .voice {
            nav.selectedTab = tab
        }
    }

    /// Never hand TabView a tag that is missing from this auth state's tabs.
    private var tabSelection: Binding<RootTab> {
        Binding(
            get: { RootTab.clamped(nav.selectedTab, fullAccess: fullAccess, write: showsWrite) },
            set: { newTab in
                // Coming back from another tab is a tap on the Home icon.
                // A re-tap of the selected Home tab goes through TabReselectObserver.
                if newTab == .education, nav.selectedTab != .education {
                    educationFocus.homeAccountPresented = false
                }
                nav.selectedTab = newTab
            }
        )
    }

    /// Fitness, Home, Voice, then Chat. Chat is the iOS 27 prominent slot so
    /// it sits in its own circle on the trailing edge. Home keeps the house icon.
    private var phoneTabView: some View {
        TabView(selection: tabSelection) {
            if fullAccess {
                Tab("Fitness", systemImage: "dumbbell.fill", value: RootTab.fitness) {
                    GymView()
                }
                Tab(educationTabTitle, systemImage: "house.fill", value: RootTab.education) {
                    EducationView()
                }
                Tab("Voice", systemImage: "waveform", value: RootTab.voice) {
                    VoiceView()
                }
            } else {
                Tab("Home", systemImage: "house.fill", value: RootTab.home) {
                    HomeView()
                }
                Tab("Voice", systemImage: "waveform", value: RootTab.voice) {
                    VoiceView()
                }
            }
            if #available(iOS 27, *) {
                Tab(
                    "Chat",
                    systemImage: "bubble.left.and.bubble.right.fill",
                    value: RootTab.chat,
                    role: .prominent
                ) {
                    ChatView()
                }
            } else {
                Tab(
                    "Chat",
                    systemImage: "bubble.left.and.bubble.right.fill",
                    value: RootTab.chat
                ) {
                    ChatView()
                }
            }
        }
    }

    /// Same order as the phone, without the prominent Chat circle. iPad uses the
    /// compact top tab bar. The giant sidebar stays available via the toggle.
    /// Yan's iPad has Write in Voice's slot.
    private var padTabView: some View {
        TabView(selection: tabSelection) {
            if fullAccess {
                Tab("Fitness", systemImage: "dumbbell.fill", value: RootTab.fitness) {
                    GymView()
                }
                Tab(educationTabTitle, systemImage: "house.fill", value: RootTab.education) {
                    EducationView()
                }
                if showsWrite {
                    Tab("Write", systemImage: "pencil.and.scribble", value: RootTab.write) {
                        WriteTabView()
                    }
                } else {
                    Tab("Voice", systemImage: "waveform", value: RootTab.voice) {
                        VoiceView()
                    }
                }
            } else {
                Tab("Home", systemImage: "house.fill", value: RootTab.home) {
                    HomeView()
                }
                if showsWrite {
                    Tab("Write", systemImage: "pencil.and.scribble", value: RootTab.write) {
                        WriteTabView()
                    }
                } else {
                    Tab("Voice", systemImage: "waveform", value: RootTab.voice) {
                        VoiceView()
                    }
                }
            }
            Tab(
                "Chat",
                systemImage: "bubble.left.and.bubble.right.fill",
                value: RootTab.chat
            ) {
                ChatView()
            }
        }
        .defaultAdaptableTabBarPlacement(.tabBar)
    }

    /// Full-access sessions open on Chat. Tab order is Fitness, Home, Voice (or
    /// Write), Chat.
    private func applyAuthorizedDefaultIfNeeded() {
        guard auth.hasFullAccess, !didApplyAuthorizedDefault else { return }
        didApplyAuthorizedDefault = true
        nav.consumePendingOpenTodoIfNeeded()
        nav.consumePendingOpenClassIfNeeded()
        nav.consumePendingOpenChatIfNeeded()
        // Keep Voice or Chat if the user is mid sign-in or already browsing
        // (lock-screen Chat or a widget todo tap). Only rewrite leftover Home.
        if nav.selectedTab == .home {
            nav.selectedTab = .chat
        }
    }
}

/// TODO(remove-after-notebooks): signed-out iPads get Write in Voice's slot,
/// on the server's test notebooks with no token, while Google sign-in is
/// broken in the simulator. That also hides the guest Voice sign-in screen on
/// iPad; turn this off to sign in. iPhone and signed-in iPads are unaffected.
enum WriteGuestTestAccess {
    #if DEBUG
    static let enabled = true
    #else
    static let enabled = false
    #endif
}

#if DEBUG && targetEnvironment(simulator)
/// Simulator-only launch arguments for layout screenshots without a Google
/// sign-in. They change which tabs show, not the network session.
/// `-YLSimFullAccess YES` shows the signed-in tab set (Write on iPad).
/// `-YLSimTab write` selects a tab at launch.
/// `-YLSimOrientation landscape` rotates the window scene at launch.
enum SimulatorPreview {
    @MainActor
    static func applyOrientation() {
        guard UserDefaults.standard.string(forKey: "YLSimOrientation") == "landscape" else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
            guard let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene else {
                NSLog("YLSimOrientation: no scene")
                return
            }
            UIDevice.current.setValue(UIInterfaceOrientation.landscapeRight.rawValue, forKey: "orientation")
            scene.keyWindow?.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
            scene.requestGeometryUpdate(.iOS(interfaceOrientations: .landscapeRight)) { error in
                NSLog("YLSimOrientation: %@", "\(error)")
            }
        }
    }

    static var forcesFullAccess: Bool {
        UserDefaults.standard.bool(forKey: "YLSimFullAccess")
    }

    /// `-YLSimWriteLink YES` shows one todo whose chip opens a Write page. No sign-in.
    static var writeLinkDemo: Bool {
        UserDefaults.standard.bool(forKey: "YLSimWriteLink")
    }

    static var initialTab: RootTab? {
        switch UserDefaults.standard.string(forKey: "YLSimTab") {
        case "fitness": return .fitness
        case "education": return .education
        case "voice": return .voice
        case "write": return .write
        case "chat": return .chat
        case "home": return .home
        default: return nil
        }
    }
}
#endif

private struct AdaptiveTabStyleModifier: ViewModifier {
    func body(content: Content) -> some View {
        // iPhone Max landscape is `.regular` width. `.sidebarAdaptable` there
        // writes UISplitViewController restoration state that crashes the next
        // portrait launch. Keep the adaptable chrome on iPad only. Compact
        // top tabs are the default (not the giant sidebar). `PadTabBarPin`
        // re-applies that after a warm foreground; the default modifiers
        // alone only stick on a cold launch.
        if AdaptiveLayout.isPad {
            if #available(iOS 27, *) {
                content
                    .tabViewStyle(.sidebarAdaptable)
                    .defaultAdaptableTabBarPlacement(.tabBar)
                    .defaultTabBarPlacement(.tabBar)
            } else {
                content
                    .tabViewStyle(.sidebarAdaptable)
                    .defaultAdaptableTabBarPlacement(.tabBar)
            }
        } else {
            content
        }
    }
}

private struct LiquidTabBarModifier: ViewModifier {
    let selectedTab: RootTab

    func body(content: Content) -> some View {
        if #available(iOS 26, *) {
            // Chat is the prominent tab, so minimizing it duplicates the chat
            // icon on both circles. Home is the only tab where collapse
            // looks right (house on the left, chat on the right).
            content
                .tabBarMinimizeBehavior(selectedTab == .education ? .onScrollDown : .never)
        } else {
            content
        }
    }
}

extension View {
    /// Scroll this `ScrollView` to the top when the user re-taps `tab`.
    func tabReselectScrollToTop(for tab: RootTab) -> some View {
        modifier(TabReselectScrollToTopModifier(tab: tab))
    }
}

private struct TabReselectScrollToTopModifier: ViewModifier {
    @EnvironmentObject private var nav: AppNavigationStore
    let tab: RootTab
    @State private var scrollPosition = ScrollPosition(edge: .top)

    func body(content: Content) -> some View {
        content
            .scrollPosition($scrollPosition)
            .onChange(of: nav.tabReselectGeneration) { _, _ in
                guard nav.selectedTab == tab else { return }
                withAnimation(.spring(response: 0.38, dampingFraction: 0.86)) {
                    scrollPosition.scrollTo(edge: .top)
                }
            }
    }
}
