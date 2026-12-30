import SwiftUI

/// The subagents opened over one chat, each on top of the one that started it. The Chat
/// tab and the Write panel have one each. Every level is the same, at any depth.
///
/// A covered level keeps following its thread, so its boxes are right when it comes back.
@MainActor
final class SubagentStack: ObservableObject {
    /// The one on screen is last. The Chat tab's `NavigationStack` writes here too.
    @Published var path: [SubagentRef] = [] {
        didSet {
            let open = Set(path.map(\.sessionId))
            for id in levels.keys where !open.contains(id) {
                levels.removeValue(forKey: id)?.live?.cancel()
            }
        }
    }

    struct Account: Equatable {
        var token: String
        var email: String?
    }

    /// Nil while the screen is away, in the background, or signed out. Nothing is followed then.
    var account: Account? {
        didSet {
            guard account != oldValue else { return }
            for (id, level) in levels where level.live != nil {
                level.live?.cancel()
                levels[id]?.live = follow(level.thread, id: id)
            }
        }
    }

    private struct Level {
        let thread: AgentThreadController
        var live: Task<Void, Never>?
    }

    private var levels: [String: Level] = [:]

    /// `parent` is the page the box is on, nil for the chat itself. A second tap while
    /// the first one still slides in comes from a page that is covered by then.
    @discardableResult
    func open(_ ref: SubagentRef, from parent: SubagentRef?, base: String) -> Bool {
        guard path.last == parent, !path.contains(ref) else { return false }
        levels[ref.sessionId] = Level(thread: AgentThreadController(base: base, isSubagent: true))
        path.append(ref)
        return true
    }

    /// Takes out one level. The others stay.
    func close(_ ref: SubagentRef) {
        path.removeAll { $0 == ref }
    }

    func closeAll() {
        if !path.isEmpty { path = [] }
    }

    /// Nil once it is closed. A page that slides away keeps the one it has.
    func thread(_ ref: SubagentRef) -> AgentThreadController? {
        levels[ref.sessionId]?.thread
    }

    /// The page is there, so it can scroll to the end when the chat comes in.
    func appeared(_ ref: SubagentRef) {
        let id = ref.sessionId
        guard let level = levels[id], level.live == nil else { return }
        levels[id]?.live = follow(level.thread, id: id)
    }

    private func follow(_ thread: AgentThreadController, id: String) -> Task<Void, Never> {
        Task { [weak self, account] in
            guard let account else { return }
            thread.setAccountEmail(account.email)
            while !Task.isCancelled, !thread.isGone {
                await thread.resumePersistedChat(sessionId: id, token: account.token)
                if thread.sessionId != nil { break }
                try? await Task.sleep(for: .seconds(2))
            }
            guard !Task.isCancelled else { return }
            // The server can lose it at any time, also while another level covers it.
            let gone = Task { [weak self] in
                for await isGone in thread.$isGone.values where isGone {
                    self?.path.removeAll { $0.sessionId == id }
                    return
                }
            }
            defer { gone.cancel() }
            if !thread.isGone { await thread.runLiveUpdates(token: account.token) } else { await gone.value }
        }
    }
}

extension View {
    /// The opened subagents follow their threads while this screen shows.
    func followsSubagents(_ stack: SubagentStack) -> some View {
        modifier(SubagentFollowing(stack: stack))
    }
}

private struct SubagentFollowing: ViewModifier {
    let stack: SubagentStack
    @EnvironmentObject private var auth: AuthStore
    @Environment(\.scenePhase) private var scenePhase

    private var account: SubagentStack.Account? {
        guard scenePhase != .background, let session = auth.session else { return nil }
        return .init(token: session.token, email: session.email)
    }

    func body(content: Content) -> some View {
        content
            .onAppear { stack.account = account }
            .onDisappear { stack.account = nil }
            .onChange(of: account) { _, now in stack.account = now }
    }
}
