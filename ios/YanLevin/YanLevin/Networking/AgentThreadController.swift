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
/// `runLiveUpdates` follows `GET <base>/events` for this thread only.
/// The Chat tab does not use that. `EducationStore` keeps the education SSE and
/// passes each event to `handle`.
///
/// The transcript and the list follow docs/AGENT_SYNC.md. `copy` and `list` are
/// the server's copies with their revisions. `messages` is `copy` plus the
/// bubbles this device drew itself.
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

    @Published private(set) var messages: [ChatMessage] = []
    @Published private(set) var sessionId: String? {
        didSet {
            guard oldValue != sessionId else { return }
            modelStore.open(sessionId: sessionId)
            reloadModelOptions()
        }
    }
    /// The main agent is in a turn, so a message has to wait. Its subagents do not count.
    @Published private(set) var busy = false
    /// The main agent or any subagent under it is at work.
    @Published private(set) var working = false
    /// Direct subagents still at work, in the order they started.
    @Published private(set) var subagents: [SubagentRow] = []
    @Published private(set) var workingLabel = "Working"
    @Published private(set) var pendingSends: [AgentPendingSend] = []
    @Published private(set) var chatHistory: [AgentChatListItem] = []
    @Published private(set) var chatHistoryLoading = false
    @Published private(set) var navigate: AgentEducationNavigate?
    @Published private(set) var errorText: String?

    /// Models and the open chat's choice. Not republished here: the bar watches it.
    let modelStore: AgentModelStore
    private static let subagentPicks = UserDefaults(suiteName: "subagent-models") ?? .standard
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
    /// The server's copy of the open chat. Nil until a reply brings one.
    private var copy: ChatCopy?
    /// The server's copy of the list at `listPath`.
    private var list: ChatListCopy?
    private var listPath: String?
    /// ETags, for an older server that sends no revisions.
    private var stateTag: String?
    private var listTag: String?
    /// Account and sign-in the copies above belong to.
    private var owner: String?
    /// Sends without an answer yet.
    private var waiting: [UUID: SentPlace] = [:]
    /// Failure bubbles. The server never has them, so a refresh keeps them.
    private var localNotes: Set<UUID> = []
    /// The last send that got no answer. The same text again is the same send, until
    /// the chat shows that it arrived.
    private var lostSend: LostSend?
    /// `agent/start` for the blank chat with this `viewGen`. Its sends share one session.
    private var starting: (viewGen: Int, task: Task<String, Error>)?
    /// A send that was called failed is in the chat after all. The composer may
    /// still hold its text.
    let lateSends = PassthroughSubject<LateSend, Never>()
    /// The open chat, when the server said its agent has not started.
    private var coldChat: String?
    private var lastListFetchAt = Date.distantPast
    /// When the open chat was last asked for, or an event brought it.
    private var lastStateAt = Date.distantPast
    private var lastAgentEventAt: Date?
    private static let listEventGap: TimeInterval = 3
    /// True while the live stream brings its events here.
    private var followsEvents = false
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
    /// Errors whose reply is being resumed, and stopped messages being answered.
    private var resuming: Set<String> = []
    private var lastIngestedNavigateKey = ""

    /// This thread is a subagent. It is in no list, and is not the chat to
    /// come back to.
    let isSubagent: Bool
    /// The server does not have this subagent, or it is not this person's.
    @Published private(set) var isGone = false

    var isStartingNewChat: Bool { startingNewChat }

    /// The `agentViewGen` in which another chat was picked and is not on screen yet.
    @Published private var openingGen: Int?
    /// The old chat is still open, so a message sent now would go there.
    var isOpeningChat: Bool { openingGen == agentViewGen }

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
        sessionId: String? = nil,
        isSubagent: Bool = false
    ) {
        self.base = base
        self.isSubagent = isSubagent
        // Each store writes all its picks at once, so a subagent's go in a file of their own.
        modelStore = AgentModelStore(defaults: isSubagent ? Self.subagentPicks : .standard, guesses: !isSubagent)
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

    /// The Chat tab, JYPE and every subagent have a selector. The Write chat has none.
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

    /// Someone typed in the composer. Starting an agent takes about two seconds, so
    /// that begins now and not with Send. Opening or reading a chat never does this.
    /// Nothing waits for it: the first message starts the agent either way.
    func typingBegan() {
        guard let sid = coldChat, sid == sessionId, let token = liveToken else { return }
        coldChat = nil
        guard !busy, waiting.isEmpty else { return }
        Task { [path = api("agent/warm")] in
            _ = try? await APIClient.shared.requestRaw(
                path,
                method: "POST",
                body: AgentResumeBody(sessionId: sid),
                bearer: token
            )
        }
    }

    /// Token for queued-bubble promotion when the next snapshot arrives.
    /// Pass nil when the owning live session stops.
    /// False when the token is of an account that was here before. A request that
    /// started then can finish now, and its answers are not for this account.
    @discardableResult
    func noteLiveToken(_ token: String?) -> Bool {
        if let token, !token.isEmpty {
            guard ChatCopies.isCurrent(token: token) else { return false }
            liveToken = token
        } else {
            liveToken = nil
        }
        let now = ChatCopies.owner
        if let owner, owner != now { forgetAccount() }
        owner = now
        return true
    }

    /// Another account, or a sign-out. Nothing of the last one stays on screen or in memory.
    private func forgetAccount() {
        agentViewGen += 1
        startingNewChat = false
        stopAgentPolling()
        cancelReloads()
        copy = nil
        list = nil
        listPath = nil
        stateTag = nil
        listTag = nil
        waiting = [:]
        localNotes = []
        lostSend = nil
        pendingQueueInterruptID = nil
        persistEmail = nil
        clearRunState()
        if !messages.isEmpty { messages = [] }
        if !chatHistory.isEmpty { chatHistory = [] }
        if !pendingSends.isEmpty { pendingSends = [] }
        if sessionId != nil { sessionId = nil }
    }

    /// Events reach this thread while `on`. The safety reads run then.
    func followEvents(_ on: Bool) {
        followsEvents = on
        if on, let liveToken { startAgentPolling(token: liveToken) }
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
        guard origin == "write", !isSubagent else { return AgentResumeBody(sessionId: sessionId) }
        return ThreadResumeBody(sessionId: sessionId, workspace: "write")
    }

    /// Remember the open thread. The transcript stays on the Mac.
    /// It used to be copied here on every bubble, unencrypted, and nothing read it.
    private func persistAgentChatNow() {
        guard !isSubagent, let email = persistEmail, !email.isEmpty else { return }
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

    /// Files opened from a chat.
    static func forgetOpenedFiles() {
        for name in ["chat-files", "edu-context-files"] {
            try? FileManager.default.removeItem(at: FileManager.default.temporaryDirectory.appendingPathComponent(name))
        }
    }

    private func applyWireMessages(_ list: [AgentChatWireMessage]?) {
        guard let list else { return }
        let incoming = list.compactMap(\.bubble)
        // Keep SwiftUI identities stable across poll and SSE snapshots so MapKit
        // tiles and carousel state are not torn down on every Working tick.
        // Pending sends are not on the server yet: keep them out of the index
        // match and pinned to the tail until their POST returns.
        let settled = messages.filter { !isLocal($0) }
        var merged: [ChatMessage] = incoming.enumerated().map { index, msg in
            guard index < settled.count else { return msg }
            var next = msg
            next.id = settled[index].id
            return next
        }
        // An event can bring a sent message before the answer to its POST does.
        // That row takes over the bubble, so the message never shows twice.
        var taken: Set<Int> = []
        for bubble in messages where isLocal(bubble) {
            if let index = waiting[bubble.id]?.find(bubble, in: list, except: taken) {
                taken.insert(index)
                merged[index].id = bubble.id
            } else {
                merged.append(bubble)
            }
        }
        guard merged != messages else {
            flushPendingQueueInterrupt()
            return
        }
        messages = merged
        flushPendingQueueInterrupt()
    }

    /// Drawn here, and not in the server's copy as far as this device knows.
    private func isLocal(_ message: ChatMessage) -> Bool {
        message.pending || message.notice || waiting[message.id] != nil || localNotes.contains(message.id)
    }

    /// Take a chat reply that was asked for with `asked`. False when it builds on
    /// a copy that is not here, so the chat must be read again.
    private func accept(_ reply: ChatSyncReply, asked: ChatCopy?, sessionId sid: String) -> Bool {
        MacSSEClient.noteChatReply(path: api("events"), hasRevision: reply.rev != nil)
        guard let next = ChatCopy.after(reply, on: asked, sessionId: sid) else { return false }
        // An event, or another answer, can have overtaken this one.
        let now = copy?.sessionId == next.sessionId ? copy : nil
        switch next.order(over: now, asked: asked) {
        case .take: take(next)
        case .drop: if let now { applyWireMessages(now.rows) }
        case .ask: reloadStateSoon()
        }
        return true
    }

    private func take(_ next: ChatCopy) {
        // Of the account that was here before. The next call clears the screen.
        guard owner == ChatCopies.owner else { return }
        let asking = held(next.sessionId)?.rows.compactMap(\.blocked).filter(\.isOpen).map(\.id) ?? []
        copy = next
        lastStateAt = Date()
        if sessionId != next.sessionId {
            sessionId = next.sessionId
            persistAgentChatNow()
        }
        applyWireMessages(next.rows)
        applyRunState(of: next)
        ChatCopies.shared.save(next, base: base)
        settleLostSend(next)
        if !asking.isEmpty { noteAnswers(in: next, to: asking) }
    }

    /// Going on after a safeguard moves the chat to another model, whichever device
    /// it was chosen on.
    private func noteAnswers(in chat: ChatCopy, to asking: [String]) {
        let moved = chat.rows.compactMap(\.blocked).filter { block in
            asking.contains(block.id) && block.choices.contains { $0.id == block.answer && $0.modelChoice != nil }
        }
        guard choosesModel, let last = moved.last else { return }
        modelStore.didAnswer(sessionId: chat.sessionId, last)
        reloadModelOptions()
    }

    /// The send that got no answer did run. Take back its error and the text that
    /// went back to the composer, so the same words sent next are a new message.
    private func settleLostSend(_ now: ChatCopy) {
        guard let lost = lostSend, lost.sessionId == now.sessionId, waiting[lost.messageID] == nil,
              lost.settling.find(lost.bubble, in: now.rows) != nil
        else { return }
        lostSend = nil
        messages.removeAll { localNotes.contains($0.id) }
        localNotes = []
        lateSends.send(LateSend(sessionId: lost.sessionId, text: lost.text, files: lost.files))
    }

    /// What this device holds of a chat, for the `rev` of a request.
    private func held(_ sid: String) -> ChatCopy? {
        copy?.sessionId == sid ? copy : nil
    }

    /// Hold-to-release on a queued bubble. If the server has not assigned an id
    /// yet, remember the bubble and promote when the next snapshot arrives.
    func interruptQueued(messageID: UUID, token: String) async {
        guard noteLiveToken(token) else { return }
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
        let asked = held(sid)
        promoteQueuedLocally(queueId: queueId)
        do {
            let res: ChatSyncReply = try await APIClient.shared.request(
                api("agent/interrupt-queued"),
                method: "POST",
                body: SyncedBody(
                    body: AgentInterruptQueuedBody(sessionId: sid, queueId: queueId),
                    rev: asked?.rev ?? ""
                ),
                bearer: token
            )
            guard sessionId == sid else { return }
            if res.rev == nil {
                applyWireMessages(res.messages)
                applyAgentRunState(status: res.status ?? "running", workingLabel: res.workingLabel)
            } else if !accept(res, asked: asked, sessionId: sid) {
                reloadStateSoon()
            }
            startAgentPolling(token: token)
        } catch {
            if case let APIError.http(code, _) = error, code == 404 {
                await refreshAgentState(token: token, sessionId: sid)
                return
            }
            guard sessionId == sid else { return }
            messages = previous
            appendNote("Could not interrupt with that message.")
            // Events may have moved the chat on since `previous`.
            reloadStateSoon()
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

    /// `opening` is a chat about to be shown. The list knows whether it runs, so the
    /// glow does not blink off until the chat itself answers.
    private func clearRunState(opening sid: String? = nil) {
        busy = false
        let runs = sid != nil && chatHistory.contains { $0.sessionId == sid && $0.working }
        if working != runs { working = runs }
        subagents = []
        workingLabel = "Working"
    }

    private func applyRunState(of chat: ChatCopy) {
        applyAgentRunState(
            status: chat.status,
            workingLabel: chat.workingLabel,
            main: chat.main,
            subagents: chat.main == nil ? [] : chat.subagents?.rows ?? []
        )
    }

    /// Without `main`, `status` stands for the main agent too. Nil `subagents` leaves
    /// the ones on screen, for an answer that says only that a turn runs.
    private func applyAgentRunState(
        status: String?,
        workingLabel rawLabel: String?,
        main: MainAgentState? = nil,
        subagents rows: [SubagentRow]? = nil
    ) {
        let running = status == "running"
        let mainRunning = main.map { $0.status == "running" } ?? running
        let shown = running ? rows ?? subagents : []
        var changed = busy != mainRunning || working != running
        if busy != mainRunning { busy = mainRunning }
        if working != running { working = running }
        if subagents != shown { subagents = shown }
        let next = mainRunning ? Self.displayWorkingLabel(main?.workingLabel ?? rawLabel) : "Working"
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
                // until that reload. A thread that a mention's router started stays
                // read unless this thread was typed in from the app.
                // A sync stream brings the row by itself.
                if let token = liveToken, !chatHistory.isEmpty, !eventsCarryChats {
                    Task { await loadChatList(token: token) }
                }
            }
        }
        if !isSubagent, changed || running { LiveActivityCoordinator.shared.scheduleSync() }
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
            case .write(let data): if !self.isSubagent { WriteLiveEvents.ingest(data) }
            case .ready: self.catchUp()
            case .resync: self.resync()
            case .chat(let event): self.handle(event)
            case .chats(let event): self.handle(event)
            case .change(let change):
                if let sid = self.sessionId, change.sessionId == sid {
                    self.applyNavigate(change.navigate)
                }
                self.handle(change)
            }
        }
        followEvents(true)
    }

    func stopLiveUpdates() {
        followEvents(false)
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

    /// The stream just opened. What this thread read before that can already be old.
    func catchUp() {
        reloadStateSoon()
        reloadListSoon()
        // A chat opened from its saved copy, without a connection.
        if modelStore.lacksOptions { reloadModelOptions() }
    }

    /// Events may have been missed. Fetch the open thread and the list again.
    func resync() {
        catchUp()
        LiveActivityCoordinator.shared.scheduleSync()
    }

    /// One chat changed. Only a sync stream sends this.
    func handle(_ event: ChatSyncReply) {
        // The Lock Screen shows a subagent's work under its chat.
        if event.parent == nil { LiveActivityCoordinator.shared.chatMoved(event) }
        guard let sid = sessionId, event.sessionId == sid else { return }
        let mine = held(sid)
        switch (mine ?? ChatCopy(sessionId: sid)).step(for: event) {
        case .ignore: break
        case .read: reloadStateSoon()
        case .apply:
            if let next = ChatCopy.after(event, on: mine, sessionId: sid) {
                take(next)
                if working, let liveToken { startAgentPolling(token: liveToken) }
            } else {
                reloadStateSoon()
            }
        }
        // It comes once, so take it even from an event the copy is already past.
        applyNavigate(event.navigate)
    }

    /// The list or the drafts changed. Another workspace, and the other list, have
    /// events of their own on this stream.
    func handle(_ event: ChatListReply) {
        guard (event.origin == "write") == (origin == "write"),
              (event.workspace == "jype") == (base == "api/jype"),
              let held = list, listPath == api("agent/chats")
        else { return }
        switch held.step(for: event) {
        case .ignore: break
        case .read: reloadListSoon()
        case .apply:
            guard let next = ChatListCopy.after(event, on: held) else { return reloadListSoon() }
            take(next, over: held)
            if let drafts = event.drafts { draftStore?.ingest(drafts) }
        }
    }

    private func take(_ next: ChatListCopy, over held: ChatListCopy?) {
        guard owner == ChatCopies.owner else { return }
        list = next
        if chatHistory != next.rows { chatHistory = next.rows }
        ChatCopies.shared.save(next, base: base, origin: origin)
        // Deleted or hidden, here or on another device.
        let gone = Set((held?.rows ?? []).map(\.sessionId)).subtracting(next.rows.map(\.sessionId))
        for sid in gone { ChatCopies.shared.drop(sid, base: base) }
        if let sessionId, gone.contains(sessionId) { reloadStateSoon() }
    }

    /// The stream brings chat changes themselves, so nothing has to be asked for.
    private var eventsCarryChats: Bool {
        followsEvents && MacSSEClient.carriesChats(path: api("events"))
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
        // An older server walks every chat file for this one, so bursts share it.
        let since = Date().timeIntervalSince(lastListFetchAt)
        let wait = list?.cursor.isEmpty == false ? 0.25 : max(0.25, Self.listEventGap - since)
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
        guard noteLiveToken(token) else { return }
        if startingNewChat { return }
        setAccountEmail(email)
        guard let sid = sessionId, !sid.isEmpty else { return }
        await refreshAgentState(token: token, sessionId: sid)
    }

    private func clearLocalAgentChat() {
        stopAgentPolling()
        if let sessionId {
            modelStore.didLose(sessionId: sessionId)
            ChatCopies.shared.drop(sessionId, base: base)
        }
        forgetOpenChat()
        sessionId = nil
        messages = []
        clearRunState()
        if !isSubagent { clearPersistedAgentChat() }
    }

    /// One request at a time per thread, so an older answer cannot land on a newer
    /// one. A caller that needs news from after the running request gets a second
    /// one. A poll does not, so it passes `joins`.
    private func refreshAgentState(token: String, sessionId sid: String, joins: Bool = false) async {
        guard noteLiveToken(token) else { return }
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
        let asked = held(sid)
        let startedAs = owner
        lastStateAt = Date()
        do {
            let (value, etag) = try await readState(token: token, sessionId: sid, asked: asked)
            // Ignore in-flight polls after the user switched threads.
            guard sessionId == sid, owner == startedAs, owner == ChatCopies.owner else { return }
            if let value {
                stateTag = value.rev == nil ? etag : nil
                guard accept(value, asked: asked, sessionId: sid) else {
                    // Asked with a revision, so ask once more without one.
                    copy = nil
                    if asked != nil { stateFetchAgain = true }
                    return
                }
                applyNavigate(value.navigate)
            } else if let asked {
                take(asked)
            }
            if working {
                startAgentPolling(token: token)
            } else {
                stopAgentPolling()
            }
        } catch {
            guard sessionId == sid, owner == startedAs else { return }
            forget(sid, after: error)
        }
    }

    /// A nil `value` means that an older server has nothing new since `asked`.
    private func readState(
        token: String,
        sessionId sid: String,
        asked: ChatCopy?
    ) async throws -> (value: ChatSyncReply?, etag: String?) {
        try await APIClient.shared.requestIfChanged(
            api("agent/state"),
            bearer: token,
            query: [
                URLQueryItem(name: "sessionId", value: sid),
                URLQueryItem(name: "rev", value: asked?.rev ?? ""),
            ],
            etag: asked?.rev.isEmpty == true ? stateTag : nil
        )
    }

    /// 404: expired, stopped, or deleted on the Mac. 403: not this person's chat.
    private func forget(_ sid: String, after error: Error) {
        guard case let APIError.http(code, _) = error, code == 404 || code == 403 else { return }
        if isSubagent { isGone = true }
        ChatCopies.shared.drop(sid, base: base)
        if code == 404 {
            clearLocalAgentChat()
            reloadListSoon()
        }
    }

    /// The open chat was replaced. Its bubbles and copy do not carry over.
    private func forgetOpenChat() {
        copy = nil
        stateTag = nil
        waiting = [:]
        localNotes = []
        coldChat = nil
    }

    private func appendNote(_ text: String) {
        append(note: ChatMessage(role: "assistant", content: text))
    }

    private func append(note: ChatMessage) {
        localNotes.insert(note.id)
        messages.append(note)
    }

    /// Safety reads. Events carry the news while the stream is up. These catch
    /// what the server found too late to send, and take over while there is no stream.
    private func startAgentPolling(token: String) {
        if agentPollTask != nil { return }
        agentPollTask = Task { [weak self] in
            while !Task.isCancelled {
                // Short steps, so a dropped stream is noticed at once.
                try? await Task.sleep(for: .seconds(2))
                guard let self, !Task.isCancelled else { return }
                // Nobody is looking. The screen refreshes when the app returns,
                // and the Live Activity follows the run by itself.
                guard self.working || self.followsEvents,
                      UIApplication.shared.applicationState != .background
                else {
                    self.agentPollTask = nil
                    return
                }
                let token = self.liveToken ?? token
                if let sid = self.sessionId, let gap = self.stateGap,
                   Date().timeIntervalSince(self.lastStateAt) >= gap {
                    await self.refreshAgentState(token: token, sessionId: sid, joins: true)
                }
                if self.followsEvents, self.list?.cursor.isEmpty == false, let gap = self.listGap,
                   Date().timeIntervalSince(self.lastListFetchAt) >= gap {
                    await self.loadChatList(token: token)
                }
            }
        }
    }

    /// Seconds between safety reads of the open chat. Nil for none.
    private var stateGap: TimeInterval? {
        // A lost finish must not leave Working up. Every event puts this off.
        if eventsCarryChats { return working ? 10 : 50 }
        let live = MacSSEClient.isLive(path: api("events"))
        if working { return live ? 8 : 2 }
        // An older server sends the whole chat every time. Leave it alone while idle.
        return copy?.rev.isEmpty == false ? 50 : nil
    }

    /// Seconds between safety reads of the list. Nil for none.
    private var listGap: TimeInterval? {
        if !MacSSEClient.isLive(path: api("events")) { return 30 }
        return chatHistory.contains(where: \.working) ? 15 : nil
    }

    private func stopAgentPolling() {
        // The safety reads go on for whichever chat is open.
        guard !followsEvents else { return }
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
        guard !trimmed.isEmpty || !attachments.isEmpty, !isOpeningChat else { return nil }
        // Without its session a send would start a new chat.
        if isSubagent, sessionId == nil { return nil }
        if !interrupt {
            guard !isQueueFull else { return nil }
        }
        messages.removeAll { $0.notice || localNotes.contains($0.id) }
        localNotes = []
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
        // An interrupt goes in front of the queued rows.
        let shown = copy?.rows.compactMap(\.bubble).filter { !interrupt || !$0.queued }
        let place = SentPlace(first: sessionId == nil ? 0 : shown?.count, at: Date(), ahead: interrupt)
        waiting[msg.id] = place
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
            modelChoice: choosesModel ? modelStore.choiceToSend : nil,
            place: place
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
            } else if ticket.viewGen == agentViewGen, let open = sessionId {
                // The message before this one started the chat meanwhile.
                sid = open
            } else if let starting, starting.viewGen == ticket.viewGen {
                sid = try await starting.task.value
            } else {
                let task = Task { try await startSessionForSend(ticket, token: token) }
                starting = (ticket.viewGen, task)
                defer { if starting?.viewGen == ticket.viewGen { starting = nil } }
                sid = try await task.value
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
            let (res, asked) = try await post(
                AgentMessageBody(
                    sessionId: sid,
                    message: ticket.text,
                    attachments: payload,
                    uiContext: context,
                    interrupt: ticket.interrupt ? true : nil,
                    draftId: draftId,
                    modelChoice: ticket.modelChoice
                ),
                ticket: ticket,
                token: token
            )
            modelStore.didSend(sessionId: sid, with: ticket.modelChoice)
            waiting[ticket.messageID] = nil
            let visible = ticket.viewGen == agentViewGen && self.sessionId == sid
            if visible {
                if let i = messages.firstIndex(where: { $0.id == ticket.messageID }) {
                    messages[i].pending = false
                }
                if res.rev != nil {
                    if !accept(res, asked: asked, sessionId: sid) { reloadStateSoon() }
                    startAgentPolling(token: token)
                } else {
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

    /// Go on with a reply that was cut off. The server has the message, its files
    /// and what was done so far. What the chat shows of the reply stays. Asking
    /// twice is safe: the error is gone once the first is accepted.
    ///
    /// With `answer`, `id` is a message that a safeguard stopped, and this is what the
    /// person chose. The server picks the model for it.
    func resumeReply(
        _ id: String,
        answer: ChatBlock.Choice? = nil,
        uiContext: AgentUiContext? = nil,
        token: String
    ) async {
        guard noteLiveToken(token) else { return }
        guard let sid = sessionId, !sid.isEmpty, resuming.insert(id).inserted else { return }
        defer { resuming.remove(id) }
        let gen = agentViewGen
        let choice = choosesModel && answer == nil ? modelStore.choiceToSend : nil
        messages.removeAll(where: \.notice)
        let asked = held(sid)
        do {
            let res: ChatSyncReply = try await APIClient.shared.request(
                api("agent/message"),
                method: "POST",
                body: SyncedBody(
                    body: AgentMessageBody(
                        sessionId: sid,
                        message: "",
                        attachments: nil,
                        uiContext: uiContext ?? AgentUiContext(client: "ios", view: "chat", title: "Personal Agent"),
                        modelChoice: choice,
                        resume: answer == nil ? id : nil,
                        block: answer == nil ? nil : id,
                        answer: answer?.id,
                        clientId: "\(answer?.id ?? "resume")-\(id)"
                    ),
                    rev: asked?.rev ?? ""
                ),
                bearer: token
            )
            modelStore.didSend(sessionId: sid, with: choice)
            if gen == agentViewGen, sessionId == sid {
                if res.rev == nil {
                    applyWireMessages(res.messages)
                    applyAgentRunState(status: res.status ?? "running", workingLabel: res.workingLabel)
                } else if !accept(res, asked: asked, sessionId: sid) {
                    reloadStateSoon()
                }
                if working { startAgentPolling(token: token) }
            }
            await loadChatList(token: token)
        } catch {
            // A limit may have just been reached. Show it on that model.
            if case APIError.refused = error { reloadModelOptions() }
            // The server may have taken it and lost the answer, or another device
            // got there first. The error is gone then, and there is nothing to say.
            await refreshAgentState(token: token, sessionId: sid)
            if case APIError.refused(let refusal) = error, refusal.code == "block_gone" { return }
            guard gen == agentViewGen, sessionId == sid,
                  messages.contains(where: { $0.resume?.id == id || ($0.blocked?.id == id && $0.blocked?.isOpen == true) })
            else { return }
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
        waiting[ticket.messageID] = nil
        // A limit may have just been reached. Show it on that model.
        if case APIError.refused(let refusal) = error, refusal.code != "queue_full" {
            reloadModelOptions()
        }
        guard ticket.viewGen == agentViewGen else { return }
        messages.removeAll { $0.id == ticket.messageID }
        append(note: Self.failure(for: error))
        persistAgentChatNow()
    }

    struct LateSend {
        let sessionId: String
        let text: String
        let files: [String]
    }

    private struct LostSend {
        let clientId: String
        let messageID: UUID
        let sessionId: String
        let text: String
        let files: [String]
        let place: SentPlace
        let at: Date
        /// The server's numbering when it was posted. See `arrived`.
        let epoch: String?

        /// Where the chat may show it. The same words from later are another message.
        var settling: SentPlace {
            var place = place
            place.until = at
            return place
        }

        var bubble: ChatMessage {
            ChatMessage(role: "user", content: text, files: files.map { ChatMessageFile(name: $0, mimeType: "") })
        }
    }

    /// Post one message so that it runs once. When the answer is lost, the chat
    /// says whether the message arrived, and only a missing one is posted again.
    /// The same `clientId` covers a message that is still on its way. Returns the
    /// reply, and the copy it was asked for with.
    private func post(
        _ body: AgentMessageBody,
        ticket: AgentSendTicket,
        token: String
    ) async throws -> (ChatSyncReply, ChatCopy?) {
        let sid = body.sessionId
        let files = ticket.attachments.map(\.name)
        var clientId = ticket.messageID.uuidString
        var place = ticket.place
        let again = lostSend.map {
            // One that is still being tried is not called failed yet. This is a second message.
            $0.sessionId == sid && $0.text == ticket.text && $0.files == files && waiting[$0.messageID] == nil
                && Date().timeIntervalSince($0.at) < 600
        } ?? false
        if again, let lostSend {
            clientId = lostSend.clientId
            place = lostSend.place
            if waiting[ticket.messageID] != nil { waiting[ticket.messageID] = place }
            if let hit = try? await arrived(ticket, sessionId: sid, at: place, epoch: lostSend.epoch, token: token) {
                self.lostSend = nil
                return hit
            }
        }
        var waits: [Double] = [1, 2]
        while true {
            let asked = held(sid)
            do {
                let res: ChatSyncReply = try await APIClient.shared.request(
                    api("agent/message"),
                    method: "POST",
                    body: SyncedBody(body: body, rev: asked?.rev ?? "", clientId: clientId),
                    bearer: token
                )
                lostSend = nil
                MacSSEClient.noteChatReply(path: api("events"), hasRevision: res.rev != nil)
                return (res, asked)
            } catch APIError.offline(let reason) {
                let epoch = (asked ?? held(sid))?.point?.epoch
                lostSend = LostSend(
                    clientId: clientId, messageID: ticket.messageID, sessionId: sid,
                    text: ticket.text, files: files, place: place, at: Date(), epoch: epoch
                )
                // Read the chat first. An older server cannot tell two posts apart, so
                // it gets no second one.
                var reachable = false
                while !waits.isEmpty, !reachable {
                    try? await Task.sleep(for: .seconds(waits.removeFirst()))
                    do {
                        if let hit = try await arrived(ticket, sessionId: sid, at: place, epoch: epoch, token: token) {
                            lostSend = nil
                            return hit
                        }
                        reachable = true
                    } catch APIError.offline {
                        continue
                    } catch {
                        throw APIError.offline(reason)
                    }
                }
                guard reachable else { throw APIError.offline(reason) }
            }
        }
    }

    /// The chat as the server has it now, when the message is in it. Nil means post it
    /// again. That is always safe while the server counts in the same `epoch`: it still
    /// knows the `clientId`, and answers for the first post. Words can fool this device,
    /// so it looks for them only when a restart made the server forget.
    private func arrived(
        _ ticket: AgentSendTicket,
        sessionId sid: String,
        at place: SentPlace,
        epoch: String?,
        token: String
    ) async throws -> (ChatSyncReply, ChatCopy?)? {
        let asked = held(sid)
        let (value, _) = try await readState(token: token, sessionId: sid, asked: asked)
        guard let value, value.rev != nil, let now = ChatCopy.after(value, on: asked, sessionId: sid) else {
            throw APIError.decoding
        }
        if let epoch, now.point?.epoch == epoch { return nil }
        let sent = ChatMessage(
            role: "user",
            content: ticket.text,
            files: ticket.attachments.map { ChatMessageFile(name: $0.name, mimeType: $0.mimeType) }
        )
        return place.find(sent, in: now.rows) == nil ? nil : (value, asked)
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
            return ChatMessage(role: "assistant", content: "Home agent unavailable (Mac offline).")
        }
    }

    /// Tear down the live agent for this thread. Prefer `startNewChat`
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
        forgetOpenChat()
        clearRunState()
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
        forgetOpenChat()
        clearRunState()
        messages = []
        sessionId = nil
        persistAgentChatNow()
    }

    /// Switch the UI to a blank thread. The previous session keeps running
    /// (including its queue) and stays in past chats.
    func startNewChat(token: String, force: Bool = false) async {
        guard noteLiveToken(token) else { return }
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
        guard !isSubagent, noteLiveToken(token) else { return }
        if let running = listFetch {
            listFetchAgain = true
            await running.value
            return
        }
        listFetchAgain = false
        let task = Task { [weak self] in
            repeat {
                self?.listFetchAgain = false
                // The next round may be for someone who signed in during the last one.
                await self?.fetchChatList(token: self?.liveToken ?? token)
            } while self?.listFetchAgain == true
            self?.listFetch = nil
        }
        listFetch = task
        await task.value
    }

    private func fetchChatList(token: String) async {
        guard ChatCopies.isCurrent(token: token) else { return }
        let path = api("agent/chats")
        let startedAs = owner
        if listPath != path {
            listPath = path
            list = nil
            listTag = nil
            await showSavedList(path: path)
        }
        if chatHistory.isEmpty, !chatHistoryLoading {
            chatHistoryLoading = true
        }
        defer { if chatHistoryLoading { chatHistoryLoading = false } }
        let asked = list
        do {
            let (value, etag): (ChatListReply?, String?) = try await APIClient.shared.requestIfChanged(
                path,
                bearer: token,
                query: chatListQuery + [URLQueryItem(name: "since", value: asked?.cursor ?? "")],
                etag: asked?.cursor.isEmpty == true ? listTag : nil
            )
            lastListFetchAt = Date()
            // The workspace or the account changed while this was in flight.
            guard api("agent/chats") == path, owner == startedAs, owner == ChatCopies.owner else { return }
            if let value {
                listTag = value.cursor == nil ? etag : nil
                guard let next = ChatListCopy.after(value, on: asked) else { return }
                guard next.order(over: list, asked: asked) == .take else {
                    // An event overtook this answer. What the answer had is not all in it.
                    listFetchAgain = true
                    return
                }
                take(next, over: asked)
            } else if let asked, chatHistory != asked.rows {
                chatHistory = asked.rows
            }
            if let drafts = list?.drafts {
                draftStore?.ingest(drafts)
            }
        } catch {
            if chatHistory.isEmpty, api("agent/chats") == path {
                reportError(error.localizedDescription)
            }
        }
    }

    /// The list from an earlier launch, until the server answers. What ran then may
    /// have ended, so no row shows as working yet.
    private func showSavedList(path: String) async {
        guard let saved = await ChatCopies.shared.list(base: base, origin: origin),
              api("agent/chats") == path, listPath == path, list == nil
        else { return }
        list = saved
        guard chatHistory.isEmpty else { return }
        chatHistory = saved.rows.map { row in
            var row = row
            row.working = false
            return row
        }
        // Not its drafts. The composer takes a draft once and saves what it holds, so
        // an old one could overwrite newer text.
    }

    func markChatRead(sessionId: String, token: String) async {
        guard noteLiveToken(token) else { return }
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
        guard noteLiveToken(token) else { return }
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
        openingGen = gen
        defer { if openingGen == gen { openingGen = nil } }
        stopAgentPolling()
        // Loading a past transcript is not an agent run. Keep Working hidden
        // unless the resumed session is actually running.
        clearRunState(opening: sid)
        let saved = await ChatCopies.shared.chat(sid, base: base)
        guard gen == agentViewGen else { return }
        if let saved {
            show(saved)
            openingGen = nil
        }
        do {
            var asked = saved
            var res = try await resume(sid, asked: asked, token: token)
            if ChatCopy.after(res, on: asked, sessionId: sid) == nil {
                asked = nil
                res = try await resume(sid, asked: nil, token: token)
            }
            guard gen == agentViewGen else { return }
            if saved == nil {
                forgetOpenChat()
                self.sessionId = res.sessionId ?? sid
                messages = []
            }
            _ = accept(res, asked: asked, sessionId: sid)
            coldChat = res.cold == true ? sid : nil
            startAgentPolling(token: token)
            persistAgentChatNow()
        } catch {
            guard gen == agentViewGen else { return }
            if saved != nil || isSubagent {
                forget(sid, after: error)
            } else {
                // The chat that was open stays on screen, and may still be working.
                if let copy {
                    applyRunState(of: copy)
                } else {
                    applyAgentRunState(status: "idle", workingLabel: nil)
                }
                if case APIError.http(404, _) = error { reloadListSoon() }
            }
            reportError(error.localizedDescription)
        }
    }

    private func resume(_ sid: String, asked: ChatCopy?, token: String) async throws -> ChatSyncReply {
        try await APIClient.shared.request(
            api("agent/resume"),
            method: "POST",
            body: SyncedBody(body: resumeBody(sessionId: sid), rev: asked?.rev ?? ""),
            bearer: token
        )
    }

    /// Draw a chat from its saved copy. Working waits for the server, because a
    /// turn that ran then may have ended.
    private func show(_ saved: ChatCopy) {
        forgetOpenChat()
        copy = saved
        sessionId = saved.sessionId
        messages = []
        applyWireMessages(saved.rows)
        persistAgentChatNow()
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
