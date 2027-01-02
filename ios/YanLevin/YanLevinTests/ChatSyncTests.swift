import ActivityKit
import Network
import XCTest
@testable import YanLevin

/// The rules in docs/AGENT_SYNC.md.
final class ChatSyncTests: XCTestCase {
    private func reply(_ json: String) -> ChatSyncReply { ChatSyncReply.event(json)! }
    private func list(_ json: String) -> ChatListReply { ChatListReply.event(json)! }
    private func texts(_ copy: ChatCopy?) -> [String] { copy?.rows.map { $0.content ?? "" } ?? [] }

    private var held: ChatCopy {
        ChatCopy.after(
            reply(#"{"sessionId":"s","rev":"e.5.2-h","status":"running","workingLabel":"Reading","keep":0,"messages":[{"role":"user","content":"a"},{"role":"assistant","content":"b"}]}"#),
            on: nil, sessionId: "s"
        )!
    }

    func testKeepAndAppendReplacesEveryOtherField() {
        let next = ChatCopy.after(
            reply(#"{"sessionId":"s","rev":"e.6.2-i","status":"idle","keep":1,"messages":[{"role":"assistant","content":"B"}]}"#),
            on: held, sessionId: "s"
        )
        XCTAssertEqual(texts(next), ["a", "B"])
        XCTAssertEqual(next?.status, "idle")
        XCTAssertNil(next?.workingLabel, "a missing field has no value now")
    }

    func testUnchangedKeepsTheCopyAndTakesTheRevision() {
        let next = ChatCopy.after(reply(#"{"sessionId":"s","unchanged":true,"rev":"f.1.2-h"}"#), on: held, sessionId: "s")
        XCTAssertEqual(texts(next), ["a", "b"])
        XCTAssertEqual(next?.rev, "f.1.2-h")
        XCTAssertEqual(next?.status, "running")
    }

    func testAReplyThatDoesNotFitIsRefused() {
        XCTAssertNil(ChatCopy.after(reply(#"{"rev":"e.9.4-h","keep":3,"messages":[]}"#), on: held, sessionId: "s"))
        XCTAssertNil(ChatCopy.after(reply(#"{"rev":"e.9.4-h","unchanged":true}"#), on: nil, sessionId: "s"))
    }

    func testAnOlderServerSendsAFullCopy() {
        let next = ChatCopy.after(
            reply(#"{"ok":true,"sessionId":"s","status":"idle","messages":[{"role":"user","content":"x"}],"content":"x"}"#),
            on: held, sessionId: "s"
        )
        XCTAssertEqual(texts(next), ["x"])
        XCTAssertEqual(next?.rev, "")
        XCTAssertNil(next?.point)
    }

    func testChatEventSteps() {
        func step(_ json: String) -> SyncStep { held.step(for: reply(json)) }
        XCTAssertEqual(step(#"{"sessionId":"s","status":"stopped"}"#), .read)
        XCTAssertEqual(step(#"{"rev":"e.5.2-h","base":"e.4","keep":1,"messages":[]}"#), .ignore)
        XCTAssertEqual(step(#"{"rev":"e.4.2-h","base":"e.3","keep":0,"messages":[]}"#), .ignore)
        XCTAssertEqual(step(#"{"rev":"e.6.2-h","base":"e.5","status":"idle"}"#), .read)
        XCTAssertEqual(step(#"{"rev":"e.6.2-h","base":"e.5","keep":2,"messages":[]}"#), .apply)
        XCTAssertEqual(step(#"{"rev":"e.8.2-h","base":"e.4","keep":2,"messages":[]}"#), .apply)
        XCTAssertEqual(step(#"{"rev":"e.8.2-h","base":"e.7","keep":2,"messages":[]}"#), .read)
        XCTAssertEqual(step(#"{"rev":"f.1.2-h","base":"f.0","keep":2,"messages":[]}"#), .read)
        XCTAssertEqual(step(#"{"rev":"f.1.2-h","base":"f.0","keep":0,"messages":[]}"#), .apply)
        // Numbers, not text.
        XCTAssertEqual(step(#"{"rev":"e.10.2-h","base":"e.5","keep":2,"messages":[]}"#), .apply)
        XCTAssertEqual(ChatCopy(sessionId: "s").step(for: reply(#"{"rev":"e.6.2-h","base":"e.5","keep":2,"messages":[]}"#)), .read)
    }

    private func row(_ id: String, _ updated: String, title: String = "t") -> String {
        #"{"sessionId":"\#(id)","updated":"\#(updated)","title":"\#(title)"}"#
    }

    func testListChangesAndSnapshots() {
        let full = ChatListCopy.after(
            list(#"{"cursor":"e.1","snapshot":true,"chats":[\#(row("b", "2")),\#(row("a", "2")),\#(row("c", "1"))],"drafts":[]}"#),
            on: nil
        )!
        XCTAssertEqual(full.rows.map(\.sessionId), ["a", "b", "c"])
        let next = ChatListCopy.after(
            list(#"{"cursor":"e.2","snapshot":false,"chats":[\#(row("c", "3", title: "new")),\#(row("d", "0"))],"removed":["b"]}"#),
            on: full
        )!
        XCTAssertEqual(next.rows.map(\.sessionId), ["c", "a", "d"])
        XCTAssertEqual(next.rows.first?.title, "new")
        XCTAssertEqual(next.drafts?.count, 0, "drafts stay until a reply has them")
        XCTAssertNil(ChatListCopy.after(list(#"{"cursor":"e.2","snapshot":false,"chats":[]}"#), on: nil))
        XCTAssertEqual(next.step(for: list(#"{"cursor":"e.2","base":"e.1","chats":[]}"#)), .ignore)
        XCTAssertEqual(next.step(for: list(#"{"cursor":"e.3","base":"e.2","chats":[]}"#)), .apply)
        XCTAssertEqual(next.step(for: list(#"{"cursor":"e.4","base":"e.3","chats":[]}"#)), .read)
        XCTAssertEqual(next.step(for: list(#"{"cursor":"e.3","base":"e.2","reload":true}"#)), .read)
    }

    func testRequestBodyKeepsItsOwnFields() throws {
        let body = SyncedBody(body: AgentResumeBody(sessionId: "s"), rev: "", clientId: "c-1234567")
        let json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(body)) as? [String: String]
        XCTAssertEqual(json, ["sessionId": "s", "rev": "", "clientId": "c-1234567"])
    }

    // MARK: a send whose answer was lost

    private func rows(_ json: String) throws -> [AgentChatWireMessage] {
        try JSONDecoder().decode([AgentChatWireMessage].self, from: Data(json.utf8))
    }

    func testOldSameWordsAreNotTheSend() throws {
        let tap = try XCTUnwrap(ChatISODate.parse("2026-01-02T12:00:00.000Z"))
        let ok = ChatMessage(role: "user", content: "ok")
        let old = #"{"role":"user","content":"ok","at":"2026-01-02T11:59:00.000Z"},{"role":"assistant","content":"done"}"#
        let new = #"{"role":"user","content":"ok","at":"2026-01-02T12:00:00.300Z"}"#
        // No copy of the chat here.
        let blind = SentPlace(first: nil, at: tap)
        XCTAssertNil(blind.find(ok, in: try rows("[\(old)]")))
        XCTAssertEqual(blind.find(ok, in: try rows("[\(old),\(new)]")), 2)
        XCTAssertNil(blind.find(ok, in: try rows(#"[{"role":"user","content":"ok"}]"#)), "Nothing says that this row is new.")
        // A copy from an earlier launch, with less in it than the chat has now.
        let stale = SentPlace(first: 0, at: tap)
        XCTAssertNil(stale.find(ok, in: try rows("[\(old)]")))
        XCTAssertEqual(stale.find(ok, in: try rows("[\(old),\(new)]")), 2)
        XCTAssertNil(stale.find(ok, in: try rows("[\(old),\(new)]"), except: [2]))
        XCTAssertNil(SentPlace(first: 3, at: tap).find(ok, in: try rows("[\(old),\(new)]")))
    }

    func testAQueuedRowIsNotAnInterrupt() throws {
        let tap = Date()
        let next = ChatMessage(role: "user", content: "next")
        let queue = try rows(#"[{"role":"user","content":"long job"},{"role":"user","content":"next","queued":true,"queueId":"q"}]"#)
        XCTAssertNil(SentPlace(first: 1, at: tap, ahead: true).find(next, in: queue))
        XCTAssertEqual(SentPlace(first: 1, at: tap).find(next, in: queue), 1)
    }

    func testAnswersOutOfOrder() {
        func copy(_ rev: String) -> ChatCopy { ChatCopy(sessionId: "s", rev: rev) }
        XCTAssertEqual(copy("e.4.1-a").order(over: copy("e.5.1-b"), asked: copy("e.3.1-c")), .drop)
        XCTAssertEqual(copy("e.6.1-a").order(over: copy("e.5.1-b"), asked: copy("e.3.1-c")), .take)
        XCTAssertEqual(copy("e.6.1-a").order(over: nil, asked: nil), .take)
        // The server restarted since the copy here.
        XCTAssertEqual(copy("f.1.1-a").order(over: copy("e.5.1-b"), asked: copy("e.5.1-b")), .take)
        // It restarted while this answer was on its way, and an event came first.
        XCTAssertEqual(copy("e.6.1-a").order(over: copy("f.1.1-b"), asked: copy("e.5.1-c")), .ask)
        // An older server has no revisions.
        XCTAssertEqual(copy("").order(over: copy("e.5.1-b"), asked: nil), .take)
        XCTAssertEqual(ChatListCopy(cursor: "e.4").order(over: ChatListCopy(cursor: "e.5"), asked: nil), .drop)
    }

    @MainActor
    func testATokenStaysWithItsAccount() {
        let a = UUID().uuidString, b = UUID().uuidString
        XCTAssertTrue(ChatCopies.isCurrent(token: a, inUse: a, account: "|"), "Before the session is known")
        XCTAssertTrue(ChatCopies.isCurrent(token: a, inUse: a, account: "a@x.com|"))
        XCTAssertTrue(ChatCopies.isCurrent(token: b, inUse: b, account: "b@x.com|"))
        XCTAssertFalse(ChatCopies.isCurrent(token: a, inUse: b, account: "b@x.com|"), "A late request of the first account")
        XCTAssertFalse(ChatCopies.isCurrent(token: a, inUse: nil, account: "|"), "After a sign-out")
        XCTAssertTrue(ChatCopies.isCurrent(token: a, inUse: a, account: "a@x.com|"))
        // The one in use always works, also when the server spells the account another way.
        XCTAssertTrue(ChatCopies.isCurrent(token: a, inUse: a, account: "A2@x.com|"))
    }
}

final class SavedChatTests: XCTestCase {
    private var directory: URL!

    override func setUp() {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: directory)
    }

    private func copy(_ sid: String, text: String = "hi") throws -> ChatCopy {
        let json = #"{"role":"assistant","content":"\#(text)","widgets":[{"type":"html","html":"<p>"}],"files":[{"name":"a.png","mimeType":"image/png"}]}"#
        let row = try JSONDecoder().decode(AgentChatWireMessage.self, from: Data(json.utf8))
        return ChatCopy(sessionId: sid, rev: "e.1.1-h", status: "idle", rows: [row])
    }

    func testRoundTripStaysWithItsAccountAndLeavesOnSignOut() async throws {
        let cache = PrivateDiskCache(directory: directory)
        let generation = cache.currentGeneration
        await cache.save(try copy("s"), kind: .chat, scope: "a@x.com|api/home", name: "chat/s", generation: generation)
        let mine = await cache.saved(ChatCopy.self, kind: .chat, scope: "a@x.com|api/home", name: "chat/s")
        XCTAssertEqual(mine?.rev, "e.1.1-h")
        XCTAssertEqual(mine?.rows.first?.content, "hi")
        XCTAssertEqual(mine?.rows.first?.widgets?.first?.html, "<p>")
        XCTAssertEqual(mine?.rows.first?.files?.first?.name, "a.png")
        let other = await cache.saved(ChatCopy.self, kind: .chat, scope: "b@x.com|api/home", name: "chat/s")
        XCTAssertNil(other)
        let names = try FileManager.default.subpathsOfDirectory(atPath: directory.path)
        XCTAssertFalse(names.contains { $0.contains("@") || $0.contains("chat/s") })

        cache.clear()
        await cache.removeFiles()
        await cache.save(try copy("s"), kind: .chat, scope: "a@x.com|api/home", name: "chat/s", generation: generation)
        XCTAssertFalse(FileManager.default.fileExists(atPath: directory.path))
    }

    func testBounded() async throws {
        let cache = PrivateDiskCache(directory: directory)
        let folder = directory.appendingPathComponent("chat")
        for n in 0..<45 {
            await cache.save(try copy("\(n)"), kind: .chat, scope: "a", name: "\(n)", generation: cache.currentGeneration)
        }
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: folder.path).count, 40)
        // Too large to keep. The smaller, older one must not stay either.
        let big = String(repeating: "x", count: 2_100_000)
        await cache.save(try copy("44", text: big), kind: .chat, scope: "a", name: "44", generation: cache.currentGeneration)
        let gone = await cache.saved(ChatCopy.self, kind: .chat, scope: "a", name: "44")
        XCTAssertNil(gone)
        // Ten of these are over the total.
        let half = String(repeating: "x", count: 1_500_000)
        for n in 0..<10 {
            await cache.save(try copy("b\(n)", text: half), kind: .chat, scope: "a", name: "b\(n)", generation: cache.currentGeneration)
        }
        let size = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.fileSizeKey])
            .reduce(0) { try $0 + ($1.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0) }
        XCTAssertLessThanOrEqual(size, 12_000_000)
        let newest = await cache.saved(ChatCopy.self, kind: .chat, scope: "a", name: "b9")
        XCTAssertNotNil(newest)
    }
}

// MARK: - Against a server that loses answers

/// A chat server for one test: it follows docs/AGENT_SYNC.md, and drops the
/// answers the test picks.
final class FakeChatServer: @unchecked Sendable {
    enum Loss { case none, request, answer }
    struct Sent: Equatable { let sid, text, clientId: String }

    private let listener: NWListener
    private let queue = DispatchQueue(label: "chat.test", attributes: .concurrent)
    private let lock = NSRecursiveLock()
    private var epoch = "aaaaaaaaaa"
    private var changes = 1
    private var rows: [String: [[String: Any]]] = [:]
    private var known: Set<String> = []
    private var attempts: [String: Int] = [:]
    private var starts = 0
    private var state: [String: [String: Any]] = [:]
    private var bodies: [[String: Any]] = []
    private var ran: [Sent] = []

    /// Message text, and which attempt of its clientId this is.
    var loss: (String, Int) -> Loss = { _, _ in .none }
    var delay: (_ path: String, _ bearer: String) -> TimeInterval = { _, _ in 0 }
    /// Answers paths that are not about one chat.
    var page: (_ path: String, _ bearer: String) -> String? = { _, _ in nil }

    /// Runs on a post to `/agent/message`, and answers it when not nil.
    var onMessage: (_ body: [String: Any]) -> (Int, String)? = { _ in nil }

    init() throws { listener = try NWListener(using: .tcp, on: .any) }
    deinit { listener.cancel() }

    var accepted: [Sent] { lock.withLock { ran } }
    var startCount: Int { lock.withLock { starts } }
    /// Chats that are gone.
    var missing: Set<String> = []
    /// Bodies of `/agent/message`, in order.
    var sends: [[String: Any]] { lock.withLock { bodies } }

    /// Fields of the chat's replies, over the idle ones.
    func set(_ json: String, of sid: String) {
        let value = try! JSONSerialization.jsonObject(with: Data(json.utf8)) as! [String: Any]
        lock.withLock { state[sid] = value; changes += 1 }
    }

    func add(_ text: String, to sid: String, role: String = "user") {
        lock.withLock { append(text, to: sid, role: role) }
    }

    /// A worker restart: new numbers, and no memory of a clientId.
    func restart() {
        lock.withLock { epoch = "bbbbbbbbbb"; changes = 1; known = [] }
    }

    private func append(_ text: String, to sid: String, role: String) {
        rows[sid, default: []].append(["role": role, "content": text, "at": ISO8601DateFormatter().string(from: Date())])
        changes += 1
    }

    func start() async -> String {
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else { return }
            connection.start(queue: self.queue)
            self.read(connection, Data())
        }
        let port: UInt16 = await withCheckedContinuation { done in
            listener.stateUpdateHandler = { [weak self] state in
                guard case .ready = state else { return }
                done.resume(returning: self?.listener.port?.rawValue ?? 0)
            }
            listener.start(queue: queue)
        }
        return "http://127.0.0.1:\(port)"
    }

    private func read(_ connection: NWConnection, _ before: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { [weak self] data, _, done, _ in
            guard let self else { return }
            let all = before + (data ?? Data())
            if let end = all.range(of: Data("\r\n\r\n".utf8)) {
                let head = String(decoding: all[..<end.lowerBound], as: UTF8.self).components(separatedBy: "\r\n")
                func field(_ name: String) -> String? {
                    head.first { $0.lowercased().hasPrefix(name + ":") }
                        .map { $0.dropFirst(name.count + 1).trimmingCharacters(in: .whitespaces) }
                }
                let body = all[end.upperBound...]
                if body.count >= Int(field("content-length") ?? "") ?? 0 {
                    let url = URLComponents(string: head[0].split(separator: " ")[1].description)!
                    let bearer = field("authorization")?.replacingOccurrences(of: "Bearer ", with: "") ?? ""
                    let wait = self.lock.withLock { self.delay(url.path, bearer) }
                    let json = (try? JSONSerialization.jsonObject(with: Data(body))) as? [String: Any] ?? [:]
                    self.queue.asyncAfter(deadline: .now() + wait) { self.answer(connection, url, bearer, json) }
                    return
                }
            }
            if done { connection.cancel() } else { self.read(connection, all) }
        }
    }

    private func answer(_ connection: NWConnection, _ url: URLComponents, _ bearer: String, _ body: [String: Any]) {
        guard let (status, text) = lock.withLock({ reply(url, bearer, body) }) else { return connection.forceCancel() }
        let head = "HTTP/1.1 \(status) X\r\nContent-Type: application/json\r\nContent-Length: \(text.utf8.count)\r\nConnection: close\r\n\r\n"
        connection.send(content: Data((head + text).utf8), contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in connection.cancel() })
    }

    /// Nil loses the answer.
    private func reply(_ url: URLComponents, _ bearer: String, _ body: [String: Any]) -> (Int, String)? {
        if let page = page(url.path, bearer) { return (200, page) }
        let sid = body["sessionId"] as? String ?? url.queryItems?.first { $0.name == "sessionId" }?.value ?? ""
        switch url.path.components(separatedBy: "/agent/").last {
        case "start":
            starts += 1
            rows["s\(starts)"] = []
            return (200, #"{"ok":true,"sessionId":"s\#(starts)","status":"idle"}"#)
        case "state" where missing.contains(sid), "resume" where missing.contains(sid):
            return (404, "{}")
        case "state", "resume":
            return (200, chat(sid))
        case "message":
            bodies.append(body)
            if let answer = onMessage(body) { return answer }
            if body["block"] != nil { return (200, chat(sid)) }
            let id = body["clientId"] as? String ?? ""
            let text = body["message"] as? String ?? ""
            let attempt = attempts[id, default: 0]
            attempts[id] = attempt + 1
            let lost = loss(text, attempt)
            if lost == .request { return nil }
            if known.insert(id).inserted {
                append(text, to: sid, role: "user")
                ran.append(Sent(sid: sid, text: text, clientId: id))
            }
            return lost == .answer ? nil : (202, chat(sid))
        case "chats": return (200, #"{"ok":true,"cursor":"\#(epoch).1","snapshot":true,"chats":[],"drafts":[]}"#)
        default: return (404, "{}")
        }
    }

    private func chat(_ sid: String) -> String {
        let value: [String: Any] = [
            "ok": true, "sessionId": sid, "rev": "\(epoch).\(changes).0-h", "status": "idle",
            "keep": 0, "messages": rows[sid] ?? [],
        ]
        return String(decoding: try! JSONSerialization.data(withJSONObject: value.merging(state[sid] ?? [:]) { $1 }), as: UTF8.self)
    }
}

@MainActor
class FakeServerCase: XCTestCase {
    let server = try! FakeChatServer()
    private let launchArguments = UserDefaults.standard.volatileDomain(forName: UserDefaults.argumentDomain)

    /// In memory only, so nothing outlives the test.
    override func setUp() async throws {
        let base = await server.start()
        UserDefaults.standard.setVolatileDomain(
            launchArguments.merging(["YLApiBaseURL": base]) { $1 },
            forName: UserDefaults.argumentDomain
        )
    }

    override func tearDown() async throws {
        UserDefaults.standard.setVolatileDomain(launchArguments, forName: UserDefaults.argumentDomain)
        AppGroupStore.clearSession()
        HomeTreeCenter.shared.clear()
    }

    func signIn(_ name: String) -> String {
        let token = "\(name)-\(UUID().uuidString)"
        AppGroupStore.saveSession(token: token, email: "\(name)@example.test", name: name, access: "full")
        return token
    }

    func texts(_ thread: AgentThreadController) -> [String] { thread.messages.map(\.content) }
}

@MainActor
final class LostSendTests: FakeServerCase {
    private func open(_ sid: String, token: String) async -> AgentThreadController {
        let thread = AgentThreadController()
        await thread.resumePersistedChat(sessionId: sid, token: token)
        XCTAssertEqual(thread.sessionId, sid)
        return thread
    }

    func testALostAnswerRunsOnce() async throws {
        let token = signIn("a")
        server.add("hello", to: "s")
        server.loss = { _, attempt in attempt == 0 ? .answer : .none }
        let thread = await open("s", token: token)
        let ticket = try XCTUnwrap(thread.stageAgentSend("ok"))
        let sent = await thread.deliverAgentSend(ticket, token: token)
        XCTAssertTrue(sent)
        XCTAssertEqual(server.accepted.map(\.text), ["ok"])
        XCTAssertEqual(texts(thread), ["hello", "ok"])
    }

    func testARestartedWorkerDoesNotRunItAgain() async throws {
        let token = signIn("a")
        server.add("hello", to: "s")
        let server = server
        server.loss = { _, attempt in
            guard attempt == 0 else { return .none }
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.2) { server.restart() }
            return .answer
        }
        let thread = await open("s", token: token)
        let ticket = try XCTUnwrap(thread.stageAgentSend("ok"))
        let sent = await thread.deliverAgentSend(ticket, token: token)
        XCTAssertTrue(sent)
        XCTAssertEqual(server.accepted.map(\.text), ["ok"])
    }

    /// Two quick "ok"s. The second never reached the server the first time. The
    /// first one's row is not it.
    func testTheSameWordsTwiceBothArrive() async throws {
        let token = signIn("a")
        server.add("hello", to: "s")
        let thread = await open("s", token: token)
        let first = try XCTUnwrap(thread.stageAgentSend("ok"))
        let second = try XCTUnwrap(thread.stageAgentSend("ok"))
        let sentFirst = await thread.deliverAgentSend(first, token: token)
        server.loss = { _, attempt in attempt == 0 ? .request : .none }
        let sentSecond = await thread.deliverAgentSend(second, token: token)
        XCTAssertTrue(sentFirst && sentSecond)
        XCTAssertEqual(server.accepted.map(\.text), ["ok", "ok"])
        XCTAssertEqual(texts(thread), ["hello", "ok", "ok"])
    }

    /// The second is sent while the first is still being tried again.
    func testTheSameWordsDuringARetryAreANewMessage() async throws {
        let token = signIn("a")
        server.add("hello", to: "s")
        server.loss = { _, attempt in attempt == 0 ? .request : .none }
        let thread = await open("s", token: token)
        let first = try XCTUnwrap(thread.stageAgentSend("ok"))
        async let sentFirst = thread.deliverAgentSend(first, token: token)
        try await Task.sleep(for: .milliseconds(400))
        let second = try XCTUnwrap(thread.stageAgentSend("ok"))
        async let sentSecond = thread.deliverAgentSend(second, token: token)
        let both = await (sentFirst, sentSecond)
        XCTAssertTrue(both.0 && both.1)
        XCTAssertEqual(server.accepted.count, 2)
        XCTAssertEqual(Set(server.accepted.map(\.clientId)).count, 2)
    }

    /// Two messages from a blank chat, before it has a session.
    func testTwoSendsFromABlankChatShareIt() async throws {
        let token = signIn("a")
        server.delay = { path, _ in path.hasSuffix("/start") ? 0.4 : 0 }
        let thread = AgentThreadController()
        let first = try XCTUnwrap(thread.stageAgentSend("one"))
        async let sentFirst = thread.deliverAgentSend(first, token: token)
        try await Task.sleep(for: .milliseconds(100))
        let second = try XCTUnwrap(thread.stageAgentSend("two"))
        async let sentSecond = thread.deliverAgentSend(second, token: token)
        let both = await (sentFirst, sentSecond)
        XCTAssertTrue(both.0 && both.1)
        XCTAssertEqual(server.startCount, 1)
        XCTAssertEqual(Set(server.accepted.map(\.sid)), ["s1"])
        XCTAssertEqual(Set(texts(thread)), ["one", "two"])
    }

    /// In JYPE's shared chat someone else says the same words while the send is lost.
    /// The Write panel sends the same way.
    func testSomeoneElsesSameWordsAreNotTheSend() async throws {
        for (base, workspace, origin) in [("api/jype", "jype", nil), ("api/home", "write", "write")] as [(String, String, String?)] {
            let token = signIn("a")
            let sid = "shared-\(workspace)"
            server.add("hello", to: sid)
            let server = server
            server.loss = { _, attempt in
                guard attempt == 0 else { return .none }
                server.add("ok", to: sid)
                return .request
            }
            let thread = AgentThreadController(base: base, workspace: workspace, origin: origin)
            await thread.resumePersistedChat(sessionId: sid, token: token)
            let ticket = try XCTUnwrap(thread.stageAgentSend("ok"))
            let sent = await thread.deliverAgentSend(ticket, token: token)
            XCTAssertTrue(sent)
            XCTAssertEqual(server.accepted.filter { $0.sid == sid }.count, 1)
            XCTAssertEqual(texts(thread), ["hello", "ok", "ok"])
        }
    }

    /// Another chat was tapped and has no saved copy, so the old one is still on
    /// screen. The composer already holds the other chat's draft.
    func testNothingIsSentWhileAnotherChatOpens() async throws {
        let token = signIn("a")
        server.add("hello", to: "s")
        server.add("hi", to: "t")
        let thread = await open("s", token: token)
        server.delay = { path, _ in path.hasSuffix("/resume") ? 0.4 : 0 }
        async let opened: Void = thread.resumePersistedChat(sessionId: "t", token: token)
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertNil(thread.stageAgentSend("for t"))
        await opened
        let ticket = try XCTUnwrap(thread.stageAgentSend("for t"))
        XCTAssertEqual(ticket.sessionId, "t")
        // One that cannot open leaves the old chat usable.
        server.page = { path, _ in path.hasSuffix("/resume") ? "not json" : nil }
        await thread.resumePersistedChat(sessionId: "u", token: token)
        XCTAssertEqual(thread.stageAgentSend("for t")?.sessionId, "t")
    }

    /// The list already knows which chats run, so the glow does not wait for the answer.
    func testTheGlowFollowsTheChatThatIsOpening() async throws {
        let token = signIn("a")
        let running = #"{"status":"running","main":{"status":"running"},"subagents":[]}"#
        func row(_ sid: String, _ working: Bool) -> String {
            #"{"sessionId":"\#(sid)","title":"t","updated":"2026-12-29T00:00:00.000Z","working":\#(working),"unread":false}"#
        }
        let list = [row("s", true), row("t", true), row("done", true), row("idle", false)].joined(separator: ",")
        server.page = { path, _ in
            path.hasSuffix("/agent/chats") ? #"{"cursor":"aaaaaaaaaa.1","snapshot":true,"chats":[\#(list)],"drafts":[]}"# : nil
        }
        for sid in ["s", "t", "done", "idle"] { server.add("hello", to: sid) }
        for sid in ["s", "t"] { server.set(running, of: sid) }
        let thread = await open("s", token: token)
        await thread.loadChatList(token: token)
        XCTAssertTrue(thread.working)

        var seen: [Bool] = []
        let sink = thread.$working.dropFirst().sink { seen.append($0) }
        for sid in ["t", "s", "t"] {
            await thread.resumePersistedChat(sessionId: sid, token: token)
            XCTAssertEqual(thread.sessionId, sid)
            XCTAssertTrue(thread.busy)
        }
        XCTAssertFalse(seen.contains(false), "the glow went off between two working chats")
        await thread.resumePersistedChat(sessionId: "idle", token: token)
        XCTAssertFalse(thread.working)
        // It ended while another chat was open, and the list has not heard yet.
        await thread.resumePersistedChat(sessionId: "done", token: token)
        XCTAssertFalse(thread.working)
        sink.cancel()
    }

    /// The chat that did not open leaves the old one on screen, still at work.
    func testAChatThatDoesNotOpenLeavesTheWorkingOneOn() async throws {
        let token = signIn("a")
        server.add("hello", to: "s")
        server.set(#"{"status":"running","main":{"status":"running","workingLabel":"Reading"},"subagents":[]}"#, of: "s")
        let thread = await open("s", token: token)
        server.missing = ["gone"]
        await thread.resumePersistedChat(sessionId: "gone", token: token)
        XCTAssertEqual(thread.sessionId, "s")
        XCTAssertTrue(thread.working)
        XCTAssertTrue(thread.busy)
        XCTAssertEqual(thread.workingLabel, "Reading")
    }

    /// The send failed. Later someone else says the same words in this chat.
    func testLaterWordsOfSomeoneElseDoNotSettleAFailedSend() async throws {
        let tap = try XCTUnwrap(ChatISODate.parse("2026-01-02T12:00:00.000Z"))
        let ok = ChatMessage(role: "user", content: "ok")
        let later = try JSONDecoder().decode(
            [AgentChatWireMessage].self,
            from: Data(#"[{"role":"user","content":"ok","at":"2026-01-02T12:09:00.000Z"}]"#.utf8)
        )
        XCTAssertEqual(SentPlace(first: 0, at: tap).find(ok, in: later), 0)
        XCTAssertNil(SentPlace(first: 0, at: tap, until: tap.addingTimeInterval(10)).find(ok, in: later))
    }

    /// The server renames a file when the chat already has one by that name.
    func testARenamedFileIsStillTheSend() throws {
        let sent = ChatMessage(role: "user", content: "look", files: [ChatMessageFile(name: "photo.jpg")])
        func rows(_ name: String) throws -> [AgentChatWireMessage] {
            try JSONDecoder().decode(
                [AgentChatWireMessage].self,
                from: Data(#"[{"role":"user","content":"look","files":[{"name":"\#(name)","mimeType":"image/jpeg"}]}]"#.utf8)
            )
        }
        let place = SentPlace(first: 0, at: Date())
        XCTAssertEqual(place.find(sent, in: try rows("photo.jpg")), 0)
        XCTAssertEqual(place.find(sent, in: try rows("photo-2.jpg")), 0)
        XCTAssertNil(place.find(sent, in: try rows("photo-final.jpg")))
        XCTAssertNil(place.find(sent, in: try rows("other.jpg")))
    }
}

/// An answer that was asked for by the account that was here before.
@MainActor
final class AccountChangeTests: FakeServerCase {
    func testAListAskedForByTheLastAccountIsNotShown() async throws {
        let a = signIn("a")
        server.page = { path, bearer in
            guard path.hasSuffix("/agent/chats") else { return nil }
            let who = bearer.hasPrefix("a-") ? "a" : "b"
            return #"{"ok":true,"cursor":"aaaaaaaaaa.1","snapshot":true,"drafts":[],"chats":[{"sessionId":"\#(who)","updated":"1","title":"\#(who)"}]}"#
        }
        server.delay = { _, bearer in bearer.hasPrefix("a-") ? 0.5 : 0 }
        let thread = AgentThreadController()
        async let old: Void = thread.loadChatList(token: a)
        try await Task.sleep(for: .milliseconds(150))
        AppGroupStore.clearSession()
        HomeTreeCenter.shared.clear()
        let b = signIn("b")
        await thread.loadChatList(token: b)
        await old
        XCTAssertEqual(thread.chatHistory.map(\.sessionId), ["b"])
    }

    func testAGymAnswerOfTheLastAccountIsNotShown() async throws {
        let a = signIn("a")
        server.page = { path, bearer in
            guard path.hasSuffix("/fitness/data") else { return nil }
            return #"{"ok":true,"email":"\#(bearer.prefix(1))","machines":[]}"#
        }
        server.delay = { _, bearer in bearer.hasPrefix("a-") ? 0.5 : 0 }
        let store = FitnessStore()
        async let old: Void = store.load(token: a)
        try await Task.sleep(for: .milliseconds(150))
        AppGroupStore.clearSession()
        HomeTreeCenter.shared.clear()
        let b = signIn("b")
        await store.load(token: b)
        await old
        XCTAssertEqual(store.tree?.email, "b")
    }

    /// The Lock Screen names the running chats, so they go with the account.
    func testSignOutClearsTheLockScreen() async throws {
        // The app asks once by itself when it starts.
        try await Task.sleep(for: .seconds(3))
        _ = signIn("a")
        let row = AgentActivityRow(sessionId: "s", title: "Chat", workingLabel: "Working", startedAt: Date())
        let activity = try Activity.request(
            attributes: AgentActivityAttributes(kind: AgentActivityAttributes.kindValue),
            content: ActivityContent(state: .init(agents: [row], overflowCount: 0), staleDate: nil),
            pushType: nil
        )
        await AuthStore.shared.signOut()
        for _ in 0..<50 where activity.activityState == .active { try await Task.sleep(for: .milliseconds(100)) }
        XCTAssertNotEqual(activity.activityState, .active)
        await activity.end(nil, dismissalPolicy: .immediate)
    }

    /// The timer ticks every 5 minutes. Each post is noted two seconds after its tick.
    func testEveryHeartbeatIsPosted() {
        let start = Date()
        let ticks = (1...12).map { start.addingTimeInterval(Double($0) * 300) }
        var last = start.addingTimeInterval(2)
        let posted = ticks.filter { tick in
            guard PhoneLocationReporter.heartbeatDue(lastPost: last, now: tick) else { return false }
            last = tick.addingTimeInterval(2)
            return true
        }
        XCTAssertEqual(posted.count, 12)
    }

    /// The system's own cache file is not cleared at sign-out, and can be read while locked.
    func testAnswersStayOutOfTheSystemCache() async throws {
        let token = signIn("a")
        server.page = { _, _ in #"{"private":true}"# }
        _ = try await APIClient.shared.requestRaw("api/home/data", bearer: token)
        try await Task.sleep(for: .milliseconds(300))
        let url = try XCTUnwrap(APIClient.makeURL(path: "api/home/data", query: []))
        XCTAssertNil(URLCache.shared.cachedResponse(for: URLRequest(url: url)))
    }

    /// The composer takes a draft once, and saves what it holds. An old copy must
    /// not get there, because it would overwrite the newer text.
    func testSavedDraftsDoNotReachTheComposer() async throws {
        let token = signIn("a")
        let draft = #"{"id":"s-x","sessionId":"x","text":"old words","files":[],"created":"2026-01-01T00:00:00.000Z","updated":"2026-01-01T00:00:00.000Z"}"#
        let saved = try XCTUnwrap(ChatListReply.event(#"{"cursor":"aaaaaaaaaa.1","snapshot":true,"chats":[],"drafts":[\#(draft)]}"#))
        ChatCopies.shared.save(try XCTUnwrap(ChatListCopy.after(saved, on: nil)), base: "api/home", origin: nil)
        server.page = { path, _ in path.hasSuffix("/agent/chats") ? "not json" : nil }
        let drafts = ChatDraftStore()
        let thread = AgentThreadController()
        thread.draftStore = drafts
        await thread.loadChatList(token: token)
        XCTAssertEqual(drafts.drafts.map(\.text), [])
    }
}
