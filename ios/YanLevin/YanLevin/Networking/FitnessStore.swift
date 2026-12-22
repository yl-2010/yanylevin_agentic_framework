import Foundation
import SwiftUI

@MainActor
final class FitnessStore: ObservableObject {
    @Published var tree: FitnessTreeResponse?
    @Published var isLoading = false
    @Published var errorText: String?
    @Published var agentSessionId: String?
    @Published var agentBusy = false
    @Published var agentReply: String?

    private static let path = "api/fitness/data"
    private static let eventsPath = "api/fitness/events"
    private static let livePoll: Duration = .seconds(45)
    private static let blindPoll: Duration = .seconds(20)

    private let sse = MacSSEClient()
    private var liveToken: String?
    private var reloadTask: Task<Void, Never>?
    private var reloadAgain = false
    private var fetchTask: Task<Void, Never>?
    private var fetchAgain = false
    /// Of the newest caller. Someone else may sign in while a request runs.
    private var fetchToken: String?
    /// Fingerprint and ETag of the tree on screen. The same answer publishes nothing.
    private var lastFingerprint: Data?
    private var etag: String?
    private var account: String?

    /// SSE + polling while the Fitness tab task is alive (see EducationStore).
    func runLiveSession(token: String) async {
        startLiveUpdates(token: token)
        defer { stopLiveUpdates() }
        var settled = false
        while !Task.isCancelled {
            let live = settled && MacSSEClient.isLive(path: Self.eventsPath)
            settled = true
            do {
                try await Task.sleep(for: live ? Self.livePoll : Self.blindPoll)
            } catch {
                break
            }
            guard !Task.isCancelled, let token = liveToken else { break }
            await load(token: token)
        }
    }

    func startLiveUpdates(token: String) {
        liveToken = token
        sse.start(path: Self.eventsPath, bearer: token) { [weak self] event in
            switch event {
            case .change, .resync: self?.scheduleReload()
            case .ready, .write, .chat, .chats: break
            }
        }
    }

    func stopLiveUpdates() {
        reloadTask?.cancel()
        reloadTask = nil
        sse.stop()
        liveToken = nil
    }

    private func scheduleReload() {
        if reloadTask != nil {
            reloadAgain = true
            return
        }
        reloadTask = Task { [weak self] in
            repeat {
                try? await Task.sleep(for: .milliseconds(250))
                guard let self, !Task.isCancelled, let token = self.liveToken else { return }
                self.reloadAgain = false
                await self.load(token: token)
            } while self?.reloadAgain == true && !Task.isCancelled
            guard !Task.isCancelled else { return }
            self?.reloadTask = nil
        }
    }

    /// One request at a time. A caller that arrives during one gets another after
    /// it, because its change may be newer than that answer.
    func load(token: String) async {
        fetchToken = token
        if let running = fetchTask {
            fetchAgain = true
            await running.value
            return
        }
        fetchAgain = false
        let task = Task { [weak self] in
            repeat {
                self?.fetchAgain = false
                await self?.fetch(token: self?.fetchToken ?? token)
            } while self?.fetchAgain == true
            self?.fetchTask = nil
        }
        fetchTask = task
        await task.value
    }

    private static var signedIn: String {
        (AuthStore.shared.session?.email ?? AppGroupStore.email ?? "").lowercased()
    }

    private func fetch(token: String) async {
        guard ChatCopies.isCurrent(token: token) else { return }
        let email = Self.signedIn
        if let account, account != email, tree != nil {
            tree = nil
            lastFingerprint = nil
            etag = nil
        }
        account = email
        if errorText != nil { errorText = nil }
        if tree == nil {
            if !isLoading { isLoading = true }
            await showSavedTree(email: email)
        }
        defer { if isLoading { isLoading = false } }
        let known = lastFingerprint
        let knownTag = etag
        let generation = PrivateDiskCache.shared.currentGeneration
        do {
            let answer = try await Task.detached(priority: .userInitiated) { () throws -> Answer in
                let bust = URLQueryItem(
                    name: "_",
                    value: String(Int(Date().timeIntervalSince1970 * 1000))
                )
                let (data, http) = try await APIClient.shared.requestRaw(
                    Self.path,
                    bearer: token,
                    query: [bust],
                    etag: known == nil ? nil : knownTag
                )
                if http.statusCode == 304 { return .same(knownTag) }
                guard (200..<300).contains(http.statusCode) else {
                    let msg = String(data: data, encoding: .utf8) ?? ""
                    return .failed("HTTP \(http.statusCode): \(msg.prefix(120))")
                }
                let tag = http.value(forHTTPHeaderField: "Etag")
                let print = PayloadFingerprint.of(data)
                if print == known { return .same(tag) }
                let res = try JSONDecoder().decode(FitnessTreeResponse.self, from: data)
                if res.machines != nil {
                    await PrivateDiskCache.shared.write(
                        .init(etag: tag, body: data),
                        account: email,
                        path: Self.path,
                        generation: generation
                    )
                }
                return .changed(res, print, tag)
            }.value
            guard account == email, email == Self.signedIn else { return }
            // A weight logged while this was in flight already replaced the tree.
            guard lastFingerprint == known else {
                fetchAgain = true
                return
            }
            switch answer {
            case .same(let tag):
                etag = tag
            case .failed(let text):
                errorText = text
            case .changed(let res, let print, let tag):
                if let err = res.error, res.machines == nil {
                    errorText = err
                }
                tree = res
                lastFingerprint = print
                etag = tag
            }
        } catch {
            errorText = error.localizedDescription
        }
    }

    private enum Answer {
        case same(String?)
        case changed(FitnessTreeResponse, Data, String?)
        case failed(String)
    }

    /// Paint the copy saved by the last session while the network answers.
    private func showSavedTree(email: String) async {
        guard !email.isEmpty else { return }
        let saved = await Task.detached(priority: .userInitiated) { () -> (FitnessTreeResponse, Data, String?)? in
            guard let entry = await PrivateDiskCache.shared.read(account: email, path: Self.path),
                  let tree = try? JSONDecoder().decode(FitnessTreeResponse.self, from: entry.body)
            else { return nil }
            return (tree, PayloadFingerprint.of(entry.body), entry.etag)
        }.value
        guard let saved, tree == nil, account == email else { return }
        (tree, lastFingerprint, etag) = (saved.0, saved.1, saved.2)
        if isLoading { isLoading = false }
    }

    @discardableResult
    func appendWeights(machineId: String, weights: [Double], token: String) async -> [FitnessPendingEntry] {
        do {
            let res: FitnessEntriesResponse = try await APIClient.shared.request(
                "api/fitness/entries",
                method: "POST",
                body: FitnessEntriesBody(machineId: machineId, weights: weights),
                bearer: token
            )
            if let tree = res.tree {
                self.tree = tree
                // This tree did not come from the data call, so its tag is unknown.
                lastFingerprint = nil
                etag = nil
            } else {
                await load(token: token)
            }
            return res.created ?? []
        } catch {
            errorText = error.localizedDescription
            return []
        }
    }

    func ensureAgent(token: String) async -> String? {
        if let agentSessionId { return agentSessionId }
        do {
            let res: FitnessAgentStartResponse = try await APIClient.shared.request(
                "api/fitness/agent/start",
                method: "POST",
                body: FitnessEmptyBody(),
                bearer: token
            )
            agentSessionId = res.sessionId
            return res.sessionId
        } catch {
            errorText = error.localizedDescription
            return nil
        }
    }

    func sendAgent(
        message: String,
        machineId: String?,
        machineName: String?,
        token: String
    ) async {
        agentBusy = true
        agentReply = nil
        defer { agentBusy = false }
        guard let sid = await ensureAgent(token: token) else { return }
        do {
            let res: FitnessAgentMessageResponse = try await APIClient.shared.request(
                "api/fitness/agent/message",
                method: "POST",
                body: FitnessAgentMessageBody(
                    sessionId: sid,
                    message: message,
                    machineId: machineId,
                    machineName: machineName
                ),
                bearer: token
            )
            agentReply = res.reply
            await load(token: token)
        } catch {
            errorText = error.localizedDescription
        }
    }
}

private struct FitnessEmptyBody: Encodable {}
