import Foundation
import WatchConnectivity

/// Sends the phone session to the watch. The watch cannot read this keychain.
/// A sign-out sends an empty token. `VoiceCapture.setOtherDeviceLive` stays unwired,
/// so a watch take does not close the phone mic.
final class WatchVoiceBridge: NSObject, WCSessionDelegate {
    static let shared = WatchVoiceBridge()

    private let lock = NSLock()
    private var snapshot: [String: Any] = ["token": "", "full": false]
    private var pending = false

    private override init() {
        super.init()
    }

    func start() {
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        session.delegate = self
        if session.activationState == .activated {
            sendContext()
        } else {
            session.activate()
        }
    }

    /// `token` empty means signed out. `full` is Personal Agent access.
    func push(token: String?, full: Bool) {
        let trimmed = token?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let value = trimmed.isEmpty ? "" : trimmed
        lock.lock()
        let same = (snapshot["token"] as? String) == value
            && (snapshot["full"] as? Bool) == full
            && !pending
        snapshot = ["token": value, "full": full]
        if !same { pending = true }
        lock.unlock()
        if !same { sendContext() }
    }

    func session(
        _ session: WCSession,
        activationDidCompleteWith activationState: WCSessionActivationState,
        error: Error?
    ) {
        sendContext()
    }

    func sessionDidBecomeInactive(_ session: WCSession) {}

    func sessionDidDeactivate(_ session: WCSession) {
        session.activate()
    }

    func session(
        _ session: WCSession,
        didReceiveMessage message: [String: Any],
        replyHandler: @escaping ([String: Any]) -> Void
    ) {
        lock.lock()
        let payload = snapshot
        lock.unlock()
        replyHandler(payload)
    }

    private func sendContext() {
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        guard session.activationState == .activated else { return }
        lock.lock()
        let payload = snapshot
        lock.unlock()
        do {
            try session.updateApplicationContext(payload)
            lock.lock()
            pending = false
            lock.unlock()
        } catch {
            return
        }
    }
}
