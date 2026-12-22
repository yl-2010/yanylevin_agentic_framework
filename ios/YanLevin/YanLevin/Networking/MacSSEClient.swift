import Foundation
import Network

/// One server-sent event.
struct SSEEvent: Equatable, Sendable {
    var name: String
    var data: String
}

/// Turns the raw bytes of a `text/event-stream` into events.
///
/// `URLSession.AsyncBytes.lines` drops blank lines, and a blank line is what
/// ends an SSE event. A client built on `.lines` never delivers anything. This
/// splits the bytes itself: LF, CRLF, or CR ends a line, a blank line ends the
/// event, `data` lines join with a newline, and a `:` line is a heartbeat.
struct SSEParser {
    private var line: [UInt8] = []
    private var lastWasCR = false
    private var name = ""
    private var dataLines: [String] = []

    /// Feed one byte. Returns an event when that byte completed one.
    mutating func feed(_ byte: UInt8) -> SSEEvent? {
        if byte == 0x0A {
            // The LF of a CRLF. The CR already ended the line.
            if lastWasCR {
                lastWasCR = false
                return nil
            }
            return endLine()
        }
        lastWasCR = byte == 0x0D
        if lastWasCR { return endLine() }
        line.append(byte)
        return nil
    }

    mutating func feed<S: Sequence>(_ bytes: S) -> [SSEEvent] where S.Element == UInt8 {
        bytes.compactMap { feed($0) }
    }

    private mutating func endLine() -> SSEEvent? {
        defer { line.removeAll(keepingCapacity: true) }
        if line.isEmpty {
            defer {
                name = ""
                dataLines = []
            }
            guard !dataLines.isEmpty else { return nil }
            return SSEEvent(name: name.isEmpty ? "message" : name, data: dataLines.joined(separator: "\n"))
        }
        if line[0] == 0x3A { return nil }
        let field: String
        var value: String
        if let colon = line.firstIndex(of: 0x3A) {
            field = String(decoding: line[..<colon], as: UTF8.self)
            value = String(decoding: line[(colon + 1)...], as: UTF8.self)
            if value.hasPrefix(" ") { value.removeFirst() }
        } else {
            field = String(decoding: line, as: UTF8.self)
            value = ""
        }
        switch field {
        case "event": name = value
        case "data": dataLines.append(value)
        default: break
        }
        return nil
    }
}

/// How long to wait before reconnect number `attempt` (1 is the first).
enum SSEBackoff {
    static let maximum: TimeInterval = 30

    /// Doubles from 1s up to 30s. `jitter` is 0...1 and takes off up to half,
    /// so several devices do not all return to a restarted server together.
    static func delay(attempt: Int, jitter: Double) -> TimeInterval {
        let base = min(maximum, pow(2, Double(max(0, min(attempt, 10) - 1))))
        return base * (1 - 0.5 * min(max(jitter, 0), 1))
    }
}

/// What a subscriber hears.
enum MacLiveEvent: Equatable, Sendable {
    /// A `change` event.
    case change(LiveChange)
    /// A Write notebook event (`write`). Raw JSON, for `WriteLiveEvents`.
    case write(String)
    /// The stream is back after a gap. Events may have been missed, so refresh.
    case resync
}

/// The part of a `change` payload that says what changed.
struct LiveChange: Equatable, Sendable {
    var source = ""
    var status = ""
    var sessionId = ""
    var path = ""
    var draftId = ""
    var workingLabel: String?
    var navigate: AgentEducationNavigate?

    init(
        source: String = "",
        status: String = "",
        sessionId: String = "",
        path: String = "",
        draftId: String = "",
        workingLabel: String? = nil,
        navigate: AgentEducationNavigate? = nil
    ) {
        self.source = source
        self.status = status
        self.sessionId = sessionId
        self.path = path
        self.draftId = draftId
        self.workingLabel = workingLabel
        self.navigate = navigate
    }

    /// A payload that does not decode counts as an unnamed change, which refreshes Home.
    init(json: String) {
        guard let wire = try? JSONDecoder().decode(Wire.self, from: Data(json.utf8)) else { return }
        source = wire.source ?? ""
        status = wire.status ?? ""
        sessionId = wire.sessionId ?? ""
        path = wire.path ?? ""
        draftId = wire.draftId ?? ""
        workingLabel = wire.workingLabel
        navigate = wire.navigate
    }

    private struct Wire: Decodable {
        let source: String?
        let status: String?
        let sessionId: String?
        let path: String?
        let draftId: String?
        let workingLabel: String?
        let navigate: AgentEducationNavigate?
    }

    var isAgent: Bool { source == "agent" }
    var isDraft: Bool { source == "drafts" || cleanPath.hasPrefix(".chat-drafts") }
    /// A transcript file was written. The agent event names the chat; this does not.
    var isTranscriptFile: Bool { cleanPath.hasPrefix(".chat-history") }

    /// Same rule as `chatOnlyChange` in `home/app.js`. Transcripts, drafts, and a
    /// running turn are not in the Home payload. A finished turn may have edited it.
    var touchesHomeTree: Bool {
        if isDraft || isTranscriptFile { return false }
        if isAgent { return status == "idle" }
        return true
    }

    private var cleanPath: String {
        var p = Substring(path)
        if p.hasPrefix(".") , p.dropFirst().hasPrefix("/") { p = p.dropFirst(2) }
        if p.hasPrefix("/") { p = p.dropFirst() }
        return String(p)
    }
}

/// Live events from the Mac API.
///
/// Each store keeps its own client, but clients on the same path and account
/// share one connection. Stream I/O runs off the main actor. A packet gap over
/// the request timeout forces a reconnect if the tunnel holds a zombie stream
/// (the server pings every 25s).
@MainActor
final class MacSSEClient {
    private var subscription: (connection: MacSSEConnection, id: UUID)?

    func start(path: String, bearer: String, onEvent: @escaping @MainActor (MacLiveEvent) -> Void) {
        stop()
        let connection = MacSSEConnection.shared(path: path, bearer: bearer)
        subscription = (connection, connection.add(onEvent))
    }

    func stop() {
        guard let (connection, id) = subscription else { return }
        subscription = nil
        connection.remove(id)
    }

    /// True while the stream is up and has been heard from recently. Polls slow down then.
    static func isLive(path: String) -> Bool {
        MacSSEConnection.isLive(path: path)
    }
}

@MainActor
private final class MacSSEConnection {
    private struct Key: Hashable {
        let path: String
        let bearer: String
    }

    private static var open: [Key: MacSSEConnection] = [:]
    /// Pings come every 25s. One missed ping plus slack means the stream is quiet.
    private nonisolated static let quietLimit: TimeInterval = 40
    /// A stream that lasted this long earns a fresh backoff.
    private nonisolated static let stableAfter: TimeInterval = 30
    /// A screen that restarts its session drops and re-adds its client in one
    /// turn. Closing waits this long so that does not reconnect.
    private nonisolated static let linger: Duration = .seconds(2)

    static func shared(path: String, bearer: String) -> MacSSEConnection {
        let key = Key(path: path, bearer: bearer)
        if let existing = open[key] { return existing }
        let made = MacSSEConnection(key: key)
        open[key] = made
        return made
    }

    static func isLive(path: String) -> Bool {
        open.contains { $0.key.path == path && $0.value.isLive }
    }

    private let key: Key
    private let pulse = SSEPulse()
    private var subscribers: [UUID: @MainActor (MacLiveEvent) -> Void] = [:]
    private var task: Task<Void, Never>?
    private var closeTask: Task<Void, Never>?

    private init(key: Key) {
        self.key = key
    }

    private var isLive: Bool { pulse.heard(within: Self.quietLimit) }

    func add(_ handler: @escaping @MainActor (MacLiveEvent) -> Void) -> UUID {
        closeTask?.cancel()
        closeTask = nil
        let id = UUID()
        subscribers[id] = handler
        if task == nil { run() }
        return id
    }

    func remove(_ id: UUID) {
        subscribers[id] = nil
        guard subscribers.isEmpty, closeTask == nil else { return }
        closeTask = Task { [weak self] in
            try? await Task.sleep(for: Self.linger)
            guard !Task.isCancelled else { return }
            self?.close()
        }
    }

    private func close() {
        guard subscribers.isEmpty else { return }
        task?.cancel()
        task = nil
        closeTask = nil
        pulse.down()
        if Self.open[key] === self { Self.open[key] = nil }
    }

    private func deliver(_ event: MacLiveEvent) {
        for handler in Array(subscribers.values) { handler(event) }
    }

    private func run() {
        let key = self.key
        let pulse = self.pulse
        task = Task.detached { [weak self] in
            var attempt = 0
            var connectedBefore = false
            while !Task.isCancelled {
                var openedAt: Date?
                do {
                    try await Self.stream(path: key.path, bearer: key.bearer, pulse: pulse) {
                        openedAt = Date()
                        if connectedBefore { await self?.deliver(.resync) }
                        connectedBefore = true
                    } onEvent: { event in
                        await self?.deliver(event)
                    }
                } catch {}
                pulse.down()
                if Task.isCancelled { return }
                if let openedAt, Date().timeIntervalSince(openedAt) >= Self.stableAfter {
                    attempt = 0
                }
                attempt += 1
                let wait = SSEBackoff.delay(attempt: attempt, jitter: Double.random(in: 0...1))
                try? await Task.sleep(for: .seconds(wait))
                // No route: a retry cannot work and only wakes the radio.
                if await SSENetworkPath.shared.waitForRoute() { attempt = 0 }
            }
        }
    }

    private nonisolated static func stream(
        path: String,
        bearer: String,
        pulse: SSEPulse,
        onOpen: () async -> Void,
        onEvent: (MacLiveEvent) async -> Void
    ) async throws {
        guard let url = APIClient.makeURL(path: path) else { throw APIError.offline("Bad URL") }
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        req.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
        req.cachePolicy = .reloadIgnoringLocalCacheData
        // Server heartbeats every 25s; silence longer than this → reconnect.
        req.timeoutInterval = 60

        let (bytes, response) = try await URLSession.shared.bytes(for: req)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw APIError.offline("SSE failed")
        }
        pulse.beat()
        await onOpen()

        var parser = SSEParser()
        for try await byte in bytes {
            // Every line counts as life, including the ping comments.
            if byte == 0x0A { pulse.beat() }
            guard let event = parser.feed(byte) else { continue }
            if Task.isCancelled { throw CancellationError() }
            switch event.name {
            case "change": await onEvent(.change(LiveChange(json: event.data)))
            case "write": await onEvent(.write(event.data))
            default: break
            }
        }
    }
}

/// When the stream last sent a line. Written off the main actor.
private final class SSEPulse: @unchecked Sendable {
    private let lock = NSLock()
    private var last: Date?

    func beat() {
        lock.lock()
        last = Date()
        lock.unlock()
    }

    func down() {
        lock.lock()
        last = nil
        lock.unlock()
    }

    func heard(within limit: TimeInterval) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard let last else { return false }
        return Date().timeIntervalSince(last) < limit
    }
}

/// Waits for the phone to have a network route.
private final class SSENetworkPath: @unchecked Sendable {
    static let shared = SSENetworkPath()

    private let monitor = NWPathMonitor()
    private let lock = NSLock()
    private var satisfied = true

    private init() {
        monitor.pathUpdateHandler = { [weak self] path in
            guard let self else { return }
            self.lock.lock()
            self.satisfied = path.status != .unsatisfied
            self.lock.unlock()
        }
        monitor.start(queue: DispatchQueue(label: "yl.sse.path", qos: .utility))
    }

    private var hasRoute: Bool {
        lock.lock()
        defer { lock.unlock() }
        return satisfied
    }

    /// Returns at once when there is a route. True when it had to wait for one.
    func waitForRoute() async -> Bool {
        var waited = false
        while !hasRoute, !Task.isCancelled {
            waited = true
            try? await Task.sleep(for: .seconds(2))
        }
        return waited
    }
}
