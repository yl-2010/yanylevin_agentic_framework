import Network
import XCTest
@testable import YanLevin

final class SSEParserTests: XCTestCase {
    private func parse(_ text: String) -> [SSEEvent] {
        var parser = SSEParser()
        return parser.feed(Array(text.utf8))
    }

    func testDeliversEveryEvent() {
        let events = parse("event: change\ndata: {\"a\":1}\n\nevent: write\ndata: {\"b\":2}\n\n")
        XCTAssertEqual(events, [
            SSEEvent(name: "change", data: "{\"a\":1}"),
            SSEEvent(name: "write", data: "{\"b\":2}"),
        ])
    }

    func testCRLFAndCREndLines() {
        let want = [SSEEvent(name: "change", data: "x"), SSEEvent(name: "change", data: "y")]
        XCTAssertEqual(parse("event: change\r\ndata: x\r\n\r\nevent: change\r\ndata: y\r\n\r\n"), want)
        XCTAssertEqual(parse("event: change\rdata: x\r\revent: change\rdata: y\r\r"), want)
    }

    func testMultiLineDataJoinsWithNewline() {
        XCTAssertEqual(parse("data: one\ndata:two\ndata:  three\n\n"), [
            SSEEvent(name: "message", data: "one\ntwo\n three"),
        ])
    }

    func testHeartbeatsAreNotEvents() {
        XCTAssertEqual(parse(": ping 1\n\n: ping 2\n\nevent: change\n: ping 3\ndata: x\n\n"), [
            SSEEvent(name: "change", data: "x"),
        ])
    }

    func testEventNameDoesNotCarryOver() {
        XCTAssertEqual(parse("event: change\n\ndata: x\n\n"), [SSEEvent(name: "message", data: "x")])
    }

    func testUnfinishedEventWaits() {
        XCTAssertEqual(parse("event: change\ndata: x\n"), [])
    }

    /// The split can fall anywhere, including inside a CRLF or an emoji.
    func testEverySplitPointGivesTheSameEvents() {
        let bytes = Array("event: change\r\ndata: {\"t\":\"é🙂\"}\r\n\r\n: ping\r\n\r\ndata: z\r\n\r\n".utf8)
        let want = [SSEEvent(name: "change", data: "{\"t\":\"é🙂\"}"), SSEEvent(name: "message", data: "z")]
        for cut in 0...bytes.count {
            var parser = SSEParser()
            let got = parser.feed(bytes[..<cut]) + parser.feed(bytes[cut...])
            XCTAssertEqual(got, want, "cut at \(cut)")
        }
    }

    func testBackoffGrowsAndStaysCapped() {
        XCTAssertEqual(SSEBackoff.delay(attempt: 1, jitter: 0), 1)
        XCTAssertEqual(SSEBackoff.delay(attempt: 3, jitter: 0), 4)
        XCTAssertEqual(SSEBackoff.delay(attempt: 50, jitter: 0), SSEBackoff.maximum)
        XCTAssertEqual(SSEBackoff.delay(attempt: 3, jitter: 1), 2)
    }
}

final class LiveChangeTests: XCTestCase {
    func testOnlyHomeChangesTouchTheHomeTree() {
        XCTAssertTrue(LiveChange(json: #"{"path":"classes/x/todo.json","at":"t"}"#).touchesHomeTree)
        XCTAssertTrue(LiveChange(json: #"{"path":"","at":"t"}"#).touchesHomeTree)
        XCTAssertTrue(LiveChange(json: "not json").touchesHomeTree)
        XCTAssertTrue(LiveChange(json: #"{"source":"agent","sessionId":"s","status":"idle"}"#).touchesHomeTree)
        XCTAssertFalse(LiveChange(json: #"{"source":"agent","sessionId":"s","status":"running"}"#).touchesHomeTree)
        XCTAssertFalse(LiveChange(json: #"{"source":"drafts","draftId":"d"}"#).touchesHomeTree)
        XCTAssertFalse(LiveChange(json: #"{"path":".chat-history/a.md"}"#).touchesHomeTree)
        XCTAssertFalse(LiveChange(json: #"{"path":"./.chat-drafts/a.json"}"#).touchesHomeTree)
        XCTAssertFalse(LiveChange(json: #"{"path":"/.chat-history/a.md"}"#).touchesHomeTree)
    }

    /// `path` is only the newest file of a burst.
    func testOneHomeFileInABurstIsEnough() {
        XCTAssertTrue(LiveChange(json: #"{"path":"location/a.jsonl","paths":["dates/x/date.json","location/a.jsonl"]}"#).touchesHomeTree)
        XCTAssertFalse(LiveChange(json: #"{"path":"location/a.jsonl","paths":[".chat-history/b.md","location/a.jsonl"]}"#).touchesHomeTree)
        XCTAssertTrue(LiveChange(json: #"{"path":"onedrive:x/a.pdf","paths":["onedrive"]}"#).touchesHomeTree)
    }

    func testReadsNavigate() {
        let change = LiveChange(json: #"{"source":"agent","sessionId":"s","status":"idle","navigate":{"id":"n1","view":"home"}}"#)
        XCTAssertEqual(change.navigate?.view, "home")
        XCTAssertEqual(change.sessionId, "s")
    }
}

final class PayloadFingerprintTests: XCTestCase {
    private func print(_ text: String) -> Data { PayloadFingerprint.of(Data(text.utf8)) }

    func testIgnoresOnlyNowContext() {
        let a = print(#"{"todos":[1],"nowContext":{"minutes":1,"cls":{"n":"a } b"}},"z":1}"#)
        let b = print(#"{"todos":[1],"nowContext":{"minutes":2,"cls":{"n":"c \" }"}},"z":1}"#)
        let c = print(#"{"todos":[2],"nowContext":{"minutes":1,"cls":{"n":"a } b"}},"z":1}"#)
        let d = print(#"{"todos":[1],"nowContext":{"minutes":1,"cls":{"n":"a } b"}},"z":2}"#)
        XCTAssertEqual(a, b)
        XCTAssertNotEqual(a, c)
        XCTAssertNotEqual(a, d)
    }

    func testNullOrMissingNowContext() {
        XCTAssertNil(PayloadFingerprint.nowContextRange(in: Data(#"{"nowContext":null}"#.utf8)))
        XCTAssertNotEqual(print(#"{"a":1}"#), print(#"{"a":2}"#))
    }
}

final class PrivateDiskCacheTests: XCTestCase {
    private var directory: URL!

    override func setUp() {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: directory)
    }

    func testKeyedByAccountAndClearedOnSignOut() async throws {
        let cache = PrivateDiskCache(directory: directory)
        let body = Data("{\"a\":\n1}".utf8)
        await cache.write(.init(etag: "W/\"1\"", body: body), account: "A@x.com", path: "p", generation: cache.currentGeneration)
        let mine = await cache.read(account: "a@x.com", path: "p")
        XCTAssertEqual(mine?.body, body)
        XCTAssertEqual(mine?.etag, "W/\"1\"")
        let other = await cache.read(account: "b@x.com", path: "p")
        XCTAssertNil(other)
        let names = try FileManager.default.contentsOfDirectory(atPath: directory.path)
        XCTAssertFalse(names.contains { $0.contains("@") })

        let before = cache.currentGeneration
        cache.clear()
        await cache.removeFiles()
        // A save that was already on its way when the account signed out.
        await cache.write(.init(etag: nil, body: body), account: "a@x.com", path: "p", generation: before)
        let gone = await cache.read(account: "a@x.com", path: "p")
        XCTAssertNil(gone)
    }
}

@MainActor
final class StoredChatTests: XCTestCase {
    func testSignOutDropsTranscriptsAndKeepsModelPicks() {
        let name = "yl.stored.chat.tests"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        defaults.set(["messages": [["role": "user", "content": "x"]], "sessionId": "s", "model": ["id": "m"]],
                     forKey: "edu-chat-v1:a@x.com")
        defaults.set(["messages": []], forKey: "write-chat-v1:a@x.com")
        let picks = AgentModelStore.storageKey(workspace: "", email: "a@x.com")
        defaults.set(Data("{}".utf8), forKey: picks)
        AgentThreadController.forgetStoredChats(defaults: defaults)
        XCTAssertNil(defaults.dictionary(forKey: "edu-chat-v1:a@x.com"))
        XCTAssertNotNil(defaults.data(forKey: picks))
        XCTAssertNil(defaults.dictionary(forKey: "write-chat-v1:a@x.com"))
    }
}

/// Runs on iOS against a real HTTP stream.
@MainActor
final class LiveStreamTests: XCTestCase {
    private let launchArguments = UserDefaults.standard.volatileDomain(forName: UserDefaults.argumentDomain)

    /// In memory only. A saved value could outlive the test and point the app at a dead port.
    private func useAPI(at base: String) {
        UserDefaults.standard.setVolatileDomain(
            launchArguments.merging(["YLApiBaseURL": base]) { $1 },
            forName: UserDefaults.argumentDomain
        )
    }

    override func tearDown() {
        UserDefaults.standard.setVolatileDomain(launchArguments, forName: UserDefaults.argumentDomain)
        super.tearDown()
    }

    /// The reason the app never saw a live event: `.lines` skips the blank line
    /// that ends one. If Apple changes this, the test says so.
    func testBytesLinesDropsBlankLines() async throws {
        let server = try SSEServer(chunks: ["event: change\ndata: 1\n\n", "event: change\ndata: 2\n\n"], close: true)
        let url = try await server.start()
        let (bytes, _) = try await URLSession.shared.bytes(from: url)
        var blank = 0, total = 0
        for try await line in bytes.lines {
            total += 1
            if line.isEmpty { blank += 1 }
        }
        XCTAssertEqual(total, 4)
        XCTAssertEqual(blank, 0)
    }

    /// Two stores share one connection, hear every event, and hear about the
    /// gap when the stream comes back.
    func testClientDeliversSharesAndResyncs() async throws {
        let server = try SSEServer(chunks: [
            "event: ready\ndata: {}\n\n",
            "event: change\r\nda", "ta: {\"path\":\"a\"}\r\n\r\n: ping\n\n",
            "event: write\ndata: {\"type\":\"tree\"}\n\n",
        ], close: true)
        let url = try await server.start()
        useAPI(at: "http://127.0.0.1:\(url.port ?? 0)")

        var first: [MacLiveEvent] = []
        var second: [MacLiveEvent] = []
        let resynced = expectation(description: "resync")
        let a = MacSSEClient()
        let b = MacSSEClient()
        a.start(path: "api/home/events", bearer: "sse-test") { event in
            first.append(event)
            if event == .resync { resynced.fulfill() }
        }
        b.start(path: "api/home/events", bearer: "sse-test") { second.append($0) }
        resynced.assertForOverFulfill = false
        await fulfillment(of: [resynced], timeout: 10)
        a.stop()
        b.stop()
        XCTAssertEqual(Array(first.prefix(3)), [
            .ready,
            .change(LiveChange(path: "a")),
            .write("{\"type\":\"tree\"}"),
        ])
        XCTAssertEqual(Array(second.prefix(3)), Array(first.prefix(3)))
        XCTAssertEqual(server.connections, 2, "one shared connection, then one reconnect")
    }
}

/// Sends the given chunks to each connection, a little apart.
private final class SSEServer: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "sse.test")
    private let chunks: [String]
    private let close: Bool
    private var count = 0

    init(chunks: [String], close: Bool) throws {
        self.chunks = chunks
        self.close = close
        listener = try NWListener(using: .tcp, on: .any)
    }

    /// Only the test's own bearer. A signed-in host app also calls this server.
    var connections: Int { queue.sync { count } }

    func start() async throws -> URL {
        listener.newConnectionHandler = { [weak self] connection in self?.serve(connection) }
        let port: UInt16 = await withCheckedContinuation { done in
            listener.stateUpdateHandler = { [weak self] state in
                guard case .ready = state else { return }
                done.resume(returning: self?.listener.port?.rawValue ?? 0)
            }
            listener.start(queue: queue)
        }
        return URL(string: "http://127.0.0.1:\(port)/")!
    }

    private func serve(_ connection: NWConnection) {
        connection.start(queue: queue)
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [self] request, _, _, _ in
            if let request, String(decoding: request, as: UTF8.self).contains("Bearer sse-test") { count += 1 }
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n"
            connection.send(content: Data(head.utf8), completion: .idempotent)
            for (index, chunk) in chunks.enumerated() {
                let last = index == chunks.count - 1
                queue.asyncAfter(deadline: .now() + 0.05 * Double(index + 1)) {
                    connection.send(
                        content: Data(chunk.utf8),
                        contentContext: last && self.close ? .finalMessage : .defaultMessage,
                        isComplete: true,
                        completion: .idempotent
                    )
                }
            }
        }
    }
}
