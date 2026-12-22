import Foundation
import UIKit

/// Posts the install fingerprint when Yan opens the app on iPhone or iPad.
/// The Watch has its own reporter. This stays off the location reporter,
/// which refuses the iPad.
@MainActor
enum AppBuildReporter {
    private static let yanEmails: Set<String> = [
        "you@example.com",
        "you@icloud.com",
    ]
    private static let minInterval: TimeInterval = 30
    private static var lastHash = ""
    private static var lastAt = Date.distantPast

    static func reportIfNeeded() {
        let email = (AppGroupStore.email ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        guard AppGroupStore.hasFullAccess,
              yanEmails.contains(email),
              let token = AppGroupStore.token,
              !token.isEmpty
        else { return }

        let slot: String
        if AdaptiveLayout.isPad {
            slot = "ipad"
        } else if AdaptiveLayout.isPhone {
            slot = "iphone"
        } else {
            return
        }
        guard let stamp = stamp() else { return }
        let now = Date()
        if stamp.hash == lastHash, now.timeIntervalSince(lastAt) < minInterval { return }
        lastHash = stamp.hash
        lastAt = now
        let deviceName = UIDevice.current.name
        Task {
            await send(
                token: token,
                slot: slot,
                hash: stamp.hash,
                version: stamp.version,
                build: stamp.build,
                deviceName: deviceName
            )
        }
    }

    private struct Stamp {
        var hash: String
        var version: String
        var build: String
    }

    private static func stamp() -> Stamp? {
        let hash = (Bundle.main.object(forInfoDictionaryKey: "YanSourceHash") as? String ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        guard hash.count == 64 else { return nil }
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
        let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? ""
        return Stamp(hash: hash, version: version, build: build)
    }

    private struct Body: Encodable {
        var slot: String
        var hash: String
        var version: String
        var build: String
        var deviceName: String
    }

    private struct Ack: Decodable {
        var ok: Bool
    }

    private static func send(
        token: String,
        slot: String,
        hash: String,
        version: String,
        build: String,
        deviceName: String
    ) async {
        do {
            let _: Ack = try await APIClient.shared.request(
                "api/home/app-open",
                method: "POST",
                body: Body(
                    slot: slot,
                    hash: hash,
                    version: version,
                    build: build,
                    deviceName: deviceName
                ),
                bearer: token
            )
        } catch {
            if lastHash == hash {
                lastHash = ""
                lastAt = .distantPast
            }
        }
    }
}
