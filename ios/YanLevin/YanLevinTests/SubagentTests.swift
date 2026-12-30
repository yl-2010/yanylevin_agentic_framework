import SwiftUI
import XCTest
@testable import YanLevin

/// "Subagents" in docs/AGENT_SYNC.md.
final class SubagentDecodingTests: XCTestCase {
    private func reply(_ fields: String) throws -> ChatSyncReply {
        try XCTUnwrap(ChatSyncReply.event(#"{"sessionId":"P","rev":"e.1.0-h","keep":0,"messages":[],"status":"running"\#(fields)}"#))
    }

    func testEveryFieldIsRead() throws {
        let value = try reply(#","main":{"status":"idle","workingLabel":null},"subagents":[{"sessionId":"C1","title":"Find hotels","status":"running","workingLabel":"Searching","startedAt":"2026-12-29T18:00:00Z","lastUpdate":"Three left"}],"parent":{"sessionId":"G","title":"Trip"}"#)
        XCTAssertEqual(value.main?.status, "idle")
        XCTAssertNil(value.main?.workingLabel)
        XCTAssertEqual(value.subagents?.rows.map(\.title), ["Find hotels"])
        XCTAssertEqual(value.subagents?.rows.map(\.lastUpdate), ["Three left"])
        XCTAssertEqual(value.parent?.sessionId, "G")
    }

    func testAnOlderServerHasNone() throws {
        let value = try reply("")
        XCTAssertNil(value.main)
        XCTAssertNil(value.subagents)
        XCTAssertNil(value.parent)
    }

    func testABadValueCostsOnlyItself() throws {
        for bad in ["null", "7", #""x""#, "{}", #"{"status":3}"#, "[1]"] {
            let value = try reply(#","main":\#(bad),"subagents":\#(bad),"parent":\#(bad)"#)
            XCTAssertEqual(value.status, "running", bad)
            XCTAssertNil(value.main, bad)
            XCTAssertEqual(value.subagents?.rows ?? [], [], bad)
        }
        let mixed = try reply(#","subagents":[{"sessionId":"A","title":4,"lastUpdate":[]},{"title":"no id"},null,{"sessionId":"B"}]"#)
        XCTAssertEqual(mixed.subagents?.rows.map(\.sessionId), ["A", "B"])
        XCTAssertNil(mixed.subagents?.rows.first?.title)
    }

    func testABadResultRowKeepsTheMessage() throws {
        let value = try XCTUnwrap(ChatSyncReply.event(#"{"messages":[{"role":"user","content":"a","mailFrom":"C","subagentResults":7},{"role":"user","content":"b","mailFrom":"C","subagentResults":[{"sessionId":"C","status":"failed"},{"x":1}]}]}"#))
        let bubbles = try XCTUnwrap(value.messages).compactMap(\.bubble)
        XCTAssertEqual(bubbles.map(\.content), ["a", "b"])
        XCTAssertEqual(bubbles.map(\.subagentResults.count), [0, 1])
        XCTAssertEqual(bubbles[1].subagentResults.first?.status, "failed")
    }

    func testTheSavedCopyKeepsThem() throws {
        let copy = try XCTUnwrap(ChatCopy.after(reply(#","main":{"status":"idle"},"subagents":[{"sessionId":"C"}]"#), on: nil, sessionId: "P"))
        let back = try JSONDecoder().decode(ChatCopy.self, from: JSONEncoder().encode(copy))
        XCTAssertEqual(back.main, copy.main)
        XCTAssertEqual(back.subagents, copy.subagents)
        // A copy that an older version of the app saved.
        var old = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(copy)) as? [String: Any])
        old["main"] = nil
        old["subagents"] = nil
        XCTAssertNil(try JSONDecoder().decode(ChatCopy.self, from: JSONSerialization.data(withJSONObject: old)).main)
    }

    func testAFieldLeftOutHasNoValueNow() throws {
        let held = try XCTUnwrap(ChatCopy.after(reply(#","main":{"status":"running"},"subagents":[{"sessionId":"C"}]"#), on: nil, sessionId: "P"))
        let next = try XCTUnwrap(ChatCopy.after(XCTUnwrap(ChatSyncReply.event(#"{"rev":"e.2.0-h","keep":0,"messages":[],"status":"idle"}"#)), on: held, sessionId: "P"))
        XCTAssertNil(next.main)
        XCTAssertNil(next.subagents)
    }
}

/// Which boxes are drawn, where, and in which color.
final class SubagentRowsTests: XCTestCase {
    private let memo = ChatRowsMemo()

    private func said(_ text: String, role: String = "assistant", queued: Bool = false) -> ChatMessage {
        ChatMessage(role: role, content: text, queued: queued)
    }

    private func ended(_ ids: String..., status: String = "completed") -> ChatMessage {
        ChatMessage(
            role: "user", content: "Subagent finished", mailFrom: ids[0],
            subagentResults: ids.map { SubagentResult(sessionId: $0, title: $0, status: status) }
        )
    }

    /// `text`, `(ended boxes)`, and `[boxes|main]`. A gray box is in lower case.
    private func drawn(_ messages: [ChatMessage], busy: Bool = false, at work: [String] = []) -> [String] {
        memo.rows(
            messages: messages, isBusy: busy, usesEducation: true, workingLabel: "MAIN",
            subagents: work.map { SubagentRow(sessionId: $0, title: $0) }
        ).map { row in
            func names(_ items: [SubagentBoxItem]) -> String {
                items.map { $0.phase == .working ? $0.id : $0.id.lowercased() }.joined(separator: " ")
            }
            switch row {
            case .message(let msg): return msg.content
            case .ended(_, let items): return "(\(names(items)))"
            case .working(let label, let items): return "[\(names(items))|\(label ?? "")]"
            }
        }
    }

    func testTheFourStates() {
        let chat = [said("hi", role: "user")]
        XCTAssertEqual(drawn(chat), ["hi"])
        XCTAssertEqual(drawn(chat, busy: true), ["hi", "[|MAIN]"])
        XCTAssertEqual(drawn(chat, busy: true, at: ["A", "B"]), ["hi", "[A B|MAIN]"])
        XCTAssertEqual(drawn(chat, at: ["A", "B"]), ["hi", "[A B|]"])
    }

    func testABoxTurnsGrayWhereItIs() {
        let chat = [said("on it")]
        XCTAssertEqual(drawn(chat, at: ["A", "B", "C"]), ["on it", "[A B C|]"])
        XCTAssertEqual(drawn(chat + [ended("B")], busy: true, at: ["A", "C"]), ["on it", "[A b C|MAIN]"])
        XCTAssertEqual(drawn(chat + [ended("B"), ended("A", "C")], busy: true), ["on it", "[a b c|MAIN]"])
        XCTAssertEqual(drawn(chat + [ended("B"), ended("A", "C")]), ["on it", "[a b c|]"])
    }

    func testOldGrayBoxesStayInTheConversation() {
        let chat = [said("one"), ended("A"), ended("B"), said("two"), ended("C"), said("three")]
        XCTAssertEqual(drawn(chat), ["one", "(a b)", "two", "(c)", "three"])
        XCTAssertEqual(drawn(chat, busy: true, at: ["D"]), ["one", "(a b)", "two", "(c)", "three", "[D|MAIN]"])
        XCTAssertEqual(Set(memo.rows(messages: chat, isBusy: false, usesEducation: true, workingLabel: "").map(\.id)).count, 5)
    }

    func testOneBoxForEachSubagent() {
        let chat = [ended("A", "B"), said("two"), ended("A", status: "failed"), said("three")]
        XCTAssertEqual(drawn(chat), ["(b)", "two", "(a)", "three"])
        XCTAssertEqual(drawn([ended("A"), said("two"), ended("A"), said("three")]), ["two", "(a)", "three"])
        XCTAssertEqual(drawn([ended("A", "A"), said("two")]), ["(a)", "two"])
    }

    func testAWokenSubagentIsOnlyItsWorkingBox() {
        let chat = [said("one"), ended("A", "B"), said("two")]
        XCTAssertEqual(drawn(chat, at: ["A"]), ["one", "(b)", "two", "[A|]"])
        XCTAssertEqual(drawn(chat + [ended("A")], busy: true), ["one", "(b)", "two", "[a|MAIN]"])
        XCTAssertEqual(drawn([said("one"), ended("A")], at: ["A"]), ["one", "[A|]"])
    }

    func testQueuedAndUnsentMessages() {
        let waiting = said("later", role: "user", queued: true)
        XCTAssertEqual(drawn([said("one"), waiting], busy: true, at: ["A"]), ["one", "[A|MAIN]", "later"])
        XCTAssertEqual(drawn([said("one"), waiting, ended("A")], busy: true), ["one", "[a|MAIN]", "later"])
        var unsent = said("now", role: "user")
        unsent.pending = true
        XCTAssertEqual(drawn([said("one"), unsent], busy: true, at: ["A"]), ["one", "now", "[A|]"], "only the big box waits")
    }

    func testPhases() {
        func phase(_ status: String?) -> SubagentBoxItem.Phase {
            SubagentBoxItem(SubagentResult(sessionId: "A", title: nil, status: status)).phase
        }
        XCTAssertEqual(phase("completed"), .finished)
        XCTAssertEqual(phase("failed"), .failed)
        XCTAssertEqual(phase("cancelled"), .stopped)
        XCTAssertEqual(phase(nil), .finished)
        XCTAssertEqual(SubagentBoxItem(SubagentResult(sessionId: "A", title: " ", status: nil)).ref.title, "Subagent")
    }
}

@MainActor
final class SubagentThreadTests: FakeServerCase {
    private let two = #""subagents":[{"sessionId":"A"},{"sessionId":"B"}]"#

    private func open(_ sid: String, token: String, isSubagent: Bool = false) async -> AgentThreadController {
        let thread = AgentThreadController(isSubagent: isSubagent)
        await thread.resumePersistedChat(sessionId: sid, token: token)
        return thread
    }

    func testMainAndSubagentsApart() async throws {
        let token = signIn("a")
        server.add("hello", to: "s")
        let cases: [(String, busy: Bool, working: Bool, boxes: [String])] = [
            (#"{"status":"idle","main":{"status":"idle"},"subagents":[]}"#, false, false, []),
            (#"{"status":"running","main":{"status":"running","workingLabel":"Reading"},"subagents":[]}"#, true, true, []),
            (#"{"status":"running","main":{"status":"running"},\#(two)}"#, true, true, ["A", "B"]),
            (#"{"status":"running","main":{"status":"idle"},\#(two)}"#, false, true, ["A", "B"]),
            (#"{"status":"running","main":{"status":"error"},\#(two)}"#, false, true, ["A", "B"]),
            // An older server, and values that cannot be read.
            (#"{"status":"running","workingLabel":"Reading"}"#, true, true, []),
            (#"{"status":"running","main":7,\#(two)}"#, true, true, []),
            (#"{"status":"running","main":{"status":"idle"},"subagents":"x"}"#, false, true, []),
        ]
        let thread = await open("s", token: token)
        for (state, busy, working, boxes) in cases {
            server.set(state, of: "s")
            await thread.resumePersistedChat(sessionId: "s", token: token)
            XCTAssertEqual(thread.busy, busy, state)
            XCTAssertEqual(thread.working, working, state)
            XCTAssertEqual(thread.subagents.map(\.sessionId), boxes, state)
        }
    }

    func testTheSidebarRowStaysOnWhileSubagentsRun() async throws {
        let token = signIn("a")
        server.add("hello", to: "s")
        server.page = { path, _ in
            path.hasSuffix("/agent/chats")
                ? #"{"cursor":"aaaaaaaaaa.1","snapshot":true,"chats":[{"sessionId":"s","title":"t","updated":"2026-12-29T00:00:00.000Z","working":true,"unread":false}],"drafts":[]}"#
                : nil
        }
        let thread = await open("s", token: token)
        await thread.loadChatList(token: token)
        server.set(#"{"status":"running","main":{"status":"idle"},\#(two)}"#, of: "s")
        await thread.resumePersistedChat(sessionId: "s", token: token)
        XCTAssertEqual(thread.chatHistory.map(\.working), [true])
        server.set(#"{"status":"idle","main":{"status":"idle"},"subagents":[]}"#, of: "s")
        await thread.resumePersistedChat(sessionId: "s", token: token)
        XCTAssertEqual(thread.chatHistory.map(\.working), [false])
    }

    func testAMessageQueuesOnlyBehindTheMainAgent() async throws {
        let token = signIn("a")
        server.add("hello", to: "s")
        server.set(#"{"status":"running","main":{"status":"idle"},\#(two)}"#, of: "s")
        let thread = await open("s", token: token)
        let ticket = try XCTUnwrap(thread.stageAgentSend("next"))
        XCTAssertEqual(thread.messages.last?.queued, false)
        let sent = await thread.deliverAgentSend(ticket, token: token)
        XCTAssertTrue(sent)
        XCTAssertNil(server.sends.last?["interrupt"])
        server.set(#"{"status":"running","main":{"status":"running"},\#(two)}"#, of: "s")
        await thread.resumePersistedChat(sessionId: "s", token: token)
        XCTAssertNotNil(thread.stageAgentSend("later"))
        XCTAssertEqual(thread.messages.last?.queued, true)
    }

    func testASubagentIsNotTheChatToComeBackTo() async throws {
        let token = signIn("a")
        server.add("Find hotels", to: "C")
        let thread = await open("C", token: token, isSubagent: true)
        thread.setAccountEmail("a@example.test")
        XCTAssertEqual(texts(thread), ["Find hotels"])
        await thread.loadChatList(token: token)
        XCTAssertEqual(thread.chatHistory, [])
        let ticket = try XCTUnwrap(thread.stageAgentSend("cheaper ones"))
        _ = await thread.deliverAgentSend(ticket, token: token)
        XCTAssertEqual(server.accepted.map(\.sid), ["C"])
        XCTAssertNil(UserDefaults.standard.dictionary(forKey: thread.localStorageKey(email: "a@example.test")))
    }

    func testASubagentNeverStartsAChat() async throws {
        let token = signIn("a")
        let thread = AgentThreadController(isSubagent: true)
        thread.noteLiveToken(token)
        XCTAssertNil(thread.stageAgentSend("hello"))
        XCTAssertEqual(server.startCount, 0)
    }

    func testOneThatIsGoneSaysSo() async throws {
        let token = signIn("a")
        server.missing = ["C"]
        let thread = await open("C", token: token, isSubagent: true)
        XCTAssertTrue(thread.isGone)
        XCTAssertNil(thread.sessionId)
    }

    func testItFinishesWhileOpenAndGoesOnWhenTypedTo() async throws {
        let token = signIn("a")
        server.add("Find hotels", to: "C")
        server.set(#"{"status":"running","main":{"status":"running"},"parent":{"sessionId":"P"}}"#, of: "C")
        let thread = await open("C", token: token, isSubagent: true)
        XCTAssertTrue(thread.busy)
        server.add("Two hotels", to: "C", role: "assistant")
        server.set(#"{"status":"idle","main":{"status":"idle"},"parent":{"sessionId":"P"}}"#, of: "C")
        await thread.resumePersistedChat(sessionId: "C", token: token)
        XCTAssertFalse(thread.busy)
        XCTAssertFalse(thread.isGone)
        XCTAssertEqual(texts(thread), ["Find hotels", "Two hotels"])
        XCTAssertNotNil(thread.stageAgentSend("cheaper ones"))
    }

    private func options(_ current: String) -> String {
        let models = ["opus", "sonnet", "haiku"].map { #"{"key":"\#($0)","name":"\#($0.capitalized)","version":"","efforts":["low","medium","high"]}"# }
        return #"{"models":[\#(models.joined(separator: ","))],"default":{"model":"opus","effort":"high"},"current":{"model":"\#(current)","effort":"medium"}}"#
    }

    private func settle(_ thread: AgentThreadController) async throws {
        for _ in 0..<100 where thread.modelStore.choice == nil { try await Task.sleep(for: .milliseconds(20)) }
    }

    func testItShowsItsOwnModelAndSendsAPick() async throws {
        server.page = { [main = options("opus"), child = options("haiku")] path, bearer in
            path.hasSuffix("model-options") ? (bearer == "child" ? child : main) : nil
        }
        let email = "\(UUID().uuidString)@example.test"
        let main = await open("P", token: "main")
        main.setAccountEmail(email)
        let child = await open("P-1", token: "child", isSubagent: true)
        child.setAccountEmail(email)
        main.reloadModelOptions()
        child.reloadModelOptions()
        try await settle(main)
        try await settle(child)
        XCTAssertEqual(main.modelStore.choice?.model, "opus")
        XCTAssertEqual(child.modelStore.choice, AgentModelChoice(model: "haiku", effort: "medium"))
        XCTAssertTrue(child.modelStore.shown)

        child.modelStore.pick(model: "sonnet")
        main.modelStore.pick(effort: "low")
        let ticket = try XCTUnwrap(child.stageAgentSend("Look again", attachments: [], interrupt: false))
        let sent = await child.deliverAgentSend(ticket, uiContext: AgentUiContext(client: "ios", view: "chat", title: ""), token: "child")
        XCTAssertTrue(sent)
        XCTAssertEqual((server.sends.last?["modelChoice"] as? [String: Any])?["model"] as? String, "sonnet")

        // Each saves all its picks at once. The main chat's unsent one is still there.
        let again = AgentModelStore()
        again.setAccount(email: email, workspace: "")
        again.open(sessionId: "P")
        XCTAssertEqual(again.choice?.effort, "low")
        UserDefaults.standard.removeObject(forKey: AgentModelStore.storageKey(workspace: "", email: email))
        UserDefaults(suiteName: "subagent-models")?.removeObject(forKey: AgentModelStore.storageKey(workspace: "", email: email))
    }

    func testItNeverGuessesItsModel() {
        let thread = AgentThreadController(sessionId: "P-1", isSubagent: true)
        thread.modelStore.open(sessionId: "P-1")
        let opus = AgentModelOption(key: "opus", name: "Opus", efforts: ["high"])
        thread.modelStore.apply(AgentModelOptions(models: [opus], default: .init(model: "opus", effort: "high"), current: nil))
        XCTAssertFalse(thread.modelStore.shown)
    }

    func testDraftsStayWithTheirSubagentAndAccount() {
        _ = signIn("a")
        SubagentDrafts["C"] = "half a"
        XCTAssertEqual(SubagentDrafts["C"], "half a")
        XCTAssertEqual(SubagentDrafts["D"], "")
        _ = signIn("b")
        XCTAssertEqual(SubagentDrafts["C"], "")
    }
}

/// Subagents of subagents, opened over each other.
@MainActor
final class SubagentStackTests: FakeServerCase {
    private let depth = 6
    private func ref(_ level: Int) -> SubagentRef { SubagentRef(sessionId: "L\(level)", title: "Level \(level)") }

    /// Each level is idle and has the next one at work.
    private func nest() {
        for level in 1...depth {
            server.add("Task \(level)", to: "L\(level)")
            let child = level < depth ? #"{"sessionId":"L\#(level + 1)","title":"Level \#(level + 1)"}"# : ""
            let main = level < depth ? "idle" : "running"
            server.set(#"{"status":"running","main":{"status":"\#(main)"},"subagents":[\#(child)],"parent":{"sessionId":"L\#(level - 1)"}}"#, of: "L\(level)")
        }
    }

    private func wait(_ what: String, until done: () -> Bool) async throws {
        for _ in 0..<200 where !done() { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertTrue(done(), what)
    }

    private func opened(token: String) async throws -> SubagentStack {
        let stack = SubagentStack()
        stack.account = .init(token: token, email: nil)
        for level in 1...depth {
            let from = stack.path.last
            // The box to tap comes from the page it is on.
            if let from { XCTAssertEqual(stack.thread(from)?.subagents.map { SubagentBoxItem($0).ref }, [ref(level)]) }
            XCTAssertTrue(stack.open(ref(level), from: from, base: "api/home"))
            stack.appeared(ref(level))
            try await wait("level \(level) loads") { stack.thread(ref(level))?.working == true }
        }
        return stack
    }

    func testEveryLevelHasTheBoxOfTheNext() async throws {
        nest()
        let stack = try await opened(token: signIn("a"))
        XCTAssertEqual(stack.path, (1...depth).map(ref))
        for level in 1..<depth {
            XCTAssertEqual(stack.thread(ref(level))?.busy, false, "only its subagent works")
        }
        XCTAssertEqual(stack.thread(ref(depth))?.busy, true)
        stack.closeAll()
    }

    func testBackGoesOneLevelAtATime() async throws {
        nest()
        let stack = try await opened(token: signIn("a"))
        for level in (1...depth).reversed() {
            let under = level > 1 ? stack.thread(ref(level - 1)) : nil
            stack.path.removeLast()
            XCTAssertNil(stack.thread(ref(level)))
            XCTAssertEqual(stack.path, (1..<level).map(ref))
            if let under { XCTAssertTrue(stack.thread(ref(level - 1)) === under, "the page is as it was left") }
        }
    }

    func testACoveredLevelKeepsUp() async throws {
        nest()
        let stack = try await opened(token: signIn("a"))
        server.add("All done", to: "L2", role: "assistant")
        server.set(#"{"status":"idle","main":{"status":"idle"},"subagents":[]}"#, of: "L2")
        let event = try XCTUnwrap(ChatSyncReply.event(#"{"sessionId":"L2","rev":"aaaaaaaaaa.999.0-h","keep":0,"messages":[{"role":"user","content":"Subagent finished","mailFrom":"L3","subagentResults":[{"sessionId":"L3","status":"completed"}]}],"status":"idle","main":{"status":"idle"},"subagents":[]}"#))
        let thread = try XCTUnwrap(stack.thread(ref(2)))
        thread.handle(event)
        XCTAssertFalse(thread.working)
        let rows = ChatRowsMemo().rows(messages: thread.messages, isBusy: thread.busy, usesEducation: true, workingLabel: "", subagents: thread.subagents)
        guard case .working(nil, let boxes) = rows.last else { return XCTFail("\(rows)") }
        XCTAssertEqual(boxes.map(\.phase), [.finished])
        XCTAssertEqual(stack.path.count, depth, "nothing on screen moves")
        stack.closeAll()
    }

    func testTheForegroundBringsEveryLevelUpToDate() async throws {
        nest()
        let token = signIn("a")
        let stack = try await opened(token: token)
        stack.account = nil
        for level in 1...depth { server.set(#"{"status":"idle","main":{"status":"idle"},"subagents":[]}"#, of: "L\(level)") }
        stack.account = .init(token: token, email: nil)
        try await wait("all are done") { (1...depth).allSatisfy { stack.thread(ref($0))?.working == false } }
        XCTAssertEqual(stack.path.count, depth)
        stack.closeAll()
    }

    func testOnlyTheLevelThatIsGoneCloses() async throws {
        nest()
        let token = signIn("a")
        let stack = try await opened(token: token)
        server.missing = ["L3"]
        stack.account = nil
        stack.account = .init(token: token, email: nil)
        try await wait("it closes") { !stack.path.contains(ref(3)) }
        XCTAssertEqual(stack.path, [1, 2, 4, 5, 6].map(ref))
        stack.closeAll()
    }

    func testASecondTapOpensNothing() {
        let stack = SubagentStack()
        let sibling = SubagentRef(sessionId: "S", title: nil)
        XCTAssertTrue(stack.open(ref(1), from: nil, base: "api/home"))
        XCTAssertFalse(stack.open(ref(1), from: nil, base: "api/home"))
        XCTAssertFalse(stack.open(sibling, from: nil, base: "api/home"))
        XCTAssertFalse(stack.open(ref(1), from: ref(1), base: "api/home"))
        XCTAssertEqual(stack.path, [ref(1)])
        stack.closeAll()
        XCTAssertTrue(stack.open(sibling, from: nil, base: "api/home"))
    }
}

@MainActor
final class SubagentBoxTests: XCTestCase {
    private func image(_ state: SubagentBoxItem.Phase, _ scheme: ColorScheme) throws -> CGImage {
        let working = state == .working
        let view = YLTintedOrb(size: 35, moving: working, compact: true, tint: working ? nil : YLTheme.muted)
            .background(scheme == .dark ? Color.black : .white)
            .environment(\.colorScheme, scheme)
        let renderer = ImageRenderer(content: view)
        renderer.scale = 3
        return try XCTUnwrap(renderer.cgImage)
    }

    /// Mean distance between the strongest and the weakest color channel.
    private func colorfulness(_ image: CGImage) -> Double {
        let w = image.width, h = image.height
        var px = [UInt8](repeating: 0, count: w * h * 4)
        let ctx = CGContext(data: &px, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
        var sum = 0
        for i in stride(from: 0, to: px.count, by: 4) {
            let c = [Int(px[i]), Int(px[i + 1]), Int(px[i + 2])]
            sum += c.max()! - c.min()!
        }
        return Double(sum) / Double(w * h)
    }

    func testADoneBoxIsGray() throws {
        for scheme in [ColorScheme.light, .dark] {
            let working = colorfulness(try image(.working, scheme))
            XCTAssertGreaterThan(working, 5, "\(scheme)")
            XCTAssertLessThan(colorfulness(try image(.finished, scheme)), working / 3, "\(scheme)")
        }
    }
}

/// Mail between agents: on the right like a typed message, colored like a reply.
@MainActor
final class AgentMailBubbleTests: XCTestCase {
    private static let size = CGSize(width: 390, height: 80)

    /// The glass just inside the bubble's top edge, near each side of the chat.
    private func sides(_ msg: ChatMessage, _ scheme: ColorScheme, _ palette: YLPalette) async throws -> (left: [Int], right: [Int]) {
        let view = ChatBubbleView(msg: msg, usesEducation: true, isWide: false, chatPagePadding: 16, colorScheme: scheme, palette: palette)
            .frame(width: Self.size.width, height: Self.size.height, alignment: .top)
            .background(scheme == .dark ? Color.black : Color(white: 0.9))
            .environment(\.colorScheme, scheme)
            .ignoresSafeArea()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(origin: .zero, size: Self.size)
        window.windowLevel = .alert
        window.overrideUserInterfaceStyle = scheme == .dark ? .dark : .light
        window.rootViewController = UIHostingController(rootView: view)
        window.isHidden = false
        defer { window.isHidden = true }
        try await Task.sleep(for: .milliseconds(400))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let image = UIGraphicsImageRenderer(size: Self.size, format: format).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        let cg = try XCTUnwrap(image.cgImage)
        func pixel(_ x: Int) -> [Int] {
            var px = [UInt8](repeating: 0, count: 4)
            let ctx = CGContext(data: &px, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
                                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
            ctx.draw(cg, in: CGRect(x: -x, y: -(cg.height - 1 - 9), width: cg.width, height: cg.height))
            return px.prefix(3).map(Int.init)
        }
        return (pixel(40), pixel(cg.width - 40))
    }

    private func distance(_ a: [Int], _ b: [Int]) -> Int { zip(a, b).map { abs($0 - $1) }.max() ?? 0 }

    func testMailIsOnTheRightInTheReplyColor() async throws {
        let text = "Find three hotels"
        for scheme in [ColorScheme.light, .dark] {
            for palette in [YLPalette.standard, .jype] {
                let reply = try await sides(ChatMessage(role: "assistant", content: text), scheme, palette)
                let mail = try await sides(ChatMessage(role: "user", content: text, mailFrom: "P"), scheme, palette)
                let typed = try await sides(ChatMessage(role: "user", content: text), scheme, palette)
                let name = "\(scheme) \(palette) reply \(reply) mail \(mail) typed \(typed)"
                XCTAssertLessThanOrEqual(distance(mail.right, reply.left), 3, name)
                XCTAssertLessThanOrEqual(distance(mail.left, reply.right), 3, name)
                XCTAssertGreaterThan(distance(typed.right, mail.right), 6, name)
                XCTAssertGreaterThan(distance(mail.right, mail.left), 3, name)
            }
        }
    }
}
