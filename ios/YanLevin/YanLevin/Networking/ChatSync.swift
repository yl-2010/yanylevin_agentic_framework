import Foundation

/// Chat sync, as docs/AGENT_SYNC.md describes it: a client says which copy it
/// holds and gets only what changed. Nothing here talks to the network.

/// The `<epoch>.<number>` that a revision or a cursor starts with. The rest of
/// the text belongs to the server.
struct SyncPoint: Equatable, Sendable {
    let epoch: String
    let number: Int

    init?(_ raw: String?) {
        let parts = (raw ?? "").split(separator: ".", maxSplits: 2, omittingEmptySubsequences: false)
        guard parts.count >= 2, !parts[0].isEmpty, let number = Int(parts[1]) else { return nil }
        epoch = String(parts[0])
        self.number = number
    }

    /// False for another epoch: those numbers do not compare.
    func isAtOrPast(_ other: SyncPoint?) -> Bool {
        guard let other else { return false }
        return epoch == other.epoch && number >= other.number
    }
}

/// What to do with one `chat` or `chats` event.
enum SyncStep: Equatable {
    /// Already here.
    case ignore
    case apply
    /// An event was missed, or this one has no body. Ask the server.
    case read

    /// - Parameters:
    ///   - next: what the event brings the copy to
    ///   - base: the oldest copy the event applies to
    ///   - replacesAll: the event does not build on any copy
    static func of(held: SyncPoint?, next: SyncPoint?, base: SyncPoint?, hasBody: Bool, replacesAll: Bool) -> SyncStep {
        guard let next else { return .read }
        if let held, held.isAtOrPast(next) { return .ignore }
        guard hasBody else { return .read }
        if replacesAll { return .apply }
        if let held, held.isAtOrPast(base) { return .apply }
        return .read
    }
}

/// A chat reply (open, read, send, interrupt) or a `chat` event. An older server
/// sends no `rev`, and its reply is a full copy.
struct ChatSyncReply: Decodable, Sendable {
    let sessionId: String?
    let rev: String?
    let base: String?
    let unchanged: Bool?
    let keep: Int?
    let status: String?
    let workingLabel: String?
    let messages: [AgentChatWireMessage]?
    let navigate: AgentEducationNavigate?
    /// A turn just finished. Events only.
    let ended: Bool?
    /// This chat's agent has not started. Only an open or a resume says so.
    let cold: Bool?
    /// Older send replies.
    let reply: String?
    let message: String?
    let content: String?
    /// Nil from an older server. `status` is then all there is.
    @Lossy var main: MainAgentState?
    /// Direct children still at work, in the order they started.
    @Lossy var subagents: LossyRows<SubagentRow>?
    /// Set when this chat is a subagent.
    @Lossy var parent: SubagentParent?

    var text: String? { reply ?? message ?? content }

    static func event(_ json: String) -> ChatSyncReply? {
        try? JSONDecoder().decode(ChatSyncReply.self, from: Data(json.utf8))
    }
}

extension ChatSyncReply: Equatable {
    /// A revision names its content, so the messages are not compared.
    static func == (a: Self, b: Self) -> Bool {
        a.sessionId == b.sessionId && a.rev == b.rev && a.base == b.base && a.keep == b.keep
            && a.status == b.status && a.workingLabel == b.workingLabel && a.ended == b.ended
    }
}

/// The server's messages of one chat, and the revision they are.
/// Bubbles this device drew itself are not in here, because `keep` counts only
/// the server's.
struct ChatCopy: Codable, Sendable {
    var sessionId: String
    /// Empty when an older server sent it.
    var rev = ""
    var status: String?
    var workingLabel: String?
    @Lossy var main: MainAgentState? = nil
    @Lossy var subagents: LossyRows<SubagentRow>? = nil
    var rows: [AgentChatWireMessage] = []

    var point: SyncPoint? { SyncPoint(rev) }

    /// The copy after `reply`, which was asked for with `held`. Nil when the reply
    /// builds on messages that are not here.
    static func after(_ reply: ChatSyncReply, on held: ChatCopy?, sessionId: String) -> ChatCopy? {
        guard let rev = reply.rev else {
            return ChatCopy(
                sessionId: reply.sessionId ?? sessionId,
                status: reply.status,
                workingLabel: reply.workingLabel,
                main: reply.main,
                subagents: reply.subagents,
                rows: reply.messages ?? []
            )
        }
        if reply.unchanged == true {
            guard var same = held else { return nil }
            same.rev = rev
            return same
        }
        let keep = reply.keep ?? 0
        let rows = held?.rows ?? []
        guard keep >= 0, keep <= rows.count, let added = reply.messages else { return nil }
        return ChatCopy(
            sessionId: reply.sessionId ?? sessionId,
            rev: rev,
            status: reply.status,
            workingLabel: reply.workingLabel,
            main: reply.main,
            subagents: reply.subagents,
            rows: rows.prefix(keep) + added
        )
    }

    func step(for event: ChatSyncReply) -> SyncStep {
        SyncStep.of(
            held: point,
            next: SyncPoint(event.rev),
            base: SyncPoint(event.base),
            hasBody: event.messages != nil,
            replacesAll: event.keep == 0
        )
    }

    var order: String { rev }
}

extension ChatCopy: SyncedCopy {}
extension ChatListCopy: SyncedCopy {
    var order: String { cursor }
}

/// Which of two copies to keep when an answer lands after something else changed
/// the copy here.
protocol SyncedCopy {
    var point: SyncPoint? { get }
    /// The revision or the cursor.
    var order: String { get }
}

enum SyncOrder: Equatable {
    case take, drop
    /// The server restarted in between, and its numbers do not compare. Ask again.
    case ask
}

extension SyncedCopy {
    /// - Parameters:
    ///   - now: the copy here
    ///   - asked: what the copy here was when the question went out
    func order(over now: Self?, asked: Self?) -> SyncOrder {
        guard let mine = point, let now, let theirs = now.point else { return .take }
        if mine.epoch == theirs.epoch { return theirs.number > mine.number ? .drop : .take }
        return now.order == asked?.order ? .take : .ask
    }
}

/// Where to look for a message sent from here among the server's. The server does
/// not say which row a `clientId` became, and the same words can be in the chat
/// already, so a row must also be new.
struct SentPlace: Equatable, Sendable {
    /// How many messages the chat had. Nil when this device had no copy of it. A
    /// saved copy can be old, so a row past it can still be an old one.
    var first: Int?
    var at: Date
    /// It goes in front of the queue, so a queued row is not it.
    var ahead = false
    /// When the send was given up. It is not in a row from after that.
    var until: Date?

    /// The clocks of this device and the server may differ by this much.
    private static let slack: TimeInterval = 5

    /// The index among the bubbles in `rows`.
    func find(
        _ sent: ChatMessage,
        in rows: [AgentChatWireMessage],
        except taken: Set<Int> = []
    ) -> Int? {
        let shown = rows.compactMap { row in row.bubble.map { (row: row, bubble: $0) } }
        return shown.indices.first { index in
            let (row, bubble) = shown[index]
            guard index >= first ?? 0, !taken.contains(index),
                  bubble.role == "user", !bubble.isAgentMail, !(ahead && bubble.queued),
                  bubble.bubbleText == sent.bubbleText,
                  Self.sameFiles(sent.displayFiles, bubble.displayFiles)
            else { return false }
            guard let at = row.at.flatMap(ChatISODate.parse) else { return first != nil }
            if let until, at > until.addingTimeInterval(Self.slack) { return false }
            return at >= self.at.addingTimeInterval(-Self.slack)
        }
    }

    /// The server calls a file `photo-2.jpg` when the chat already has a `photo.jpg`.
    private static func sameFiles(_ sent: [ChatMessageFile], _ stored: [ChatMessageFile]) -> Bool {
        guard sent.count == stored.count else { return false }
        return zip(sent, stored).allSatisfy { sent, stored in
            if sent.name == stored.name { return true }
            let a = sent.name as NSString, b = stored.name as NSString
            let stem = a.deletingPathExtension + "-", other = b.deletingPathExtension
            return a.pathExtension == b.pathExtension && other.hasPrefix(stem)
                && Int(other.dropFirst(stem.count)) != nil
        }
    }
}

extension AgentChatWireMessage {
    /// Nil for a row the transcript does not show.
    var bubble: ChatMessage? {
        guard let role, role == "user" || role == "assistant" else { return nil }
        let queueId = queueId?.trimmingCharacters(in: .whitespacesAndNewlines)
        return ChatMessage(
            role: role,
            content: content ?? "",
            queued: queued == true,
            queueId: (queueId?.isEmpty == false) ? queueId : nil,
            widgets: widgets ?? [],
            files: files ?? [],
            mailFrom: mailFrom,
            resume: resume,
            blocked: blocked,
            subagentResults: subagentResults?.rows ?? []
        )
    }
}

/// A chat list reply or a `chats` event. An older server sends no `cursor`, and
/// its reply is the whole list.
struct ChatListReply: Decodable, Sendable {
    let workspace: String?
    let origin: String?
    let cursor: String?
    let base: String?
    let snapshot: Bool?
    /// The rows were left out for size.
    let reload: Bool?
    let chats: [AgentChatListItem]?
    let removed: [String]?
    /// Every draft, and only when one changed.
    let drafts: [ChatDraft]?

    enum CodingKeys: String, CodingKey {
        case workspace, origin, cursor, base, snapshot, reload, chats, removed, drafts
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        workspace = try c.decodeIfPresent(String.self, forKey: .workspace)
        origin = try c.decodeIfPresent(String.self, forKey: .origin)
        cursor = try c.decodeIfPresent(String.self, forKey: .cursor)
        base = try c.decodeIfPresent(String.self, forKey: .base)
        snapshot = try c.decodeIfPresent(Bool.self, forKey: .snapshot)
        reload = try c.decodeIfPresent(Bool.self, forKey: .reload)
        chats = try c.decodeIfPresent([AgentChatListItem].self, forKey: .chats)
        removed = try c.decodeIfPresent([String].self, forKey: .removed)
        drafts = try? c.decodeIfPresent([ChatDraft].self, forKey: .drafts)
    }

    static func event(_ json: String) -> ChatListReply? {
        try? JSONDecoder().decode(ChatListReply.self, from: Data(json.utf8))
    }
}

extension ChatListReply: Equatable {
    static func == (a: Self, b: Self) -> Bool {
        a.workspace == b.workspace && a.origin == b.origin && a.cursor == b.cursor && a.base == b.base
    }
}

/// One person's chat list, and the cursor it is at.
struct ChatListCopy: Codable, Sendable {
    /// Empty when an older server sent it.
    var cursor = ""
    var rows: [AgentChatListItem] = []
    /// Replies leave drafts out until one changes.
    var drafts: [ChatDraft]?

    var point: SyncPoint? { SyncPoint(cursor) }

    /// The list after `reply`, which was asked for with `held`. Nil when the reply
    /// holds only changes and there is nothing to change.
    static func after(_ reply: ChatListReply, on held: ChatListCopy?) -> ChatListCopy? {
        guard let cursor = reply.cursor else {
            return ChatListCopy(rows: reply.chats ?? [], drafts: reply.drafts)
        }
        if reply.snapshot != false {
            return ChatListCopy(cursor: cursor, rows: sorted(reply.chats ?? []), drafts: reply.drafts)
        }
        guard var next = held else { return nil }
        next.cursor = cursor
        next.drafts = reply.drafts ?? next.drafts
        let changed = reply.chats ?? []
        let gone = reply.removed ?? []
        guard !changed.isEmpty || !gone.isEmpty else { return next }
        let replaced = Set(changed.map(\.sessionId)).union(gone)
        let deleted = Set(gone)
        next.rows = sorted(
            next.rows.filter { !replaced.contains($0.sessionId) }
                + changed.filter { !deleted.contains($0.sessionId) }
        )
        return next
    }

    func step(for event: ChatListReply) -> SyncStep {
        SyncStep.of(
            held: point,
            next: SyncPoint(event.cursor),
            base: SyncPoint(event.base),
            hasBody: event.reload != true,
            replacesAll: event.snapshot == true
        )
    }

    /// Newest first, then by id. The server sorts its own full list the same way.
    private static func sorted(_ rows: [AgentChatListItem]) -> [AgentChatListItem] {
        rows.sorted { $0.updated == $1.updated ? $0.sessionId < $1.sessionId : $0.updated > $1.updated }
    }
}

/// A request body with the sync fields added. An older server ignores them.
struct SyncedBody: Encodable {
    let body: any Encodable
    /// The copy this device holds. Empty for none.
    let rev: String
    /// One per tap of Send. Posting it twice runs the message once.
    var clientId: String?

    private enum CodingKeys: String, CodingKey {
        case rev, clientId
    }

    func encode(to encoder: Encoder) throws {
        try body.encode(to: encoder)
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(rev, forKey: .rev)
        try c.encodeIfPresent(clientId, forKey: .clientId)
    }
}
