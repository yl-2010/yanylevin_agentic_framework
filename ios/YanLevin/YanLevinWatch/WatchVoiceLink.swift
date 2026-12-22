import Foundation
import Security
import WatchConnectivity

/// The phone's session, stored in this watch's keychain.
/// An empty token from the phone clears it. The watch then posts with that token.
final class WatchVoiceLink: NSObject, WCSessionDelegate {
    static let shared = WatchVoiceLink()

    private(set) var token: String?
    private(set) var fullAccess = false
    private(set) var accountKnown = false
    var onAccount: ((String?, Bool, Bool) -> Void)?

    private let defaults = UserDefaults.standard
    private let fullKey = "yl.watch.voice.full"

    private override init() {
        super.init()
        token = WatchTokenKeychain.load()
        fullAccess = defaults.bool(forKey: fullKey) && token != nil
    }

    func start() {
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        session.delegate = self
        if session.activationState != .activated {
            session.activate()
        } else {
            apply(session.receivedApplicationContext)
            ask(session)
        }
    }

    func session(
        _ session: WCSession,
        activationDidCompleteWith activationState: WCSessionActivationState,
        error: Error?
    ) {
        apply(session.receivedApplicationContext)
        ask(session)
    }

    func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
        apply(applicationContext)
    }

    func sessionReachabilityDidChange(_ session: WCSession) {
        ask(session)
    }

    private func ask(_ session: WCSession) {
        guard session.isReachable else { return }
        session.sendMessage(["ask": "token"], replyHandler: { [weak self] reply in
            self?.apply(reply)
        }, errorHandler: { _ in })
    }

    private func apply(_ context: [String: Any]) {
        guard context.keys.contains("token") else { return }
        let raw = (context["token"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let full = (context["full"] as? Bool) == true && !raw.isEmpty
        if raw.isEmpty {
            WatchTokenKeychain.clear()
            defaults.set(false, forKey: fullKey)
            publish(token: nil, full: false)
            return
        }
        WatchTokenKeychain.save(raw)
        defaults.set(full, forKey: fullKey)
        publish(token: raw, full: full)
    }

    private func publish(token: String?, full: Bool) {
        let deliver = {
            self.token = token
            self.fullAccess = full
            self.accountKnown = true
            self.onAccount?(token, full, true)
        }
        if Thread.isMainThread {
            deliver()
        } else {
            DispatchQueue.main.async(execute: deliver)
        }
    }
}

private enum WatchTokenKeychain {
    private static let service = "com.example.personalagent.watch"
    private static let account = "voice-token"

    static func save(_ token: String) {
        let query = base()
        SecItemDelete(query as CFDictionary)
        var add = query
        add[kSecValueData as String] = Data(token.utf8)
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(add as CFDictionary, nil)
    }

    static func load() -> String? {
        var query = base()
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data,
              let token = String(data: data, encoding: .utf8) else {
            return nil
        }
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    static func clear() {
        SecItemDelete(base() as CFDictionary)
    }

    private static func base() -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }
}
