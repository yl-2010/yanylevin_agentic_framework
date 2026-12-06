import SwiftUI

@main
struct WatchVoiceApp: App {
    init() {
        WatchVoiceLink.shared.start()
    }

    var body: some Scene {
        WindowGroup {
            WatchVoiceScreen()
        }
    }
}
