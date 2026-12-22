import SwiftUI
import UIKit

@main
struct YanLevinApp: App {
    @StateObject private var auth = AuthStore.shared
    @StateObject private var theme = ThemeStore()
    @StateObject private var educationFocus = EducationFocusStore()
    @StateObject private var nav = AppNavigationStore.shared
    @Environment(\.scenePhase) private var scenePhase
    @State private var showLaunchCover = true

    init() {
        _ = AuthStore.shared
        WatchVoiceBridge.shared.start()
        // iPhone Max landscape used `.sidebarAdaptable` and wrote split
        // column widths (including −FLT_MAX) plus UITabSidebar. Restoring
        // that on the next portrait launch, or onto iPad's tab split,
        // kills the process before the first frame. Strip it here, and
        // again on iPad warm foreground in PadTabBarPin.
        PadTabBarPin.clearPersistedSidebarState()
        UIWindow.appearance().backgroundColor = UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor(YLTheme.darkBg0)
                : UIColor(YLTheme.lightBg0)
        }
        PhoneLocationReporter.shared.restoreFromAppGroup()
    }

    /// Chat's beam, also while Voice is in the working state.
    private var screenBeamActive: Bool {
        switch nav.selectedTab {
        case .chat:
            return nav.chatWorking
        case .voice:
            return nav.voiceWorking
        default:
            return false
        }
    }

    /// Voice stays on the personal palette. Chat keeps the JYPE accent when that workspace is open.
    private var screenBeamPalette: YLPalette {
        if nav.selectedTab == .voice { return .standard }
        return educationFocus.isJype ? .jype : .standard
    }

    private var appTint: Color {
        if educationFocus.isJype && (nav.selectedTab == .education || nav.selectedTab == .chat) {
            return YLTheme.jypeAccent
        }
        if educationFocus.isDebate && nav.selectedTab == .education {
            return YLTheme.debateAccent
        }
        return YLTheme.accent
    }

    var body: some Scene {
        WindowGroup {
            ZStack {
                RootTabView()
                YLScreenBeam(active: screenBeamActive)
                    .environment(\.ylPalette, screenBeamPalette)
                if showLaunchCover {
                    AppLoadingScreen()
                        .transition(.opacity)
                }
            }
            .environmentObject(auth)
            .environmentObject(theme)
            .environmentObject(educationFocus)
            .environmentObject(nav)
            .preferredColorScheme(theme.preferredColorScheme)
            .tint(appTint)
            .onAppear {
                YLHaptics.prepareSession()
                AppBuildReporter.reportIfNeeded()
                nav.consumePendingNewChatIfNeeded()
                nav.consumePendingOpenTodoIfNeeded()
                nav.consumePendingOpenClassIfNeeded()
                nav.consumePendingOpenChatIfNeeded()
                Task { await WriteLaunchSync.flushQueued() }
                DispatchQueue.main.async {
                    withAnimation(.easeOut(duration: 0.32)) {
                        showLaunchCover = false
                    }
                }
            }
            .onOpenURL { url in
                if AdaptiveLayout.isPad, WritePDFInbox.shared.offer(url) {
                    nav.selectedTab = .write
                    return
                }
                auth.handleOpenURL(url)
                nav.handleOpenURL(url)
            }
            .onChange(of: auth.session?.token ?? "") { _, _ in
                AppBuildReporter.reportIfNeeded()
            }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active {
                    YLHaptics.prepareSession()
                    AppBuildReporter.reportIfNeeded()
                    Task { await WriteLaunchSync.flushQueued() }
                    nav.consumePendingNewChatIfNeeded()
                    nav.consumePendingOpenTodoIfNeeded()
                    nav.consumePendingOpenClassIfNeeded()
                    nav.consumePendingOpenChatIfNeeded()
                    LiveActivityCoordinator.shared.enteredForeground()
                } else if phase == .background {
                    LiveActivityCoordinator.shared.enteredBackground()
                }
                PhoneLocationReporter.shared.handleScenePhase(phase)
            }
        }
    }
}

/// Beam around the physical screen edge while Chat or Voice is working.
/// Same beam on both. Draws in the app window only, so it passes under the keyboard.
private struct YLScreenBeam: View {
    let active: Bool

    var body: some View {
        GeometryReader { proxy in
            Color.clear
                .ylBorderBeam(cornerRadius: YLDisplayCorner.radius, active: active, lineWidth: 1.25)
                .ignoresSafeArea()
        }
        .ignoresSafeArea(.keyboard)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

