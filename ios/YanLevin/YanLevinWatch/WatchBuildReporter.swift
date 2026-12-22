import Foundation
import WatchKit

/// Posts this watch's install fingerprint once the phone has shared Yan's session.
@MainActor
enum WatchBuildReporter {
    private static let minInterval: TimeInterval = 30
    private static var lastHash = ""
    private static var lastAt = Date.distantPast

    static func report(token: String?) {
        let trimmed = token?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !trimmed.isEmpty else { return }
        let hash = (Bundle.main.object(forInfoDictionaryKey: "YanSourceHash") as? String ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        guard hash.count == 64 else { return }
        let now = Date()
        if hash == lastHash, now.timeIntervalSince(lastAt) < minInterval { return }
        lastHash = hash
        lastAt = now
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
        let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? ""
        let deviceName = WKInterfaceDevice.current().name
        Task {
            await send(
                token: trimmed,
                hash: hash,
                version: version,
                build: build,
                deviceName: deviceName
            )
        }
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
                    slot: "watch",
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
