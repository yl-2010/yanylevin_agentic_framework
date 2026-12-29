import Foundation

/// Keeps the Lock Screen and the widgets current while the app is off screen.
///
/// The screens stop their streams and polls in the background. This holds one
/// event stream instead, and asks only for what an event names: the running
/// agents (a few hundred bytes) or the slim tree the widgets read, which is
/// mostly a 304. iOS suspends the app unless location keeps it running, and a
/// suspended app does none of this.
@MainActor
final class BackgroundFeed {
    private static let path = "api/home/events"
    /// The server may answer from a copy up to 20s old, so the read right after an
    /// event can miss that very change. The second one does not.
    private static let serverCopyAge: TimeInterval = 21
    private static let labelGap: TimeInterval = 5
    private static let treeGap: TimeInterval = 5

    private let sse = MacSSEClient()
    private let syncAgents: () async -> Void
    private let syncClass: () async -> Void
    /// A run is on the Lock Screen.
    private let showsRuns: () -> Bool
    private var loop: Task<Void, Never>?
    private var token: String?
    private var agentsDue: Date?
    private var treeDue: Date?
    private var treeAgainDue: Date?
    private var lastAgentsAt = Date.distantPast
    private var lastTreeAt = Date.distantPast
    private var treeTag: String?
    private var shown: [String: String] = [:]

    init(
        syncAgents: @escaping () async -> Void,
        syncClass: @escaping () async -> Void,
        showsRuns: @escaping () -> Bool
    ) {
        self.showsRuns = showsRuns
        self.syncAgents = syncAgents
        self.syncClass = syncClass
    }

    var isRunning: Bool { loop != nil }

    func start(token: String) {
        if isRunning, self.token == token { return }
        stop()
        self.token = token
        // The screens wrote the widget copy last, so the tag no longer fits it.
        treeTag = nil
        lastTreeAt = Date()
        lastAgentsAt = Date()
        agentsDue = Date().addingTimeInterval(2)
        sse.start(path: Self.path, bearer: token) { [weak self] event in self?.handle(event) }
        run()
    }

    func stop() {
        sse.stop()
        loop?.cancel()
        loop = nil
        token = nil
        agentsDue = nil
        treeDue = nil
        treeAgainDue = nil
        shown = [:]
    }

    private func handle(_ event: MacLiveEvent) {
        switch event {
        case .ready, .resync:
            agentsSoon(0.25)
            treeSoon()
        case .chat(let event):
            // A subagent's work shows under its chat.
            if let sid = event.sessionId, event.parent == nil {
                chatMoved(sid, status: event.status ?? "", label: event.workingLabel ?? "")
            }
            if event.ended == true { treeSoon() }
        case .change(let change):
            if change.isAgent { chatMoved(change.sessionId, status: change.status, label: change.workingLabel ?? "") }
            if change.touchesHomeTree { treeSoon() }
        case .chats, .write:
            break
        }
    }

    /// A start or a finish shows at once. A new label waits a little, because a busy
    /// turn changes it many times a minute.
    private func chatMoved(_ sid: String, status: String, label: String) {
        let next = status == "running" ? "running|\(label)" : status
        let last = shown[sid]
        guard next != last else { return }
        shown[sid] = next
        let onlyLabel = status == "running" && last?.hasPrefix("running|") == true
        agentsSoon(onlyLabel ? max(0.25, Self.labelGap - Date().timeIntervalSince(lastAgentsAt)) : 0.25)
    }

    private func agentsSoon(_ wait: TimeInterval) {
        agentsDue = min(agentsDue ?? .distantFuture, Date().addingTimeInterval(wait))
        run()
    }

    private func treeSoon() {
        let wait = max(0.5, Self.treeGap - Date().timeIntervalSince(lastTreeAt))
        treeDue = min(treeDue ?? .distantFuture, Date().addingTimeInterval(wait))
        treeAgainDue = Date().addingTimeInterval(Self.serverCopyAge)
        run()
    }

    /// Reads that no event asked for. An older server says too little on its stream,
    /// and there may be no stream at all.
    private var safetyGap: TimeInterval { MacSSEClient.carriesChats(path: Self.path) ? 50 : 20 }

    private func run() {
        guard token != nil else { return }
        loop?.cancel()
        loop = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, let token = self.token else { return }
                // Signed out, or another account.
                guard AppGroupStore.token == token else { return self.stop() }
                let gap = self.safetyGap
                // A lost finish must not stay on the Lock Screen.
                let agentsGap = self.showsRuns() ? 15 : gap
                let agents = min(self.agentsDue ?? .distantFuture, self.lastAgentsAt.addingTimeInterval(agentsGap))
                let tree = min(
                    self.treeDue ?? .distantFuture,
                    self.treeAgainDue ?? .distantFuture,
                    self.lastTreeAt.addingTimeInterval(gap)
                )
                let wait = min(agents, tree).timeIntervalSinceNow
                if wait > 0 {
                    try? await Task.sleep(for: .seconds(wait))
                    if Task.isCancelled { return }
                }
                // An event during a read only moves a due date, and must not stop the read.
                let now = Date()
                await Task { @MainActor in
                    if agents <= now { await self.readAgents() }
                    if tree <= now { await self.readTree() }
                }.value
            }
        }
    }

    private func readAgents() async {
        agentsDue = nil
        lastAgentsAt = Date()
        await syncAgents()
    }

    private func readTree() async {
        guard let token else { return }
        let started = Date()
        treeDue = nil
        if let again = treeAgainDue, again <= started { treeAgainDue = nil }
        lastTreeAt = started
        guard let (data, http) = try? await APIClient.shared.requestRaw(
            "api/home/data",
            bearer: token,
            query: [URLQueryItem(name: "widget", value: "1")],
            timeout: 20,
            etag: treeTag
        ), self.token == token, AppGroupStore.token == token else { return }
        if (200..<300).contains(http.statusCode) {
            await Task.detached(priority: .utility) { AppGroupStore.cacheEducationData(data) }.value
            treeTag = http.value(forHTTPHeaderField: "Etag")
            await syncClass()
        }
    }
}
