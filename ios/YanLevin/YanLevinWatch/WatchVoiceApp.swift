import SwiftUI
import WatchKit

@main
struct WatchVoiceApp: App {
    @WKApplicationDelegateAdaptor(WatchLifecycle.self) private var lifecycle
    @Environment(\.scenePhase) private var scenePhase

    init() {
        WatchVoiceLink.shared.start()
    }

    var body: some Scene {
        WindowGroup {
            WatchVoiceScreen()
        }
        .onChange(of: scenePhase) { _, phase in
            WatchVoicePresence.shared.setSceneActive(phase == .active)
        }
    }
}

/// Wrist down and the watch face both leave the active state.
/// SwiftUI's scene phase can lag that. The voice poll follows this.
final class WatchLifecycle: NSObject, WKApplicationDelegate {
    func applicationDidBecomeActive() {
        Task { @MainActor in
            let presence = WatchVoicePresence.shared
            presence.setDimmed(false)
            presence.setSceneActive(true)
            WatchBuildReporter.report(token: WatchVoiceLink.shared.token)
        }
    }

    func applicationWillResignActive() {
        Task { @MainActor in
            WatchVoicePresence.shared.setSceneActive(false)
        }
    }

    func applicationDidEnterBackground() {
        Task { @MainActor in
            WatchVoicePresence.shared.enteredBackground()
        }
    }
}

/// On screen means active and lit. The voice poll follows this.
@MainActor
final class WatchVoicePresence {
    static let shared = WatchVoicePresence()

    private var sceneActive = false
    private var dimmed = false
    private var lastLive = false
    private var onLive: ((Bool) -> Void)?
    private var onBackground: (() -> Void)?

    private init() {}

    func setSceneActive(_ value: Bool) {
        sceneActive = value
        publish()
    }

    func setDimmed(_ value: Bool) {
        dimmed = value
        publish()
    }

    func follow(onLive: @escaping (Bool) -> Void, onBackground: @escaping () -> Void) {
        self.onLive = onLive
        self.onBackground = onBackground
        onLive(live)
    }

    func enteredBackground() {
        setSceneActive(false)
        onBackground?()
    }

    private var live: Bool {
        sceneActive && !dimmed && WKApplication.shared().applicationState == .active
    }

    private func publish() {
        let live = self.live
        guard live != lastLive else { return }
        lastLive = live
        onLive?(live)
    }
}
