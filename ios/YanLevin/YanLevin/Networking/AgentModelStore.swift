import Combine
import Foundation

/// What one chat runs on. `model` is a key from `agent/model-options`.
struct AgentModelChoice: Codable, Equatable {
    var model: String
    var effort: String
}

struct AgentModelOption: Codable, Equatable, Identifiable {
    let key: String
    let name: String
    let version: String
    /// Lowest first, without `hiddenEffort`.
    let efforts: [String]
    /// The person has used up this model until `resetAt`.
    let limited: Bool
    let resetAt: String?

    var id: String { key }

    /// The server offers this level, and the app has no column for it. A choice
    /// already on it becomes the highest level left.
    static let hiddenEffort = "max"

    var fullName: String {
        version.isEmpty || name.hasSuffix(version) ? name : "\(name) \(version)"
    }

    init(
        key: String,
        name: String,
        version: String = "",
        efforts: [String],
        limited: Bool = false,
        resetAt: String? = nil
    ) {
        self.key = key
        self.name = name
        self.version = version
        self.efforts = efforts.filter { $0 != Self.hiddenEffort }
        self.limited = limited
        self.resetAt = resetAt
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        key = try c.decode(String.self, forKey: .key)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? key.capitalized
        version = try c.decodeIfPresent(String.self, forKey: .version) ?? ""
        efforts = (try c.decodeIfPresent([String].self, forKey: .efforts) ?? []).filter { $0 != Self.hiddenEffort }
        limited = try c.decodeIfPresent(Bool.self, forKey: .limited) ?? false
        resetAt = try c.decodeIfPresent(String.self, forKey: .resetAt)
    }

    var resetDate: Date? {
        guard let resetAt else { return nil }
        return (try? Date(resetAt, strategy: .iso8601.year().month().day().time(includingFractionalSeconds: true)))
            ?? (try? Date(resetAt, strategy: .iso8601))
    }

    func isLimited(now: Date = Date()) -> Bool {
        limited && (resetDate.map { $0 > now } ?? true)
    }
}

struct AgentModelOptions: Codable {
    let models: [AgentModelOption]
    let `default`: AgentModelChoice?
    let current: AgentModelChoice?
    /// This person's sender id. Matches `ChatResume.by` on their own messages.
    var me: String? = nil
}

/// The models this person can use and the one each chat is on. Everything here
/// comes from `GET <base>/agent/model-options`. A pick stays on this device until
/// a send carries it, so it survives a relaunch and a chat the Mac has dropped.
///
/// `AgentThreadController` owns one and does not republish it. A streaming reply
/// redraws the chat, and must not redraw the tray under a finger.
@MainActor
final class AgentModelStore: ObservableObject {
    @Published private(set) var models: [AgentModelOption] = []
    /// What the bar shows for the open chat.
    @Published private(set) var choice: AgentModelChoice?
    /// The open chat's choice is not known yet. The bar still shows the last one, faded.
    @Published private(set) var loading = false
    /// The bar shows the selector. False leaves the chat title, as before.
    @Published private(set) var shown = false
    /// This person's sender id, once the server has said it.
    @Published private(set) var me: String?
    @Published var trayOpen = false

    private struct Saved: Codable {
        /// Picks no send has carried yet, by session. The blank chat is "".
        var picks: [String: AgentModelChoice] = [:]
        var options: AgentModelOptions?
    }

    private let defaults: UserDefaults
    /// Set for voice, which has one choice and starts on its own model.
    private let start: AgentModelChoice?
    private var scope = ""
    private var sessionId = ""
    private var saved = Saved()
    private var current: [String: AgentModelChoice] = [:]
    /// What each chat offers, once asked. One started on another model keeps that
    /// model, and one that runs on a fixed model offers none.
    private var offered: [String: [AgentModelOption]] = [:]
    /// The server has no answer for this chat, so the bar goes back to the title.
    private var failed = false
    private var generation = 0

    /// False for a subagent. The agent that started it chose its model, so the
    /// default says nothing about it.
    private let guesses: Bool

    init(defaults: UserDefaults = .standard, start: AgentModelChoice? = nil, guesses: Bool = true) {
        self.defaults = defaults
        self.guesses = guesses
        self.start = start
    }

    /// The Voice tab's choice. No chat is ever open in it, so its pick stays saved.
    /// The start is `VOICE_LIVE_MODEL_SPEC` in `server/personal-agent.js`.
    static func voice(defaults: UserDefaults = .standard) -> AgentModelStore {
        AgentModelStore(defaults: defaults, start: .init(model: "sonnet", effort: "medium"))
    }

    static func storageKey(workspace: String, email: String) -> String {
        let place = ["jype", "voice"].contains(workspace) ? "\(workspace):" : ""
        return "agent-model-v1:\(place)\(email.lowercased())"
    }

    var option: AgentModelOption? { models.first { $0.key == choice?.model } }
    /// Nil lets the server keep what the chat is on.
    var choiceToSend: AgentModelChoice? { loading ? nil : choice }
    /// For a chat opened with no message yet. Naming a used-up model would refuse it.
    var choiceToStart: AgentModelChoice? { option?.isLimited() == true ? nil : choiceToSend }
    /// Only the sender may resume. The server refuses anyone else, so an unknown
    /// id still offers it.
    func mayResume(_ resume: ChatResume) -> Bool { me == nil || resume.by == me }
    /// The same for the choice after a safeguard. With no sender id on it, whoever
    /// opens the chat may choose.
    func mayAnswer(_ block: ChatBlock) -> Bool { block.isOpen && isMine(block) }
    private func isMine(_ block: ChatBlock) -> Bool {
        let by = block.by ?? ""
        return me == nil || by.isEmpty || by == me
    }
    /// The open chat's models were asked for and did not arrive.
    var lacksOptions: Bool { failed }

    // MARK: which chat

    func setAccount(email: String?, workspace: String) {
        guard let email, !email.isEmpty else { return }
        let next = Self.storageKey(workspace: workspace, email: email)
        guard next != scope else { return }
        scope = next
        saved = defaults.data(forKey: next).flatMap { try? JSONDecoder().decode(Saved.self, from: $0) } ?? Saved()
        current = [:]
        offered = [:]
        failed = false
        choice = nil
        generation += 1
        refresh()
    }

    func open(sessionId sid: String?) {
        let next = sid ?? ""
        guard next != sessionId else { return }
        sessionId = next
        failed = false
        generation += 1
        refresh()
    }

    /// The blank chat became `sid`, started with `sent`. Nil when the start did not
    /// name a model, so the pick goes along unsent.
    func didStart(sessionId sid: String, with sent: AgentModelChoice?) {
        guard let sent else {
            guard let pick = saved.picks.removeValue(forKey: "") else { return }
            saved.picks[sid] = pick
            save()
            return refresh()
        }
        current[sid] = sent
        if fitted(saved.picks[""], in: "") == sent {
            saved.picks[""] = nil
            saved.picks[sid] = sent
            save()
        }
        refresh()
    }

    /// A send carried `sent`, so the server remembers it now.
    func didSend(sessionId sid: String, with sent: AgentModelChoice?) {
        guard let sent else { return }
        current[sid] = sent
        if fitted(saved.picks[sid], in: sid) == sent {
            saved.picks[sid] = nil
            save()
        }
        refresh()
    }

    /// A choice after a safeguard, made here or on another device. The server moved the
    /// chat to that choice's model, and a pick from before it no longer counts.
    func didAnswer(sessionId sid: String, _ block: ChatBlock) {
        guard isMine(block),
              let next = block.choices.first(where: { $0.id == block.answer })?.modelChoice else { return }
        current[sid] = next
        if saved.picks.removeValue(forKey: sid) != nil { save() }
        refresh()
    }

    /// The Mac no longer has this chat. Its unsent pick moves to the blank one.
    func didLose(sessionId sid: String) {
        current[sid] = nil
        offered[sid] = nil
        guard let pick = saved.picks.removeValue(forKey: sid) else { return }
        saved.picks[""] = pick
        save()
        refresh()
    }

    // MARK: picking

    func pick(model key: String) {
        guard var next = choiceToSend, let option = models.first(where: { $0.key == key }), !option.isLimited() else { return }
        next.model = key
        set(next)
    }

    func pick(effort: String) {
        guard var next = choiceToSend else { return }
        next.effort = effort
        set(next)
    }

    private func set(_ next: AgentModelChoice) {
        guard let next = fitted(next), next != choice else { return }
        saved.picks[sessionId] = next == serverChoice ? nil : next
        save()
        refresh()
    }

    // MARK: server

    func load(base: String, token: String) async {
        let asked = generation, sid = sessionId
        do {
            let options: AgentModelOptions = try await APIClient.shared.request(
                "\(base)/agent/model-options",
                bearer: token,
                query: sid.isEmpty ? [] : [URLQueryItem(name: "sessionId", value: sid)],
                timeout: 20
            )
            guard asked == generation, !Task.isCancelled else { return }
            apply(options)
        } catch {
            guard asked == generation, !Task.isCancelled else { return }
            // Offline is not an answer. Keep what is known until the Mac is back.
            if case APIError.offline = error, known != nil { return }
            // Voice has no title to go back to, and must not send without its pick.
            if start != nil, known != nil { return }
            failed = true
            refresh()
        }
    }

    func apply(_ options: AgentModelOptions) {
        failed = false
        if !sessionId.isEmpty {
            current[sessionId] = options.current ?? (guesses ? options.default : nil)
            offered[sessionId] = options.models
        }
        if let usual = saved.options?.models, !sessionId.isEmpty {
            // This chat's list may differ from a new chat's. Only the limits are news.
            let models = usual.map { old in options.models.first { $0.key == old.key } ?? old }
            saved.options = AgentModelOptions(models: models, default: saved.options?.default, current: nil, me: options.me ?? saved.options?.me)
        } else if sessionId.isEmpty || !options.models.isEmpty {
            saved.options = AgentModelOptions(models: options.models, default: options.default, current: nil, me: options.me)
        }
        save()
        refresh()
    }

    private var offeredHere: [AgentModelOption] { offered(in: sessionId) }

    private func offered(in sid: String) -> [AgentModelOption] { offered[sid] ?? saved.options?.models ?? [] }

    private var serverChoice: AgentModelChoice? {
        sessionId.isEmpty ? fitted(start) ?? saved.options?.default : current[sessionId]
    }

    /// A model or a level the server no longer offers must not be shown or sent.
    private func fitted(_ choice: AgentModelChoice?, in sid: String? = nil) -> AgentModelChoice? {
        guard var choice, let option = offered(in: sid ?? sessionId).first(where: { $0.key == choice.model }) else { return nil }
        if choice.effort == AgentModelOption.hiddenEffort, let highest = option.efforts.last {
            choice.effort = highest
        } else if !option.efforts.isEmpty, !option.efforts.contains(choice.effort) {
            let fallback = saved.options?.default?.effort ?? ""
            choice.effort = option.efforts.contains(fallback) ? fallback : option.efforts[option.efforts.count / 2]
        }
        return choice
    }

    private var known: AgentModelChoice? {
        fitted(saved.picks[sessionId]) ?? fitted(serverChoice)
    }

    private func refresh() {
        let nextModels = offeredHere
        let answer = failed ? nil : known
        let fixed = saved.options != nil && offeredHere.isEmpty
        let waiting = answer == nil && !failed && !fixed && choice != nil
        if loading != waiting { loading = waiting }
        let nextChoice = waiting ? choice : answer
        if models != nextModels { models = nextModels }
        if me != saved.options?.me { me = saved.options?.me }
        if choice != nextChoice { choice = nextChoice }
        let nextShown = nextChoice != nil
        if shown != nextShown { shown = nextShown }
        if !nextShown, trayOpen { trayOpen = false }
    }

    private func save() {
        guard !scope.isEmpty, let data = try? JSONEncoder().encode(saved) else { return }
        defaults.set(data, forKey: scope)
    }
}
