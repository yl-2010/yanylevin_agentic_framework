import Combine
import Foundation

/// One agent thread: transcript, send, poll, resume, drafts, and the local copy.
///
/// The Chat tab builds this with `origin: nil`, so the UserDefaults key stays
/// `edu-chat-v1:<email>` (`edu-chat-v1:jype:<email>` on JYPE). A Write panel
/// passes `origin: "write"` and stores under `write-chat-v1:<email>`. Two
/// controllers do not share that key, the poll loop, or the visible transcript.
///
/// Chat and JYPE `POST .../agent/start` bodies stay `{}`. The jype route already
/// pins the workspace. A write origin sends `workspace` and `origin` on start,
/// and loads history with `?origin=`.
///
/// O5: `AgentThreadController(base: "api/home", workspace: "write", origin: "write", sessionId: nil)`.
/// `sessionId` focuses an existing thread. Call `resumePersistedChat` once a
/// token is available, and `setAccountEmail` before the local copy can be written.
/// `runLiveUpdates` follows `GET <base>/events` and reloads this thread only.
/// The Chat tab does not use that. `EducationStore` keeps the education SSE and
/// calls `reloadAfterExternalSSE`.
@MainActor
final class AgentThreadController: ObservableObject {
    /// `api/home` or `api/jype`. No leading slash.
    var base: String
    var workspace: String
    /// `nil` for the Chat tab. `"write"` for the Write panel.
    var origin: String?
    weak var draftStore: ChatDraftStore?
    /// Fired when a state snapshot or this controller's own SSE carries a navigate.
    var onNavigate: ((AgentEducationNavigate?) -> Void)?
    /// Fired when a thread call sets an error string. The education tree uses its own.
    var onErrorText: ((String) -> Void)?

    @Published private(set) var messages: [ChatMessage] = []
    @Published private(set) var sessionId: String?
    @Published private(set) var busy = false
    @Published private(set) var workingLabel = "Working"
    @Published private(set) var pendingSends: [AgentPendingSend] = []
    @Published private(set) var chatHistory: [AgentChatListItem] = []
    @Published private(set) var chatHistoryLoading = false
    @Published private(set) var navigate: AgentEducationNavigate?
    @Published private(set) var errorText: String?

    private let sse = MacSSEClient()
    private var liveToken: String?
    private var sseReloadTask: Task<Void, Never>?
    private var agentPollTask: Task<Void, Never>?
    private var persistAgentChatTask: Task<Void, Never>?
    private var persistEmail: String?
    /// Bumped when the visible thread changes so in-flight polls and resumes
    /// cannot paint an older chat.
    private var agentViewGen = 0
    /// True while `startNewChat` is replacing the visible thread. A resume
    /// must not paint the previous session over the blank one.
    private var startingNewChat = false
    /// Queued bubble held before the server assigned a queueId.
    private var pendingQueueInterruptID: UUID?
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

    /// Chat and JYPE keep an empty object. Write sends workspace and origin.
    private func startBody() -> any Encodable {
        let ws = workspace.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedOrigin = origin?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if trimmedOrigin.isEmpty && (ws.isEmpty || ws == "jype") {
            return ThreadEmptyBody()
        }
        return ThreadStartBody(
            workspace: ws.isEmpty ? nil : ws,
            origin: trimmedOrigin.isEmpty ? nil : trimmedOrigin
        )
    }

    /// Write resumes move the Write focus, not the Chat tab's.
    private func resumeBody(sessionId: String) -> any Encodable {
        guard origin == "write" else { return AgentResumeBody(sessionId: sessionId) }
        return ThreadResumeBody(sessionId: sessionId, workspace: "write")
    }

    /// Debounced persist for poll and SSE merges. The snapshot is taken when the wait fires.
    private func persistAgentChat() {
        persistAgentChatTask?.cancel()
        persistAgentChatTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 500_000_000)
            guard let self, !Task.isCancelled else { return }
            self.persistAgentChatNow()
        }
    }

    private func persistAgentChatNow() {
        persistAgentChatTask?.cancel()
        persistAgentChatTask = nil
        guard let email = persistEmail, !email.isEmpty else { return }
        let currentSession = sessionId
        let settled = messages.filter { !$0.pending }
        // A nil sessionId (fresh thread, or /agent/start failed) must omit the key.
        // `nil as Any` becomes NSNull and UserDefaults throws, which crashed
        // every lock-screen and toggle new-chat entry.
        var payload: [String: Any] = [
            "messages": settled.map { msg -> [String: Any] in
                var row: [String: Any] = ["role": msg.role, "content": msg.content]
                if msg.queued { row["queued"] = true }
                if let queueId = msg.queueId, !queueId.isEmpty {
                    row["queueId"] = queueId
                }
                if !msg.widgets.isEmpty,
                   let data = try? APIClient.encoder.encode(msg.widgets),
                   let obj = try? JSONSerialization.jsonObject(with: data)
                {
                    row["widgets"] = obj
                }
                if !msg.files.isEmpty,
                   let data = try? APIClient.encoder.encode(msg.files),
                   let obj = try? JSONSerialization.jsonObject(with: data)
                {
                    row["files"] = obj
                }
                if let mailFrom = msg.mailFrom, !mailFrom.isEmpty {
                    row["mailFrom"] = mailFrom
                }
                return row
            },
        ]
        if let currentSession, !currentSession.isEmpty {
            payload["sessionId"] = currentSession
        }
        UserDefaults.standard.set(payload, forKey: localStorageKey(email: email))
    }

    private func clearPersistedAgentChat() {
        persistAgentChatTask?.cancel()
        persistAgentChatTask = nil
        guard let email = persistEmail, !email.isEmpty else { return }
        UserDefaults.standard.removeObject(forKey: localStorageKey(email: email))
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
                mailFrom: (mailFrom?.isEmpty == false) ? mailFrom : nil
            )
        }
        // Keep SwiftUI identities stable across poll and SSE snapshots so MapKit
        // tiles and carousel state are not torn down on every Working tick.
        // Pending sends are not on the server yet: keep them out of the index
        // match and pinned to the tail until their POST returns.
        let settled = messages.filter { !$0.pending }
        var merged: [ChatMessage] = incoming.enumerated().map { index, msg in
            guard index < settled.count else { return msg }
            var next = msg
            next.id = settled[index].id
            return next
        }
        merged.append(contentsOf: messages.filter(\.pending))
        guard merged != messages else {
            flushPendingQueueInterrupt()
            return
        }
        messages = merged
        persistAgentChat()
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
        if busy != running {
            busy = running
        }
        let next = running ? Self.displayWorkingLabel(rawLabel) : "Working"
        if workingLabel != next {
            workingLabel = next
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
        LiveActivityCoordinator.shared.scheduleSync()
    }

    /// SSE for this thread until the task is cancelled. Does not load the education tree.
    func runLiveUpdates(token: String) async {
        startLiveUpdates(token: token)
        defer { stopLiveUpdates() }
        while !Task.isCancelled {
            do {
                try await Task.sleep(nanoseconds: 20_000_000_000)
            } catch {
                break
            }
            guard !Task.isCancelled else { break }
        }
    }

    /// Follow `GET <base>/events`. A `change` reloads this thread and its chat list.
    func startLiveUpdates(token: String) {
        noteLiveToken(token)
        sse.start(path: api("events"), bearer: token) { [weak self] data in
            guard self?.ingestSSEPayload(data) != true else { return }
            self?.scheduleReloadFromSSE()
        }
    }

    func stopLiveUpdates() {
        sseReloadTask?.cancel()
        sseReloadTask = nil
        sse.stop()
        noteLiveToken(nil)
    }

    /// True when `data` was a Write `write` event. A stroke must not reload the chat.
    @discardableResult
    private func ingestSSEPayload(_ data: String) -> Bool {
        if WriteLiveEvents.ingest(data) { return true }
        guard !data.isEmpty, let raw = data.data(using: .utf8) else { return false }
        guard let payload = try? JSONDecoder().decode(ThreadSSEPayload.self, from: raw) else {
            return false
        }
        applyNavigate(payload.navigate)
        return false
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

    private func scheduleReloadFromSSE() {
        sseReloadTask?.cancel()
        sseReloadTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 250_000_000)
            guard let self, !Task.isCancelled, let token = self.liveToken else { return }
            await self.reloadAfterExternalSSE(token: token)
        }
    }

    /// One thread refresh after someone else's SSE bump. The Chat tab calls this
    /// from the education event stream so the tree reload stays on `EducationStore`.
    func reloadAfterExternalSSE(token: String) async {
        noteLiveToken(token)
        if let sid = sessionId, !sid.isEmpty {
            await refreshAgentState(token: token, sessionId: sid)
        }
        if !chatHistory.isEmpty {
            await loadChatList(token: token)
        }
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
        sessionId = nil
        messages = []
        busy = false
        workingLabel = "Working"
        clearPersistedAgentChat()
    }

    private func refreshAgentState(token: String, sessionId sid: String) async {
        noteLiveToken(token)
        do {
            let state: AgentStateResponse = try await APIClient.shared.request(
                api("agent/state"),
                bearer: token,
                query: [URLQueryItem(name: "sessionId", value: sid)]
            )
            // Ignore in-flight polls after the user switched threads.
            guard sessionId == sid else { return }
            let nextSid = state.sessionId ?? sid
            if sessionId != nextSid {
                sessionId = nextSid
                persistAgentChatNow()
            }
            applyWireMessages(state.messages)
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
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 2_000_000_000)
                guard let self, !Task.isCancelled else { return }
                guard let sid = self.sessionId else { return }
                await self.refreshAgentState(token: token, sessionId: sid)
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
            viewGen: agentViewGen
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
        var targetSession = ticket.sessionId
        if targetSession == nil {
            targetSession = await startSessionForSend(ticket, token: token)
        }
        guard let sid = targetSession else {
            failAgentSend(ticket, error: nil)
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
                    draftId: draftId
                ),
                bearer: token
            )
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

    /// `agent/start` for a send from a blank thread. Only adopts the session
    /// if the user is still looking at that blank thread.
    private func startSessionForSend(_ ticket: AgentSendTicket, token: String) async -> String? {
        noteLiveToken(token)
        do {
            let res: AgentStartResponse = try await APIClient.shared.request(
                api("agent/start"),
                method: "POST",
                body: startBody(),
                bearer: token
            )
            guard let sid = res.sessionId, !sid.isEmpty else {
                reportError(res.error ?? "Could not start home agent.")
                return nil
            }
            if ticket.viewGen == agentViewGen, sessionId == nil {
                sessionId = sid
                persistAgentChatNow()
            }
            return sid
        } catch {
            reportError(error.localizedDescription)
            return nil
        }
    }

    private func failAgentSend(_ ticket: AgentSendTicket, error: Error?) {
        pendingSends.removeAll { $0.id == ticket.messageID }
        guard ticket.viewGen == agentViewGen else { return }
        messages.removeAll { $0.id == ticket.messageID }
        let message: String
        if let error, case let APIError.http(code, _) = error, code == 429 {
            message = "Queue full (max 8). Wait for a reply before sending more."
        } else {
            message = "Home agent unavailable (Mac / Cursor offline)."
        }
        messages.append(ChatMessage(role: "assistant", content: message))
        persistAgentChatNow()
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
        defer {
            if gen == agentViewGen {
                startingNewChat = false
            }
        }
        do {
            let res: AgentStartResponse = try await APIClient.shared.request(
                api("agent/start"),
                method: "POST",
                body: startBody(),
                bearer: token
            )
            guard gen == agentViewGen else { return }
            if let sid = res.sessionId, !sid.isEmpty {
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

    func loadChatList(token: String) async {
        noteLiveToken(token)
        if chatHistory.isEmpty {
            chatHistoryLoading = true
        }
        defer { chatHistoryLoading = false }
        do {
            let res: AgentChatListResponse = try await APIClient.shared.request(
                api("agent/chats"),
                bearer: token,
                query: chatListQuery
            )
            chatHistory = res.chats ?? []
            if let drafts = res.drafts {
                draftStore?.ingest(drafts)
            }
        } catch {
            if chatHistory.isEmpty {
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

private struct ThreadEmptyBody: Encodable {}

private struct ThreadStartBody: Encodable {
    var workspace: String?
    var origin: String?

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        if let workspace, !workspace.isEmpty {
            try c.encode(workspace, forKey: .workspace)
        }
        if let origin, !origin.isEmpty {
            try c.encode(origin, forKey: .origin)
        }
    }

    private enum CodingKeys: String, CodingKey {
        case workspace, origin
    }
}

private struct ThreadResumeBody: Encodable {
    let sessionId: String
    let workspace: String
}

private struct ThreadSSEPayload: Decodable {
    let navigate: AgentEducationNavigate?
}
