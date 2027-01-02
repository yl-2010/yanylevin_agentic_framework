import XCTest
@testable import YanLevin

@MainActor
final class ModelSelectorTests: XCTestCase {
    private var defaults: UserDefaults!
    private let suite = "yl.model.selector.tests"

    override func setUp() async throws {
        defaults = UserDefaults(suiteName: suite)
        defaults.removePersistentDomain(forName: suite)
    }

    override func tearDown() async throws {
        defaults.removePersistentDomain(forName: suite)
    }

    /// What the server sends. The app leaves out the last one.
    private let five = ["low", "medium", "high", "xhigh", "max"]

    private func options(
        current: AgentModelChoice? = nil,
        limited: Set<String> = [],
        resetAt: String? = nil
    ) -> AgentModelOptions {
        let rows = [("sonnet", "Sonnet", "5.6"), ("opus", "Opus", "5.6"), ("fable", "Fable", "5.2")]
        return AgentModelOptions(
            models: rows.map {
                AgentModelOption(
                    key: $0.0, name: $0.1, version: $0.2, efforts: five,
                    limited: limited.contains($0.0), resetAt: limited.contains($0.0) ? resetAt : nil
                )
            },
            default: .init(model: "opus", effort: "high"),
            current: current
        )
    }

    private func store(_ workspace: String = "") -> AgentModelStore {
        let store = AgentModelStore(defaults: defaults)
        store.setAccount(email: "a@x.com", workspace: workspace)
        return store
    }

    func testReadsTheContract() throws {
        let json = #"{"models":[{"key":"fable","name":"Fable","version":"5.2","efforts":["low","high"],"fast":true,"limited":true,"resetAt":"2026-12-22T23:30:00.000Z"},{"key":"opus","name":"Opus","version":"5.6","efforts":["high"],"fast":false,"limited":false,"resetAt":null}],"default":{"model":"opus","effort":"high","fast":false},"current":{"model":"fable","effort":"low","fast":true}}"#
        let options = try JSONDecoder().decode(AgentModelOptions.self, from: Data(json.utf8))
        XCTAssertEqual(options.models.map(\.key), ["fable", "opus"])
        XCTAssertEqual(options.models[0].fullName, "Fable 5.2")
        XCTAssertNotNil(options.models[0].resetDate)
        XCTAssertEqual(options.current, .init(model: "fable", effort: "low"))
        let reset = try XCTUnwrap(options.models[0].resetDate)
        XCTAssertTrue(options.models[0].isLimited(now: reset.addingTimeInterval(-1)))
        XCTAssertFalse(options.models[0].isLimited(now: reset.addingTimeInterval(1)))
        XCTAssertNotNil(AgentModelOption(key: "x", name: "X", efforts: [], limited: true, resetAt: "2026-12-22T23:30:00Z").resetDate)
    }

    func testStartsOnTheServersDefaultAndHidesUntilThen() {
        let store = store()
        XCTAssertFalse(store.shown)
        store.apply(options())
        XCTAssertTrue(store.shown)
        XCTAssertEqual(store.choice, .init(model: "opus", effort: "high"))
    }

    func testEachChatKeepsItsOwnChoice() {
        let store = store()
        store.apply(options())
        store.open(sessionId: "one")
        store.apply(options(current: .init(model: "sonnet", effort: "low")))
        store.pick(effort: "xhigh")
        store.open(sessionId: "two")
        XCTAssertTrue(store.loading)
        XCTAssertNil(store.choiceToSend)
        store.apply(options(current: .init(model: "fable", effort: "high")))
        XCTAssertEqual(store.choice?.model, "fable")
        store.open(sessionId: "one")
        XCTAssertEqual(store.choice, .init(model: "sonnet", effort: "xhigh"))
        store.open(sessionId: nil)
        XCTAssertEqual(store.choice?.model, "opus")
    }

    func testAnUnsentPickSurvivesARelaunch() {
        let first = store()
        first.apply(options())
        first.pick(model: "fable")
        first.open(sessionId: "s")
        first.apply(options(current: .init(model: "opus", effort: "high")))
        first.pick(effort: "low")

        let second = store()
        XCTAssertEqual(second.choice, .init(model: "fable", effort: "high"))
        second.open(sessionId: "s")
        XCTAssertEqual(second.choice, .init(model: "opus", effort: "low"))
        // JYPE is its own place.
        XCTAssertNil(store("jype").choice)
    }

    func testAnUnsentPickSurvivesALostChat() {
        let store = store()
        store.open(sessionId: "gone")
        store.apply(options(current: .init(model: "opus", effort: "high")))
        store.pick(model: "fable")
        store.didLose(sessionId: "gone")
        store.open(sessionId: nil)
        XCTAssertEqual(store.choice?.model, "fable")
    }

    func testASendHandsThePickToTheServer() {
        let store = store()
        store.apply(options())
        store.pick(model: "fable")
        let sent = store.choiceToSend
        store.didStart(sessionId: "new", with: sent)
        store.open(sessionId: "new")
        XCTAssertEqual(store.choice?.model, "fable")
        // Refused here: the pick is still this chat's.
        XCTAssertEqual(self.store().choice?.model, "opus")
        // Picked again while the first send was on its way.
        store.pick(effort: "xhigh")
        store.didSend(sessionId: "new", with: sent)
        XCTAssertEqual(store.choice?.effort, "xhigh")
        store.didSend(sessionId: "new", with: store.choiceToSend)
        // Another device moves the chat. Nothing unsent is left to hide it.
        store.apply(options(current: .init(model: "sonnet", effort: "low")))
        XCTAssertEqual(store.choice?.model, "sonnet")
    }

    func testALimitNeverSwitchesTheModel() {
        let store = store()
        store.apply(options(limited: ["opus", "fable"]))
        XCTAssertEqual(store.choice?.model, "opus")
        XCTAssertEqual(store.choiceToSend?.model, "opus")
        store.pick(model: "fable")
        XCTAssertEqual(store.choice?.model, "opus")
        store.pick(model: "sonnet")
        XCTAssertEqual(store.choice?.model, "sonnet")
    }

    func testDropsWhatTheServerNoLongerOffers() {
        let store = store()
        store.apply(options())
        store.pick(model: "fable")
        store.pick(effort: "xhigh")
        let small = AgentModelOptions(
            models: [.init(key: "fable", name: "Fable", version: "5.2", efforts: ["low", "medium", "high"])],
            default: .init(model: "fable", effort: "medium"),
            current: nil
        )
        store.apply(small)
        XCTAssertEqual(store.choice, .init(model: "fable", effort: "medium"))
    }

    func testMaxHasNoColumn() throws {
        XCTAssertEqual(options().models[0].efforts, ["low", "medium", "high", "xhigh"])
        let json = #"{"key":"opus","name":"Opus","efforts":["low","medium","high","xhigh","max"]}"#
        let read = try JSONDecoder().decode(AgentModelOption.self, from: Data(json.utf8))
        XCTAssertEqual(read.efforts, ["low", "medium", "high", "xhigh"])
    }

    func testAChatOnMaxShowsTheHighestLevelLeft() {
        let store = store()
        store.apply(options())
        store.open(sessionId: "old")
        store.apply(options(current: .init(model: "opus", effort: "max")))
        XCTAssertEqual(store.choice, .init(model: "opus", effort: "xhigh"))
        XCTAssertEqual(store.choiceToSend, .init(model: "opus", effort: "xhigh"))
        store.pick(effort: "low")
        XCTAssertEqual(store.choice?.effort, "low")
        store.pick(effort: "xhigh")
        XCTAssertEqual(store.choice?.effort, "xhigh")
        // Fewer levels, and a default that is not the highest of them.
        store.open(sessionId: "other")
        store.apply(AgentModelOptions(
            models: [.init(key: "opus", name: "Opus", efforts: ["low", "medium", "high"])],
            default: .init(model: "opus", effort: "medium"),
            current: .init(model: "opus", effort: "max")
        ))
        XCTAssertEqual(store.choice?.effort, "high")
    }

    /// Saved by a build that still had the column.
    func testASavedMaxPickIsSentAsTheHighestLevelAndThenGone() throws {
        let row = #"{"key":"opus","name":"Opus","version":"5.6","efforts":["low","medium","high","xhigh","max"],"limited":false}"#
        let json = #"{"picks":{"":{"model":"opus","effort":"max"},"s":{"model":"opus","effort":"max"}},"options":{"models":[\#(row)],"default":{"model":"opus","effort":"high"}}}"#
        defaults.set(Data(json.utf8), forKey: AgentModelStore.storageKey(workspace: "", email: "a@x.com"))
        let store = store()
        XCTAssertEqual(store.models.first?.efforts.last, "xhigh")
        XCTAssertEqual(store.choice, .init(model: "opus", effort: "xhigh"))
        store.didStart(sessionId: "new", with: store.choiceToSend)
        XCTAssertEqual(store.choice?.effort, "high", "The blank chat is back on the default.")
        store.open(sessionId: "s")
        XCTAssertEqual(store.choice?.effort, "xhigh")
        store.didSend(sessionId: "s", with: store.choiceToSend)
        store.apply(options(current: .init(model: "opus", effort: "low")))
        XCTAssertEqual(store.choice?.effort, "low")
    }

    func testAChatWithAFixedModelShowsItsTitleAndLeavesOthersAlone() {
        let store = store()
        store.apply(options())
        store.open(sessionId: "fixed")
        store.apply(AgentModelOptions(models: [], default: .init(model: "opus", effort: "high"), current: nil))
        XCTAssertFalse(store.shown)
        XCTAssertFalse(store.loading)
        XCTAssertNil(store.choiceToSend)
        store.open(sessionId: nil)
        XCTAssertTrue(store.shown)
        XCTAssertEqual(store.models.count, 3)
    }

    func testAnExtraModelStaysInItsOwnChat() {
        let store = store()
        store.apply(options())
        store.open(sessionId: "old")
        let extra = AgentModelOption(key: "haiku", name: "Haiku", version: "5.5", efforts: five)
        store.apply(AgentModelOptions(
            models: [extra] + options(limited: ["fable"]).models,
            default: .init(model: "opus", effort: "high"),
            current: .init(model: "haiku", effort: "medium")
        ))
        XCTAssertEqual(store.choice?.model, "haiku")
        store.open(sessionId: nil)
        XCTAssertEqual(store.models.map(\.key), ["sonnet", "opus", "fable"])
        XCTAssertTrue(store.models[2].isLimited())
    }

    func testANewChatOpensOnAUsedUpModelAndKeepsThePick() {
        let store = store()
        store.apply(options())
        store.pick(model: "fable")
        store.apply(options(limited: ["fable"]))
        XCTAssertNil(store.choiceToStart)
        store.didStart(sessionId: "new", with: store.choiceToStart)
        store.open(sessionId: "new")
        store.apply(options(limited: ["fable"], resetAt: nil))
        XCTAssertEqual(store.choice?.model, "fable")
        XCTAssertEqual(store.choiceToSend?.model, "fable")
        store.open(sessionId: nil)
        XCTAssertEqual(store.choice?.model, "opus")
    }

    func testLimitLinesGroupByResetTime() {
        let noon = Calendar.current.date(bySettingHour: 12, minute: 0, second: 0, of: Date())!
        let reset = ISO8601DateFormatter().string(from: noon.addingTimeInterval(3 * 3600))
        let lines = ModelWords.limits(options(limited: ["opus", "fable"], resetAt: reset).models, now: noon)
        XCTAssertEqual(lines.count, 1)
        XCTAssertTrue(lines[0].hasPrefix("Opus and Fable are out until 3:00"), lines[0])
        XCTAssertEqual(ModelWords.limits(options(limited: ["fable"]).models), ["Fable is unavailable"])
    }

    func testRefusalsAreToldApartByCode() throws {
        func bubble(_ json: String) throws -> ChatMessage {
            AgentThreadController.failure(for: APIError.refused(try XCTUnwrap(APIRefusal(Data(json.utf8)))))
        }
        let limit = try bubble(#"{"ok":false,"code":"model_limit","error":"Fable is used up until 3 PM.","model":"fable","resetAt":null}"#)
        XCTAssertEqual(limit.content, "Fable is used up until 3 PM.")
        XCTAssertTrue(limit.notice)
        XCTAssertEqual(try bubble(#"{"code":"model_not_allowed","error":"No."}"#).content, "No.")
        XCTAssertTrue(try bubble(#"{"code":"queue_full","error":"x"}"#).content.hasPrefix("Queue full"))
        XCTAssertNil(APIRefusal(Data(#"{"error":"busy"}"#.utf8)))
        XCTAssertTrue(AgentThreadController.failure(for: APIError.http(429, "")).content.hasPrefix("Queue full"))
        XCTAssertTrue(AgentThreadController.failure(for: APIError.offline("x")).content.hasPrefix("Home agent unavailable"))
    }

    // MARK: the Voice tab

    private func voice() -> AgentModelStore {
        let store = AgentModelStore.voice(defaults: defaults)
        store.setAccount(email: "a@x.com", workspace: "voice")
        return store
    }

    func testVoiceOffersTheChatsModelsAndStartsOnSonnet() {
        let voice = voice()
        XCTAssertFalse(voice.shown)
        XCTAssertNil(voice.choiceToSend)
        voice.apply(options())
        let chat = store()
        chat.apply(options())
        XCTAssertEqual(voice.models, chat.models)
        XCTAssertEqual(voice.choice, .init(model: "sonnet", effort: "medium"))
        XCTAssertEqual(chat.choice, .init(model: "opus", effort: "high"))
    }

    func testVoiceKeepsItsPickAcrossSendsAndRelaunchesAndApartFromChat() {
        let first = voice()
        first.apply(options())
        first.pick(model: "fable")
        first.pick(effort: "low")
        let pick = AgentModelChoice(model: "fable", effort: "low")
        XCTAssertEqual(first.choiceToSend, pick)
        XCTAssertEqual(first.choiceToSend, pick, "A send does not use up the pick.")
        XCTAssertEqual(voice().choiceToSend, pick, "Known before the network answers.")

        let chat = store()
        chat.apply(options())
        XCTAssertEqual(chat.choice?.model, "opus")
        chat.pick(model: "sonnet")
        XCTAssertEqual(voice().choice, pick)
    }

    func testVoiceTakesTheServersDefaultWhenItsStartIsGone() {
        let voice = voice()
        voice.apply(AgentModelOptions(
            models: [.init(key: "opus", name: "Opus", efforts: five)],
            default: .init(model: "opus", effort: "high"),
            current: nil
        ))
        XCTAssertEqual(voice.choiceToSend, .init(model: "opus", effort: "high"))
    }

    func testARecordingCarriesTheChoiceAsTheChatSendsIt() throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("voice-model-test.wav")
        try Data("RIFFtest".utf8).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        func parts(_ choice: AgentModelChoice?) throws -> [String: String] {
            let (body, type) = try VoiceStore.multipart(file: file, device: "phone", modelChoice: choice)
            let boundary = try XCTUnwrap(type.components(separatedBy: "boundary=").last)
            var found: [String: String] = [:]
            for part in String(decoding: body, as: UTF8.self).components(separatedBy: "--\(boundary)") {
                let halves = part.components(separatedBy: "\r\n\r\n")
                guard halves.count == 2, let name = halves[0].components(separatedBy: "; name=\"").last?.components(separatedBy: "\"").first else { continue }
                found[name] = halves[1].trimmingCharacters(in: .newlines)
            }
            return found
        }
        let sent = try parts(.init(model: "opus", effort: "xhigh"))
        XCTAssertEqual(Set(sent.keys), ["audio", "device", "modelChoice"])
        XCTAssertEqual(sent["audio"], "RIFFtest")
        XCTAssertEqual(sent["device"], "phone")
        let choice = try JSONSerialization.jsonObject(with: Data(try XCTUnwrap(sent["modelChoice"]).utf8)) as? [String: String]
        XCTAssertEqual(choice, ["model": "opus", "effort": "xhigh"])
        XCTAssertEqual(Set(try parts(nil).keys), ["audio", "device"], "Without a list, the server uses its own.")
    }

    // MARK: a model with no capacity

    func testReadsTheResumeUnderACutOffReply() throws {
        let json = #"{"role":"assistant","content":"The reply was cut off.","at":"2026-12-21T00:00:00.000Z","resume":{"id":"a-1","by":"3f9a1c0b7d52"}}"#
        let row = try JSONDecoder().decode(AgentChatWireMessage.self, from: Data(json.utf8))
        XCTAssertEqual(row.resume, ChatResume(id: "a-1", by: "3f9a1c0b7d52"))
        let kept = try JSONDecoder().decode(ChatMessage.self, from: Data(json.utf8))
        let back = try JSONDecoder().decode(ChatMessage.self, from: JSONEncoder().encode(kept))
        XCTAssertEqual(back.resume, row.resume)
        let plain = try JSONDecoder().decode(AgentChatWireMessage.self, from: Data(#"{"role":"assistant","content":"Hi"}"#.utf8))
        XCTAssertNil(plain.resume)
    }

    func testOnlyTheSenderMayResume() throws {
        let mine = ChatResume(id: "a", by: "me1"), theirs = ChatResume(id: "b", by: "them1")
        let first = store("jype")
        XCTAssertTrue(first.mayResume(theirs), "The server decides until it has said who this is.")
        var options = options()
        options.me = "me1"
        first.apply(options)
        XCTAssertTrue(first.mayResume(mine))
        XCTAssertFalse(first.mayResume(theirs))
        // Known before the network answers, after a relaunch and in any chat.
        let second = store("jype")
        XCTAssertFalse(second.mayResume(theirs))
        second.open(sessionId: "s")
        second.apply(self.options())
        XCTAssertFalse(second.mayResume(theirs))
    }

    func testAResumeNamesTheErrorAndCarriesNoText() throws {
        let body = AgentMessageBody(
            sessionId: "s", message: "", attachments: nil, uiContext: nil,
            modelChoice: .init(model: "sonnet", effort: "low"),
            resume: "a-1", clientId: "resume-a-1"
        )
        let sent = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(body)) as? [String: Any])
        XCTAssertEqual(Set(sent.keys), ["sessionId", "modelChoice", "resume", "clientId"])
        XCTAssertEqual(sent["resume"] as? String, "a-1")
        let plain = AgentMessageBody(sessionId: "s", message: "hi", attachments: nil, uiContext: nil)
        let words = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(plain)) as? [String: Any])
        XCTAssertEqual(Set(words.keys), ["sessionId", "message"])
    }

    func testReadsWhyAResumeWasRefused() throws {
        for code in ["resume_gone", "resume_not_yours", "resume_files_gone"] {
            let json = #"{"ok":false,"code":"\#(code)","error":"Why."}"#
            XCTAssertEqual(APIRefusal(Data(json.utf8))?.code, code)
        }
    }

    // MARK: a message that a safeguard stopped

    private func blockJSON(_ answer: String = "null", by: String = "me1") -> String {
        #"{"id":"b-1","by":"\#(by)","reason":"safeguard","model":"opus","choices":[{"id":"continue","label":"Continue on Sonnet","modelChoice":{"model":"sonnet","effort":"high"}},{"id":"stop","label":"Stop"}],"answer":\#(answer)}"#
    }

    private func block(_ answer: String = "null", by: String = "me1") throws -> ChatBlock {
        try JSONDecoder().decode(ChatBlock.self, from: Data(blockJSON(answer, by: by).utf8))
    }

    func testReadsTheChoiceAfterASafeguard() throws {
        func row(_ blocked: String) throws -> AgentChatWireMessage {
            let json = #"{"role":"assistant","content":"Stopped.","at":"2027-01-01T00:00:00.000Z","blocked":\#(blocked)}"#
            return try JSONDecoder().decode(AgentChatWireMessage.self, from: Data(json.utf8))
        }
        let open = try row(blockJSON())
        XCTAssertEqual(open.blocked?.choices.map(\.label), ["Continue on Sonnet", "Stop"])
        XCTAssertEqual(open.blocked?.choices.map(\.modelChoice), [.init(model: "sonnet", effort: "high"), nil])
        XCTAssertEqual(open.bubble?.blocked, open.blocked)
        XCTAssertEqual(open.blocked?.isOpen, true)
        // The saved copy is what a relaunch draws first.
        let saved = try JSONDecoder().decode(AgentChatWireMessage.self, from: JSONEncoder().encode(open))
        XCTAssertEqual(saved.blocked, open.blocked)
        let kept = try JSONDecoder().decode(ChatMessage.self, from: JSONEncoder().encode(XCTUnwrap(open.bubble)))
        XCTAssertEqual(kept.blocked, open.blocked)
        for answer in ["continue", "stop", "skipped"] {
            XCTAssertEqual(try row(blockJSON("\"\(answer)\"")).blocked?.isOpen, false)
        }
        // A bad one costs only its buttons.
        let bad = try row(#"{"id":7}"#)
        XCTAssertNil(bad.blocked)
        XCTAssertEqual(bad.content, "Stopped.")
    }

    func testWhoSeesTheChoice() throws {
        let store = store()
        XCTAssertTrue(store.mayAnswer(try block(by: "them1")), "The server decides until it has said who this is.")
        var options = options()
        options.me = "me1"
        store.apply(options)
        XCTAssertTrue(store.mayAnswer(try block()))
        XCTAssertTrue(store.mayAnswer(try block(by: "")), "No account: whoever opens the chat.")
        XCTAssertFalse(store.mayAnswer(try block(by: "them1")))
        XCTAssertFalse(store.mayAnswer(try block(#""stop""#)))
        let none = #"{"id":"b","by":"me1","choices":[],"answer":null}"#
        XCTAssertFalse(store.mayAnswer(try JSONDecoder().decode(ChatBlock.self, from: Data(none.utf8))))
    }

    func testAnAnswerCarriesNoTextAndNoModel() throws {
        let body = AgentMessageBody(
            sessionId: "s", message: "", attachments: nil, uiContext: nil,
            block: "b-1", answer: "continue", clientId: "continue-b-1"
        )
        let sent = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(body)) as? [String: String])
        XCTAssertEqual(sent, ["sessionId": "s", "block": "b-1", "answer": "continue", "clientId": "continue-b-1"])
        for code in ["block_gone", "block_not_yours", "block_files_gone"] {
            XCTAssertEqual(APIRefusal(Data(#"{"code":"\#(code)","error":"Why."}"#.utf8))?.code, code)
        }
    }

    func testTheListSaysNeedsAnswer() throws {
        func state(_ fields: String) throws -> ChatHistoryRowState {
            let json = #"{"sessionId":"s","title":"t","updated":"2027-01-01T00:00:00.000Z"\#(fields)}"#
            let chat = try JSONDecoder().decode(AgentChatListItem.self, from: Data(json.utf8))
            return try XCTUnwrap(ChatHistoryGrouping.entries(chats: [chat], drafts: [], pending: []).first).state
        }
        XCTAssertEqual(try state(#","unread":true,"needsAnswer":true"#), .asks)
        XCTAssertEqual(try state(#","working":true,"needsAnswer":true"#), .working)
        XCTAssertEqual(try state(#","unread":true"#), .unread)
        XCTAssertEqual(ChatHistoryRowState.asks.accessibilityValue, "Needs answer")
    }
}

/// Answering a stopped message against a server.
@MainActor
final class SafeguardChoiceTests: FakeServerCase {
    private let email = "choice@example.test"

    override func tearDown() async throws {
        UserDefaults.standard.removeObject(forKey: AgentModelStore.storageKey(workspace: "", email: email))
        try await super.tearDown()
    }

    private func rows(_ answer: String) -> String {
        #"{"messages":[{"role":"user","content":"go"},{"role":"assistant","content":"Stopped.","blocked":{"id":"b-1","by":"me1","choices":[{"id":"continue","label":"Continue on Sonnet","modelChoice":{"model":"sonnet","effort":"high"}},{"id":"stop","label":"Stop"}],"answer":\#(answer)}}]}"#
    }

    private func options(_ model: String, _ effort: String) -> String {
        #"{"models":[{"key":"opus","name":"Opus","efforts":["low","medium","high"]},{"key":"sonnet","name":"Sonnet","efforts":["low","medium","high"]}],"default":{"model":"opus","effort":"high"},"current":{"model":"\#(model)","effort":"\#(effort)"},"me":"me1"}"#
    }

    /// A chat on Opus with an open choice, and a pick here that nothing sent yet.
    private func open() async throws -> (AgentThreadController, String) {
        let token = signIn("choice")
        server.page = { [options = options("opus", "high")] path, _ in path.hasSuffix("model-options") ? options : nil }
        server.set(rows("null"), of: "s")
        let thread = AgentThreadController()
        thread.setAccountEmail(email)
        await thread.resumePersistedChat(sessionId: "s", token: token)
        try await until { thread.modelStore.choiceToSend?.model == "opus" }
        thread.modelStore.pick(effort: "low")
        XCTAssertEqual(thread.modelStore.choice, .init(model: "opus", effort: "low"))
        XCTAssertTrue(thread.modelStore.mayAnswer(try XCTUnwrap(thread.messages.last?.blocked)))
        return (thread, token)
    }

    private func until(_ done: () -> Bool) async throws {
        for _ in 0..<100 where !done() { try await Task.sleep(for: .milliseconds(50)) }
        XCTAssertTrue(done())
    }

    private func choice(_ thread: AgentThreadController, _ id: String) throws -> ChatBlock.Choice {
        try XCTUnwrap(thread.messages.last?.blocked?.choices.first { $0.id == id })
    }

    func testContinueMovesThePickerToSonnet() async throws {
        let (thread, token) = try await open()
        let choice = try choice(thread, "continue")
        server.onMessage = { [server, rows = rows(#""continue""#)] _ in server.set(rows, of: "s"); return nil }
        server.page = { [options = options("sonnet", "high")] path, _ in path.hasSuffix("model-options") ? options : nil }
        await thread.resumeReply("b-1", answer: choice, token: token)
        let sent = try XCTUnwrap(server.sends.last)
        XCTAssertEqual(sent["block"] as? String, "b-1")
        XCTAssertEqual(sent["answer"] as? String, "continue")
        XCTAssertNil(sent["modelChoice"])
        XCTAssertNil(sent["message"])
        XCTAssertEqual(thread.messages.last?.blocked?.isOpen, false)
        XCTAssertEqual(thread.modelStore.choice, .init(model: "sonnet", effort: "high"))
    }

    func testAnAnswerFromAnotherDeviceMovesThePicker() async throws {
        let (thread, token) = try await open()
        server.set(rows(#""continue""#), of: "s")
        server.page = { [options = options("sonnet", "high")] path, _ in path.hasSuffix("model-options") ? options : nil }
        await thread.resumePersistedChat(sessionId: "s", token: token)
        XCTAssertEqual(thread.messages.last?.blocked?.isOpen, false)
        XCTAssertEqual(thread.modelStore.choice, .init(model: "sonnet", effort: "high"))
    }

    func testStopKeepsTheModel() async throws {
        let (thread, token) = try await open()
        let choice = try choice(thread, "stop")
        server.onMessage = { [server, rows = rows(#""stop""#)] _ in server.set(rows, of: "s"); return nil }
        await thread.resumeReply("b-1", answer: choice, token: token)
        XCTAssertEqual(thread.messages.last?.blocked?.isOpen, false)
        XCTAssertEqual(thread.messages.count, 2)
        XCTAssertEqual(thread.modelStore.choice, .init(model: "opus", effort: "low"))
    }

    func testARefusalKeepsTheChoiceAndSaysWhy() async throws {
        let (thread, token) = try await open()
        let choice = try choice(thread, "continue")
        for (status, code) in [(429, "model_limit"), (403, "block_not_yours"), (409, "block_files_gone")] {
            server.onMessage = { _ in (status, #"{"code":"\#(code)","error":"Why \#(code)."}"#) }
            await thread.resumeReply("b-1", answer: choice, token: token)
            XCTAssertEqual(texts(thread), ["go", "Stopped.", "Why \(code)."])
            XCTAssertEqual(thread.messages[1].blocked?.isOpen, true)
        }
        // Answered elsewhere in the meantime. The chat says it, so nothing else does.
        server.onMessage = { [server, rows = rows(#""stop""#)] _ in
            server.set(rows, of: "s")
            return (409, #"{"code":"block_gone","error":"That was already answered."}"#)
        }
        await thread.resumeReply("b-1", answer: choice, token: token)
        XCTAssertEqual(texts(thread), ["go", "Stopped."])
        XCTAssertEqual(thread.messages[1].blocked?.answer, "stop")
    }
}
