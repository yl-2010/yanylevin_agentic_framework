import Combine
import Foundation
import UIKit

/// One agent thread: transcript, send, poll, resume, drafts, and the local copy.
///
/// The Chat tab builds this with `origin: nil`, so the UserDefaults key stays
/// `edu-chat-v1:<email>` (`edu-chat-v1:jype:<email>` on JYPE). A Write panel
/// passes `origin: "write"` and stores under `write-chat-v1:<email>`. Two
/// controllers do not share that key, the poll loop, or the visible transcript.
///
/// Chat and JYPE start and message bodies carry `modelChoice`, what `modelStore`
/// shows. The jype route already pins the workspace. A write origin sends
/// `workspace` and `origin` on start, and loads history with `?origin=`. Write
/// has no selector and sends no choice.
///
/// O5: `AgentThreadController(base: "api/home", workspace: "write", origin: "write", sessionId: nil)`.
/// `sessionId` focuses an existing thread. Call `resumePersistedChat` once a
/// token is available, and `setAccountEmail` before the local copy can be written.
/// `runLiveUpdates` follows `GET <base>/events` and reloads this thread only.
/// The Chat tab does not use that. `EducationStore` keeps the education SSE and
/// passes each event to `handle`.
@MainActor
final class AgentThreadController: ObservableObject {
    /// `api/home` or `api/jype`. No leading slash.
    var base: String
    var workspace: String {
        didSet { if choosesModel { modelStore.setAccount(email: persistEmail, workspace: workspace) } }
    }
    /// `nil` for the Chat tab. `"write"` for the Write panel.
    var origin: String?
    weak var draftStore: ChatDraftStore?
    /// Fired when a state snapshot or this controller's own SSE carries a navigate.
    var onNavigate: ((AgentEducationNavigate?) -> Void)?
    /// Fired when a thread call sets an error string. The education tree uses its own.
    var onErrorText: ((String) -> Void)?

    @Published private(set) var messages: [ChatMessage] = [] {
        didSet { messageRevision &+= 1 }
    }
    @Published private(set) var sessionId: String? {
        didSet {
            guard oldValue != sessionId else { return }
            modelStore.open(sessionId: sessionId)
            reloadModelOptions()
        }
    }
    @Published private(set) var busy = false
    @Published private(set) var workingLabel = "Working"
    @Published private(set) var pendingSends: [AgentPendingSend] = []
    @Published private(set) var chatHistory: [AgentChatListItem] = []
    @Published private(set) var chatHistoryLoading = false
    @Published private(set) var navigate: AgentEducationNavigate?
    @Published private(set) var errorText: String?

    /// Models and the open chat's choice. Not republished here: the bar watches it.
    let modelStore = AgentModelStore()
    private var modelLoad: Task<Void, Never>?
    private let sse = MacSSEClient()
    private var liveToken: String?
    private var stateReloadTask: Task<Void, Never>?
    private var listReloadTask: Task<Void, Never>?
    private var draftReloadTask: Task<Void, Never>?
    private var stateFetch: (sid: String, task: Task<Void, Never>)?
    private var stateFetchAgain = false
    private var listFetch: Task<Void, Never>?
    private var listFetchAgain = false
    /// Last answers and their ETags. An unchanged reply reuses them.
    private var lastState: (sid: String, etag: String?, state: AgentStateResponse, messageRevision: Int)?
    private var lastList: (path: String, etag: String?, response: AgentChatListResponse)?
    private var lastListFetchAt = Date.distantPast
    private var lastAgentEventAt: Date?
    /// Counts every change to `messages`, so an unchanged reply can skip the merge.
    private var messageRevision = 0
    private static let listGap: TimeInterval = 3
    private static let livePoll: Duration = .seconds(8)
    private static let blindPoll: Duration = .seconds(2)
    private var agentPollTask: Task<Void, Never>?
    private var persistEmail: String?
    /// Bumped when the visible thread changes so in-flight polls and resumes
    /// cannot paint an older chat.
    private var agentViewGen = 0
    /// True while `startNewChat` is replacing the visible thread. A resume
    /// must not paint the previous session over the blank one.
    private var startingNewChat = false
    /// Queued bubble held before the server assigned a queueId.
    private var pendingQueueInterruptID: UUID?
    /// Errors whose message is on its way again.
    private var retrying: Set<String> = []
    private var lastIngestedNavigateKey = ""

    var isStartingNewChat: Bool { startingNewChat }

    var queuedMessageCount: Int {
        messages.filter(\.queued).count
    }

    var isQueueFull: Bool {
        queuedMessageCount >= 8
    }

    init(
        base: String = "api/home",
        workspace: String = "",
        origin: String? = nil,
        sessionId: String? = nil
    ) {
        self.base = base
        self.workspace = workspace
        let trimmedOrigin = origin?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.origin = (trimmedOrigin?.isEmpty == false) ? trimmedOrigin : nil
        let sid = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.sessionId = (sid?.isEmpty == false) ? sid : nil
    }

    /// Local transcript key. Write does not use `edu-chat-v1`.
    static func localStorageKey(workspace: String, origin: String?, email: String) -> String {
        let trimmedOrigin = origin?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let ws = workspace.trimmingCharacters(in: .whitespacesAndNewlines)
        let prefix = (trimmedOrigin == "write" || ws == "write") ? "write-chat-v1" : "edu-chat-v1"
        let scope = ws == "jype" ? "jype:" : ""
        return "\(prefix):\(scope)\(email.lowercased())"
    }

    func localStorageKey(email: String) -> String {
        Self.localStorageKey(workspace: workspace, origin: origin, email: email)
    }

    /// Remember the signed-in email. Empty values are ignored, matching the old store.
    func setAccountEmail(_ email: String?) {
        guard let email else { return }
        let trimmed = email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !trimmed.isEmpty else { return }
        persistEmail = trimmed
        if choosesModel { modelStore.setAccount(email: trimmed, workspace: workspace) }
    }

    /// Only the Chat tab and JYPE have a selector.
    private var choosesModel: Bool {
        let ws = workspace.trimmingCharacters(in: .whitespacesAndNewlines)
        return origin != "write" && ws != "write"
    }

    /// Asks which models are open to this person, and what this chat is on.
    func reloadModelOptions() {
        guard choosesModel, let token = liveToken else { return }
        modelStore.setAccount(email: persistEmail, workspace: workspace)
        modelLoad?.cancel()
        modelLoad = Task { [base, modelStore] in
            await modelStore.load(base: base, token: token)
        }
    }

    /// Token for queued-bubble promotion when the next snapshot arrives.
    /// Pass nil when the owning live session stops.
    func noteLiveToken(_ token: String?) {
        if let token, !token.isEmpty {
            liveToken = token
        } else {
            liveToken = nil
        }
    }

    private func api(_ suffix: String) -> String {
        let root = base.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        return "\(root)/\(suffix)"
    }

    private func reportError(_ text: String) {
        if errorText != text {
            errorText = text
        }
        onErrorText?(text)
    }

    private var chatListQuery: [URLQueryItem] {
        let trimmed = origin?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !trimmed.isEmpty else { return [] }
        return [URLQueryItem(name: "origin", value: trimmed)]
    }

    /// Chat and JYPE send the model choice. Write sends workspace and origin.
    private func startBody(_ choice: AgentModelChoice?) -> ThreadStartBody {
        let ws = workspace.trimmingCharacters(in: .whitespacesAndNewlines)
        return ThreadStartBody(
            workspace: ws == "jype" ? nil : ws,
            origin: origin,
            modelChoice: choice
        )
    }

    /// Write resumes move the Write focus, not the Chat tab's.
    private func resumeBody(sessionId: String) -> any Encodable {
        guard origin == "write" else { return AgentResumeBody(sessionId: sessionId) }
        return ThreadResumeBody(sessionId: sessionId, workspace: "write")
    }

    /// Remember the open thread. The transcript stays on the Mac.
    /// It used to be copied here on every bubble, unencrypted, and nothing read it.
    private func persistAgentChatNow() {
        guard let email = persistEmail, !email.isEmpty else { return }
        // A nil sessionId (fresh thread, or /agent/start failed) must omit the key.
        // `nil as Any` becomes NSNull and UserDefaults throws, which crashed
        // every lock-screen and toggle new-chat entry.
        var payload: [String: Any] = [:]
        if let sessionId, !sessionId.isEmpty {
            payload["sessionId"] = sessionId
        }
        let key = localStorageKey(email: email)
        if let stored = UserDefaults.standard.dictionary(forKey: key),
           NSDictionary(dictionary: stored).isEqual(to: payload) {
            return
        }
        UserDefaults.standard.set(payload, forKey: key)
    }

    private func clearPersistedAgentChat() {
        guard let email = persistEmail, !email.isEmpty else { return }
        UserDefaults.standard.removeObject(forKey: localStorageKey(email: email))
    }

    /// Sign-out. Older builds stored whole transcripts under these keys. Model
    /// picks have their own key and stay.
    static func forgetStoredChats(defaults: UserDefaults = .standard) {
        for key in defaults.dictionaryRepresentation().keys
        where key.hasPrefix("edu-chat-v1:") || key.hasPrefix("write-chat-v1:") {
            defaults.removeObject(forKey: key)
        }
    }

    private func applyWireMessages(_ list: [AgentChatWireMessage]?) {
        guard let list else { return }
        let incoming: [ChatMessage] = list.compactMap { row in
            guard let role = row.role, role == "user" || role == "assistant" else {
                return nil
            }
            let queueId = row.queueId?.trimmingCharacters(in: .whitespacesAndNewlines)
            let mailFrom = row.mailFrom?.trimmingCharacters(in: .whitespacesAndNewlines)
            return ChatMessage(
                role: role,
                content: row.content ?? "",
                queued: row.queued == true,
                queueId: (queueId?.isEmpty == false) ? queueId : nil,
                widgets: row.widgets ?? [],
                files: row.files ?? [],
                mailFrom: (mailFrom?.isEmpty == false) ? mailFrom : nil,
                retry: row.retry
            )
        }
        // Keep SwiftUI identities stable across poll and SSE snapshots so MapKit
        // tiles and carousel state are not torn down on every Working tick.
        // Pending sends are not on the server yet: keep them out of the index
        // match and pinned to the tail until their POST returns.
        let settled = messages.filter { !$0.pending && !$0.notice }
        var merged: [ChatMessage] = incoming.enumerated().map { index, msg in
            guard index < settled.count else { return msg }
            var next = msg
            next.id = settled[index].id
            return next
        }
        merged.append(contentsOf: messages.filter { $0.pending || $0.notice })
        guard merged != messages else {
            flushPendingQueueInterrupt()
            return
        }
        messages = merged
        flushPendingQueueInterrupt()
    }

    /// Hold-to-release on a queued bubble. If the server has not assigned an id
    /// yet, remember the bubble and promote when the next snapshot arrives.
    func interruptQueued(messageID: UUID, token: String) async {
        noteLiveToken(token)
        guard let msg = messages.first(where: { $0.id == messageID }) else { return }
        guard msg.role == "user", msg.queued else { return }
        if let queueId = msg.queueId, !queueId.isEmpty {
            pendingQueueInterruptID = nil
            await promoteQueuedTurn(queueId: queueId, token: token)
            return
        }
        pendingQueueInterruptID = messageID
    }

    private func flushPendingQueueInterrupt() {
        guard let pending = pendingQueueInterruptID else { return }
        guard let msg = messages.first(where: { $0.id == pending }) else {
            pendingQueueInterruptID = nil
            return
        }
        guard msg.queued, let queueId = msg.queueId, !queueId.isEmpty else { return }
        pendingQueueInterruptID = nil
        guard let token = liveToken else { return }
        Task { await promoteQueuedTurn(queueId: queueId, token: token) }
    }

    private func promoteQueuedLocally(queueId: String) {
        guard let index = messages.firstIndex(where: {
            $0.queued && $0.queueId == queueId
        }) else { return }
        var msg = messages.remove(at: index)
        msg.queued = false
        msg.queueId = nil
        if let firstQueued = messages.firstIndex(where: \.queued) {
            messages.insert(msg, at: firstQueued)
        } else {
            messages.append(msg)
        }
    }

    private func promoteQueuedTurn(queueId: String, token: String) async {
        noteLiveToken(token)
        guard let sid = sessionId, !sid.isEmpty else { return }
        let previous = messages
        promoteQueuedLocally(queueId: queueId)
        do {
            let res: AgentMessageResponse = try await APIClient.shared.request(
                api("agent/interrupt-queued"),
                method: "POST",
                body: AgentInterruptQueuedBody(sessionId: sid, queueId: queueId),
                bearer: token
            )
            applyWireMessages(res.messages)
            applyAgentRunState(status: res.status ?? "running", workingLabel: res.workingLabel)
            startAgentPolling(token: token)
        } catch {
            if case let APIError.http(code, _) = error, code == 404 {
                await refreshAgentState(token: token, sessionId: sid)
                return
            }
            messages = previous
            messages.append(
                ChatMessage(
                    role: "assistant",
                    content: "Could not interrupt with that message."
                )
            )
            persistAgentChatNow()
        }
    }

    private static func displayWorkingLabel(_ raw: String?) -> String {
        var s = (raw ?? "Working").trimmingCharacters(in: .whitespacesAndNewlines)
        if s.isEmpty { s = "Working" }
        if s.hasSuffix("...") { s.removeLast(3) }
        if s.hasSuffix("…") { s.removeLast() }
        s = s.trimmingCharacters(in: .whitespaces)
        return s.isEmpty ? "Working" : s
    }

    private func applyAgentRunState(status: String?, workingLabel rawLabel: String?) {
        let running = status == "running"
        var changed = busy != running
        if changed {
            busy = running
        }
        let next = running ? Self.displayWorkingLabel(rawLabel) : "Working"
        if workingLabel != next {
            workingLabel = next
            changed = true
        }
        if let sid = sessionId,
           let i = chatHistory.firstIndex(where: { $0.sessionId == sid }) {
            if running {
                if !chatHistory[i].working {
                    chatHistory[i].working = true
                }
                if chatHistory[i].unread {
                    chatHistory[i].unread = false
                }
            } else if chatHistory[i].working {
                chatHistory[i].working = false
                // Unread comes from the server list. Working stays on this row
                // until that reload. Orchestrator and subagent threads stay
                // read unless this thread was typed in from the app.
                if let token = liveToken, !chatHistory.isEmpty {
                    Task { await loadChatList(token: token) }
                }
            }
        }
        if changed || running { LiveActivityCoordinator.shared.scheduleSync() }
    }

    /// SSE for this thread until the task is cancelled. Does not load the education tree.
    func runLiveUpdates(token: String) async {
        startLiveUpdates(token: token)
        defer { stopLiveUpdates() }
        while !Task.isCancelled {
            do {
                try await Task.sleep(for: .seconds(3600))
            } catch {
                break
            }
        }
    }

    /// Follow `GET <base>/events`. A `change` reloads what it names.
    func startLiveUpdates(token: String) {
        noteLiveToken(token)
        sse.start(path: api("events"), bearer: token) { [weak self] event in
            guard let self else { return }
            switch event {
            // A stroke must not reload the chat.
            case .write(let data): WriteLiveEvents.ingest(data)
            case .resync: self.resync()
            case .change(let change):
                if let sid = self.sessionId, change.sessionId == sid {
                    self.applyNavigate(change.navigate)
                }
                self.handle(change)
            }
        }
    }

    func stopLiveUpdates() {
        cancelReloads()
        sse.stop()
        noteLiveToken(nil)
    }

    private func applyNavigate(_ nav: AgentEducationNavigate?) {
        guard let nav else { return }
        let key = nav.dedupeKey
        if !key.isEmpty, key == lastIngestedNavigateKey { return }
        lastIngestedNavigateKey = key
        if navigate != nav {
            navigate = nav
        }
        onNavigate?(nav)
    }

    /// Refresh what one event names: the open thread, the chat list, or the drafts.
    /// The Chat tab passes events from `EducationStore`, which owns that stream.
    func handle(_ change: LiveChange) {
        if change.isAgent {
            lastAgentEventAt = Date()
            LiveActivityCoordinator.shared.scheduleSync()
            let sid = change.sessionId
            if sid.isEmpty || sid == sessionId { reloadStateSoon() }
            // A running row only changes its label, which the list does not show.
            // A start, a finish, or an unknown chat can move and rename rows.
            if change.status == "running",
               chatHistory.contains(where: { $0.sessionId == sid && $0.working }) {
                return
            }
            reloadListSoon()
        } else if change.isDraft {
            // The composer on this device already has its own draft.
            if draftStore?.hasLocalWork(change.draftId) == true { return }
            reloadDraftsSoon()
        } else if change.isTranscriptFile {
            // Every saved bubble also writes its file. The agent event covered it.
            if let lastAgentEventAt, Date().timeIntervalSince(lastAgentEventAt) < 2 { return }
            if let sid = sessionId, change.path.contains(sid) { reloadStateSoon() }
            reloadListSoon()
        }
    }

    /// Events may have been missed. Fetch the open thread and the list again.
    func resync() {
        reloadStateSoon()
        reloadListSoon()
        LiveActivityCoordinator.shared.scheduleSync()
    }

    private func reloadStateSoon() {
        guard stateReloadTask == nil else { return }
        stateReloadTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(250))
            guard let self, !Task.isCancelled else { return }
            self.stateReloadTask = nil
            guard let token = self.liveToken, let sid = self.sessionId, !sid.isEmpty else { return }
            await self.refreshAgentState(token: token, sessionId: sid)
        }
    }

    private func reloadListSoon() {
        guard listReloadTask == nil, !chatHistory.isEmpty else { return }
        // The server walks every chat file for this one, so bursts share it.
        let since = Date().timeIntervalSince(lastListFetchAt)
        let wait = max(0.25, Self.listGap - since)
        listReloadTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(wait))
            guard let self, !Task.isCancelled else { return }
            self.listReloadTask = nil
            guard let token = self.liveToken else { return }
            await self.loadChatList(token: token)
        }
    }

    private func reloadDraftsSoon() {
        guard draftReloadTask == nil, draftStore != nil else { return }
        draftReloadTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(1))
            guard let self, !Task.isCancelled else { return }
            self.draftReloadTask = nil
            guard let token = self.liveToken else { return }
            await self.draftStore?.reload(token: token)
        }
    }

    private func cancelReloads() {
        stateReloadTask?.cancel()
        stateReloadTask = nil
        listReloadTask?.cancel()
        listReloadTask = nil
        draftReloadTask?.cancel()
        draftReloadTask = nil
    }

    /// Download one file attached to a sent chat message, for Quick Look.
    func downloadChatFile(sessionId: String, name: String, token: String) async throws -> URL {
        let (data, http) = try await APIClient.shared.requestRaw(
            api("agent/file"),
            bearer: token,
            query: [
                URLQueryItem(name: "sessionId", value: sessionId),
                URLQueryItem(name: "name", value: name),
            ]
        )
        guard (200..<300).contains(http.statusCode) else {
            let msg = String(data: data, encoding: .utf8) ?? ""
            throw APIError.http(http.statusCode, String(msg.prefix(240)))
        }
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("chat-files", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let folder = dir.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let destName = URL(fileURLWithPath: name).lastPathComponent
        let dest = folder.appendingPathComponent(destName.isEmpty ? "file" : destName)
        try data.write(to: dest, options: .atomic)
        return dest
    }

    /// Refresh the chat already open in this process. Does not adopt the
    /// Mac's focused session, so a chat started on the website stays there.
    func resumeAgentChat(email: String?, token: String) async {
        noteLiveToken(token)
        if startingNewChat { return }
        setAccountEmail(email)
        guard let sid = sessionId, !sid.isEmpty else { return }
        await refreshAgentState(token: token, sessionId: sid)
    }

    private func clearLocalAgentChat() {
        stopAgentPolling()
        if let sessionId { modelStore.didLose(sessionId: sessionId) }
        sessionId = nil
        messages = []
        busy = false
        workingLabel = "Working"
        clearPersistedAgentChat()
    }

    /// One request at a time per thread, so an older answer cannot land on a newer
    /// one. A caller that needs news from after the running request gets a second
    /// one. A poll does not, so it passes `joins`.
    private func refreshAgentState(token: String, sessionId sid: String, joins: Bool = false) async {
        noteLiveToken(token)
        if let running = stateFetch, running.sid == sid {
            if !joins { stateFetchAgain = true }
            await running.task.value
            return
        }
        stateFetchAgain = false
        let task = Task { [weak self] in
            repeat {
                self?.stateFetchAgain = false
                await self?.fetchAgentState(token: token, sessionId: sid)
            } while self?.stateFetchAgain == true && self?.sessionId == sid
            if self?.stateFetch?.sid == sid { self?.stateFetch = nil }
        }
        stateFetch = (sid, task)
        await task.value
    }

    private func fetchAgentState(token: String, sessionId sid: String) async {
        let known = lastState?.sid == sid ? lastState : nil
        do {
            let (value, etag): (AgentStateResponse?, String?) = try await APIClient.shared.requestIfChanged(
                api("agent/state"),
                bearer: token,
                query: [URLQueryItem(name: "sessionId", value: sid)],
                etag: known?.etag
            )
            // Ignore in-flight polls after the user switched threads.
            guard sessionId == sid else { return }
            guard let state = value ?? known?.state else { return }
            // Nothing new on the server, and nothing changed here since that
            // answer was painted.
            let painted = value == nil && known?.messageRevision == messageRevision
            let nextSid = state.sessionId ?? sid
            if sessionId != nextSid {
                sessionId = nextSid
                persistAgentChatNow()
            }
            if !painted { applyWireMessages(state.messages) }
            lastState = (nextSid, etag, state, messageRevision)
            applyAgentRunState(status: state.status, workingLabel: state.workingLabel)
            applyNavigate(state.navigate)
            if busy {
                startAgentPolling(token: token)
            } else {
                stopAgentPolling()
            }
        } catch {
            guard sessionId == sid else { return }
            // Session expired or stopped on the Mac. Clear the transcript.
            if case let APIError.http(code, _) = error, code == 404 {
                clearLocalAgentChat()
            }
        }
    }

    private func startAgentPolling(token: String) {
        if agentPollTask != nil { return }
        agentPollTask = Task { [weak self] in
            var first = true
            while !Task.isCancelled {
                guard let path = self?.api("events") else { return }
                // Events carry the news while the stream is up. The poll only
                // catches the ones the API loses while it reconnects.
                let live = !first && MacSSEClient.isLive(path: path)
                first = false
                try? await Task.sleep(for: live ? Self.livePoll : Self.blindPoll)
                guard let self, !Task.isCancelled else { return }
                // Nobody is looking. The screen refreshes when the app returns,
                // and the Live Activity follows the run by itself.
                guard UIApplication.shared.applicationState != .background else {
                    self.agentPollTask = nil
                    return
                }
                guard let sid = self.sessionId else { return }
                await self.refreshAgentState(token: token, sessionId: sid, joins: true)
                if !self.busy { return }
            }
        }
    }

    private func stopAgentPolling() {
        agentPollTask?.cancel()
        agentPollTask = nil
    }

    /// Optimistic half of a send: the user bubble (pending, or queued behind a
    /// running turn) and the pending history row. No network, no Working state.
    func stageAgentSend(
        _ text: String,
        attachments: [PendingChatAttachment] = [],
        interrupt: Bool = false,
        draftId: String? = nil
    ) -> AgentSendTicket? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !attachments.isEmpty else { return nil }
        if !interrupt {
            guard !isQueueFull else { return nil }
        }
        messages.removeAll(where: \.notice)
        let willQueue = busy && !interrupt
        let files = attachments.map { item in
            ChatMessageFile(
                name: item.name,
                mimeType: item.mimeType,
                localData: item.data.isEmpty ? nil : item.data
            )
        }
        let msg = ChatMessage(
            role: "user",
            content: trimmed,
            queued: willQueue,
            files: files,
            pending: !willQueue
        )
        messages.append(msg)
        let title = ChatDraft.firstLine(trimmed)
            ?? attachments.first?.displayName
            ?? "New chat"
        pendingSends.append(
            AgentPendingSend(
                id: msg.id,
                draftId: draftId,
                sessionId: sessionId,
                title: title,
                started: ChatDraft.nowISO()
            )
        )
        persistAgentChatNow()
        return AgentSendTicket(
            messageID: msg.id,
            text: trimmed,
            attachments: attachments,
            interrupt: interrupt,
            draftId: draftId,
            sessionId: sessionId,
            viewGen: agentViewGen,
            modelChoice: choosesModel ? modelStore.choiceToSend : nil
        )
    }

    /// Network half. Working (orb, beams) starts only once the server accepts
    /// the turn. Returns false after restoring nothing but the error bubble.
    /// The caller puts the text back into the composer.
    func deliverAgentSend(
        _ ticket: AgentSendTicket,
        uiContext: AgentUiContext? = nil,
        token: String
    ) async -> Bool {
        noteLiveToken(token)
        let sid: String
        do {
            if let open = ticket.sessionId {
                sid = open
            } else {
                sid = try await startSessionForSend(ticket, token: token)
            }
        } catch {
            failAgentSend(ticket, error: error)
            return false
        }
        if let i = pendingSends.firstIndex(where: { $0.id == ticket.messageID }) {
            pendingSends[i].sessionId = sid
        }

        let files = await draftStore?.resolveUploads(ticket.attachments) ?? ticket.attachments
        let inline = files.filter { $0.serverFileId == nil && !$0.data.isEmpty }
        let payload: [AgentAttachmentPayload]? = inline.isEmpty
            ? nil
            : inline.map {
                AgentAttachmentPayload(
                    name: $0.name,
                    mimeType: $0.mimeType,
                    data: $0.data.base64EncodedString()
                )
            }
        let draftId = ticket.draftId.flatMap { id -> String? in
            let uploaded = files.contains { $0.serverFileId != nil }
            return uploaded || (draftStore?.serverMayHave(id) ?? false) ? id : nil
        }
        let context = uiContext ?? AgentUiContext(client: "ios", view: "chat", title: "Personal Agent")

        do {
            let res: AgentMessageResponse = try await APIClient.shared.request(
                api("agent/message"),
                method: "POST",
                body: AgentMessageBody(
                    sessionId: sid,
                    message: ticket.text,
                    attachments: payload,
                    uiContext: context,
                    interrupt: ticket.interrupt ? true : nil,
                    draftId: draftId,
                    modelChoice: ticket.modelChoice
                ),
                bearer: token
            )
            modelStore.didSend(sessionId: sid, with: ticket.modelChoice)
            let visible = ticket.viewGen == agentViewGen && self.sessionId == sid
            if visible {
                if let i = messages.firstIndex(where: { $0.id == ticket.messageID }) {
                    messages[i].pending = false
                }
                applyWireMessages(res.messages)
                if res.status == "running" || res.content == nil {
                    applyAgentRunState(status: "running", workingLabel: res.workingLabel)
                    startAgentPolling(token: token)
                } else if let reply = res.text {
                    // Sync path fallback. The 202 async API should not hit this.
                    if messages.last?.role != "assistant" {
                        messages.append(ChatMessage(role: "assistant", content: reply))
                    }
                    applyAgentRunState(status: "idle", workingLabel: nil)
                }
                persistAgentChatNow()
            }
            await loadChatList(token: token)
            pendingSends.removeAll { $0.id == ticket.messageID }
            return true
        } catch {
            failAgentSend(ticket, error: error)
            return false
        }
    }

    /// Send a message again that its model could not take, on the model picked
    /// now. The server holds its text and files, and moves it to the end of the
    /// chat. Asking twice is safe: the error is gone once the first is accepted.
    func retryMessage(_ id: String, uiContext: AgentUiContext? = nil, token: String) async {
        noteLiveToken(token)
        guard let sid = sessionId, !sid.isEmpty, retrying.insert(id).inserted else { return }
        defer { retrying.remove(id) }
        let gen = agentViewGen
        let choice = choosesModel ? modelStore.choiceToSend : nil
        messages.removeAll(where: \.notice)
        do {
            let res: AgentMessageResponse = try await APIClient.shared.request(
                api("agent/message"),
                method: "POST",
                body: AgentMessageBody(
                    sessionId: sid,
                    message: "",
                    attachments: nil,
                    uiContext: uiContext ?? AgentUiContext(client: "ios", view: "chat", title: "Personal Agent"),
                    modelChoice: choice,
                    retry: id,
                    clientId: "retry-\(id)"
                ),
                bearer: token
            )
            modelStore.didSend(sessionId: sid, with: choice)
            if gen == agentViewGen, sessionId == sid {
                applyWireMessages(res.messages)
                applyAgentRunState(status: res.status ?? "running", workingLabel: res.workingLabel)
                if busy { startAgentPolling(token: token) }
            }
            await loadChatList(token: token)
        } catch {
            // A limit may have just been reached. Show it on that model.
            if case APIError.refused = error { reloadModelOptions() }
            // The server may have taken it and lost the answer, or another device
            // got there first. The error is gone then, and there is nothing to say.
            await refreshAgentState(token: token, sessionId: sid)
            guard gen == agentViewGen, sessionId == sid,
                  messages.contains(where: { $0.retry?.id == id }) else { return }
            var said = Self.failure(for: error)
            said.notice = true
            messages.append(said)
        }
    }

    /// `agent/start` for a send from a blank thread. Only adopts the session
    /// if the user is still looking at that blank thread.
    private func startSessionForSend(_ ticket: AgentSendTicket, token: String) async throws -> String {
        noteLiveToken(token)
        do {
            let res: AgentStartResponse = try await APIClient.shared.request(
                api("agent/start"),
                method: "POST",
                body: startBody(ticket.modelChoice),
                bearer: token
            )
            guard let sid = res.sessionId, !sid.isEmpty else {
                throw APIError.offline(res.error ?? "Could not start home agent.")
            }
            modelStore.didStart(sessionId: sid, with: ticket.modelChoice)
            if ticket.viewGen == agentViewGen, sessionId == nil {
                sessionId = sid
                persistAgentChatNow()
            }
            return sid
        } catch {
            reportError(error.localizedDescription)
            throw error
        }
    }

    private func failAgentSend(_ ticket: AgentSendTicket, error: Error) {
        pendingSends.removeAll { $0.id == ticket.messageID }
        // A limit may have just been reached. Show it on that model.
        if case APIError.refused(let refusal) = error, refusal.code != "queue_full" {
            reloadModelOptions()
        }
        guard ticket.viewGen == agentViewGen else { return }
        messages.removeAll { $0.id == ticket.messageID }
        messages.append(Self.failure(for: error))
        persistAgentChatNow()
    }

    /// What the chat says after a send fails. The text goes back to the composer.
    static func failure(for error: Error) -> ChatMessage {
        let queueFull = "Queue full (max 8). Wait for a reply before sending more."
        switch error {
        case APIError.refused(let refusal) where refusal.code != "queue_full":
            var notice = ChatMessage(role: "assistant", content: error.localizedDescription)
            notice.notice = true
            return notice
        case APIError.refused, APIError.http(429, _):
            return ChatMessage(role: "assistant", content: queueFull)
        default:
            return ChatMessage(role: "assistant", content: "Home agent unavailable (Mac / Cursor offline).")
        }
    }

    /// Tear down the live Cursor agent for this thread. Prefer `startNewChat`
    /// so background work on the previous thread can finish.
    func stopAgent(token: String) async {
        noteLiveToken(token)
        let sid = sessionId
        clearLocalAgentChat()
        guard let sid else { return }
        _ = try? await APIClient.shared.requestRaw(
            api("agent/stop"),
            method: "POST",
            body: AgentStopBody(sessionId: sid),
            bearer: token
        )
    }

    /// Blank the visible thread without starting a server session.
    /// An empty `/agent/start` would replace the website's focused chat.
    func presentBlankChat() {
        agentViewGen += 1
        startingNewChat = false
        stopAgentPolling()
        busy = false
        workingLabel = "Working"
        messages = []
        sessionId = nil
        persistAgentChatNow()
    }

    /// Blank the visible thread immediately so a later resume cannot
    /// flash the previous chat. Call before `startNewChat` from the lock screen.
    func prepareNewChat() {
        agentViewGen += 1
        startingNewChat = true
        stopAgentPolling()
        busy = false
        workingLabel = "Working"
        messages = []
        sessionId = nil
        persistAgentChatNow()
    }

    /// Switch the UI to a blank thread. The previous session keeps running
    /// (including its queue) and stays in past chats.
    func startNewChat(token: String, force: Bool = false) async {
        noteLiveToken(token)
        if !startingNewChat {
            if !force, messages.isEmpty && !busy { return }
            prepareNewChat()
        }
        let gen = agentViewGen
        let choice = choosesModel ? modelStore.choiceToStart : nil
        defer {
            if gen == agentViewGen {
                startingNewChat = false
            }
        }
        do {
            let res: AgentStartResponse = try await APIClient.shared.request(
                api("agent/start"),
                method: "POST",
                body: startBody(choice),
                bearer: token
            )
            guard gen == agentViewGen else { return }
            if let sid = res.sessionId, !sid.isEmpty {
                modelStore.didStart(sessionId: sid, with: choice)
                sessionId = sid
            } else {
                sessionId = nil
            }
            persistAgentChatNow()
            await loadChatList(token: token)
        } catch {
            guard gen == agentViewGen else { return }
            sessionId = nil
            persistAgentChatNow()
            reportError(error.localizedDescription)
        }
    }

    /// One request at a time. A caller that arrives during one gets another after
    /// it, because its change may be newer than that answer.
    func loadChatList(token: String) async {
        noteLiveToken(token)
        if let running = listFetch {
            listFetchAgain = true
            await running.value
            return
        }
        listFetchAgain = false
        let task = Task { [weak self] in
            repeat {
                self?.listFetchAgain = false
                await self?.fetchChatList(token: token)
            } while self?.listFetchAgain == true
            self?.listFetch = nil
        }
        listFetch = task
        await task.value
    }

    private func fetchChatList(token: String) async {
        let path = api("agent/chats")
        if chatHistory.isEmpty, !chatHistoryLoading {
            chatHistoryLoading = true
        }
        defer { if chatHistoryLoading { chatHistoryLoading = false } }
        let known = lastList?.path == path ? lastList : nil
        do {
            let (value, etag): (AgentChatListResponse?, String?) = try await APIClient.shared.requestIfChanged(
                path,
                bearer: token,
                query: chatListQuery,
                etag: known?.etag
            )
            lastListFetchAt = Date()
            // The workspace changed while this was in flight.
            guard api("agent/chats") == path else { return }
            guard let res = value ?? known?.response else { return }
            lastList = (path, etag, res)
            let chats = res.chats ?? []
            if chatHistory != chats { chatHistory = chats }
            if let drafts = res.drafts {
                draftStore?.ingest(drafts)
            }
        } catch {
            if chatHistory.isEmpty, api("agent/chats") == path {
                reportError(error.localizedDescription)
            }
        }
    }

    func markChatRead(sessionId: String, token: String) async {
        noteLiveToken(token)
        let sid = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !sid.isEmpty else { return }
        if let i = chatHistory.firstIndex(where: { $0.sessionId == sid }),
           chatHistory[i].unread {
            chatHistory[i].unread = false
        }
        do {
            let _: AgentReadResponse = try await APIClient.shared.request(
                api("agent/read"),
                method: "POST",
                body: AgentReadBody(sessionId: sid),
                bearer: token
            )
        } catch {
            /* list refresh will catch up */
        }
    }

    func resumePersistedChat(sessionId: String, token: String) async {
        noteLiveToken(token)
        let sid = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !sid.isEmpty else { return }
        // Already on this chat. Refresh the open transcript so Working
        // shows when a turn is running.
        if self.sessionId == sid {
            await refreshAgentState(token: token, sessionId: sid)
            return
        }
        startingNewChat = false
        agentViewGen += 1
        let gen = agentViewGen
        stopAgentPolling()
        // Loading a past transcript is not an agent run. Keep Working hidden
        // unless the resumed session is actually running.
        busy = false
        do {
            let res: AgentStateResponse = try await APIClient.shared.request(
                api("agent/resume"),
                method: "POST",
                body: resumeBody(sessionId: sid),
                bearer: token
            )
            guard gen == agentViewGen else { return }
            self.sessionId = res.sessionId ?? sid
            messages = []
            applyWireMessages(res.messages)
            applyAgentRunState(status: res.status, workingLabel: res.workingLabel)
            if busy {
                startAgentPolling(token: token)
            }
            persistAgentChatNow()
        } catch {
            guard gen == agentViewGen else { return }
            applyAgentRunState(status: "idle", workingLabel: nil)
            reportError(error.localizedDescription)
        }
    }
}

private struct ThreadStartBody: Encodable {
    var workspace: String?
    var origin: String?
    var modelChoice: AgentModelChoice?

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        if let workspace, !workspace.isEmpty {
            try c.encode(workspace, forKey: .workspace)
        }
        if let origin, !origin.isEmpty {
            try c.encode(origin, forKey: .origin)
        }
        try c.encodeIfPresent(modelChoice, forKey: .modelChoice)
    }

    private enum CodingKeys: String, CodingKey {
        case workspace, origin, modelChoice
    }
}

private struct ThreadResumeBody: Encodable {
    let sessionId: String
    let workspace: String
}
