import Foundation

/// A field that comes out nil when it is missing or not what was expected, so one
/// new field can never cost the reply it is in. See "Subagents" in docs/AGENT_SYNC.md.
@propertyWrapper
struct Lossy<Value: Codable & Equatable & Sendable>: Codable, Equatable, Sendable {
    var wrappedValue: Value?

    init(wrappedValue: Value?) { self.wrappedValue = wrappedValue }

    init(from decoder: Decoder) throws {
        wrappedValue = try? decoder.singleValueContainer().decode(Value.self)
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(wrappedValue)
    }
}

extension KeyedDecodingContainer {
    func decode<Value>(_ type: Lossy<Value>.Type, forKey key: Key) throws -> Lossy<Value> {
        (try? decodeIfPresent(type, forKey: key)) ?? Lossy(wrappedValue: nil)
    }
}

/// A list without the rows that cannot be read.
struct LossyRows<Row: Codable & Equatable & Sendable>: Codable, Equatable, Sendable {
    var rows: [Row]

    init(_ rows: [Row]) { self.rows = rows }

    init(from decoder: Decoder) throws {
        rows = try decoder.singleValueContainer().decode([Lossy<Row>].self).compactMap(\.wrappedValue)
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(rows)
    }
}

/// The main agent of a chat by itself. `status` of the chat also counts its subagents.
struct MainAgentState: Codable, Equatable, Sendable {
    /// `running`, `idle` or `error`.
    var status: String
    @Lossy var workingLabel: String?
}

/// One subagent still at work.
struct SubagentRow: Codable, Equatable, Sendable {
    var sessionId: String
    @Lossy var title: String?
    @Lossy var workingLabel: String?
    @Lossy var lastUpdate: String?
}

/// One subagent that is done, in the row that the server adds when it ends.
struct SubagentResult: Codable, Equatable, Sendable {
    var sessionId: String
    @Lossy var title: String?
    /// `completed`, `failed` or `cancelled`.
    @Lossy var status: String?
}

/// One small box. It is gray and still once the subagent is done.
struct SubagentBoxItem: Equatable, Identifiable {
    enum Phase: String {
        case working = "Working", finished = "Finished", failed = "Failed", stopped = "Stopped"
    }

    let ref: SubagentRef
    let phase: Phase
    /// Spoken only.
    let detail: String

    var id: String { ref.sessionId }

    init(_ row: SubagentRow) {
        ref = SubagentRef(sessionId: row.sessionId, title: row.title)
        phase = .working
        detail = row.lastUpdate ?? row.workingLabel ?? phase.rawValue
    }

    init(_ result: SubagentResult) {
        ref = SubagentRef(sessionId: result.sessionId, title: result.title)
        switch result.status {
        case "failed": phase = .failed
        case "cancelled": phase = .stopped
        default: phase = .finished
        }
        detail = phase.rawValue
    }

    static func == (a: Self, b: Self) -> Bool {
        a.ref == b.ref && a.ref.title == b.ref.title && a.phase == b.phase && a.detail == b.detail
    }
}

/// What it takes to open a subagent.
struct SubagentRef: Hashable, Identifiable, Sendable {
    let sessionId: String
    let title: String

    var id: String { sessionId }

    init(sessionId: String, title: String?) {
        self.sessionId = sessionId
        let name = (title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        self.title = name.isEmpty ? "Subagent" : name
    }

    /// A retitled subagent is still the same one.
    static func == (a: Self, b: Self) -> Bool { a.sessionId == b.sessionId }
    func hash(into hasher: inout Hasher) { hasher.combine(sessionId) }
}

/// The chat a subagent works for.
struct SubagentParent: Codable, Equatable, Sendable {
    var sessionId: String
}

/// Text left in a subagent's composer. It stays on this device until the app closes.
@MainActor
enum SubagentDrafts {
    private static var texts: [String: String] = [:]
    private static var owner = ""

    static subscript(sessionId: String) -> String {
        get { owner == ChatCopies.owner ? texts[sessionId] ?? "" : "" }
        set {
            if owner != ChatCopies.owner {
                owner = ChatCopies.owner
                texts = [:]
            }
            texts[sessionId] = newValue.isEmpty ? nil : newValue
        }
    }
}
