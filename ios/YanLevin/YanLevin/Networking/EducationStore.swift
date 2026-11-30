import Foundation
import SwiftUI

struct AgentStartResponse: Decodable {
    let ok: Bool?
    let sessionId: String?
    let status: String?
    let error: String?
}

struct AgentAttachmentPayload: Encodable {
    let name: String
    let mimeType: String
    let data: String
}

struct AgentMessageBody: Encodable {
    let sessionId: String
    let message: String
    let attachments: [AgentAttachmentPayload]?
    let uiContext: AgentUiContext?
    var interrupt: Bool? = nil
    /// Server draft whose uploaded files ride along; the server deletes it.
    var draftId: String? = nil

    enum CodingKeys: String, CodingKey {
        case sessionId, message, attachments, uiContext, interrupt, draftId
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(sessionId, forKey: .sessionId)
        try c.encode(message, forKey: .message)
        try c.encodeIfPresent(attachments, forKey: .attachments)
        try c.encodeIfPresent(uiContext, forKey: .uiContext)
        if interrupt == true {
            try c.encode(true, forKey: .interrupt)
        }
        if let draftId, !draftId.isEmpty {
            try c.encode(draftId, forKey: .draftId)
        }
    }
}

struct AgentUiContext: Encodable {
    let client: String
    var view: String?
    var title: String?
    var classId: String?
    var className: String?
    var period: String?
    var freePeriod: Bool?
    var projectId: String?
    var projectName: String?
    var todoId: String?
    var todoName: String?
    var tag: String?
    var done: Bool?
    var dateId: String?
    var dateName: String?
    var date: String?
    var capsuleId: String?
    var capsuleTitle: String?
    var capsuleCategory: String? = nil
    var capsuleBody: String? = nil
    var capsuleCitations: String? = nil
    var phoneLocation: AgentPhoneLocation? = nil
    var site: String? = nil
    var caseId: String? = nil
    var caseName: String? = nil
    var caseSide: String? = nil
}

/// Shared across Education + Chat tabs: which education screen is open.
enum EducationRoute: Hashable {
    case classDetail(EducationClass)
    case projectDetail(EducationProject)
    case todoDetail(EducationTodo)
    case dateDetail(EducationDate)
    case capsuleDetail(EducationTodo, EducationCapsule)
    case caseDetail(EducationCase, side: String)
}

@MainActor
final class EducationFocusStore: ObservableObject {
    /// Home tab `NavigationStack` path — Chat reads the last entry for agent context.
    @Published var path: [EducationRoute] = []
    /// Visible Education page is within a few points of the top.
    @Published var visiblePageIsAtTop = true
    /// Signed-in Account, opened from the blank space beside the Home title.
    /// The Home tab stays selected. The Home icon clears this.
    @Published var homeAccountPresented = false
    @Published var scrollToTopGeneration = 0
    @Published var filePreviewPresented = false
    @Published var filePreviewDismissGeneration = 0
    /// "" = Yan's personal education. "jype" = shared JYPE workspace (API + chat).
    @Published var workspace: String = ""
    /// Palette + which home. Debate uses site without switching workspace.
    @Published var site: String = ""

    var isJype: Bool { workspace == "jype" || site == "jype" }
    var isDebate: Bool { site == "debate" }

    func enterJype() {
        workspace = "jype"
        site = "jype"
        path = []
    }

    func enterDebate() {
        site = "debate"
        workspace = ""
        path = []
    }

    func exitPortal() {
        site = ""
        workspace = ""
        path = []
    }

    func exitJype() {
        exitPortal()
    }

    func exitDebate() {
        exitPortal()
    }

    func handleTabReselect() {
        if homeAccountPresented {
            homeAccountPresented = false
            return
        }
        if filePreviewPresented {
            filePreviewDismissGeneration += 1
            return
        }
        if !visiblePageIsAtTop {
            scrollToTopGeneration += 1
            return
        }
        if path.isEmpty && (isJype || isDebate) {
            exitPortal()
            return
        }
        guard !path.isEmpty else { return }
        var next = path
        next.removeLast()
        let transaction = Transaction(animation: .easeInOut(duration: 0.28))
        withTransaction(transaction) {
            path = next
        }
    }

    var isShowingDashboard: Bool { path.isEmpty }

    func isShowingClass(_ id: String) -> Bool {
        if case .classDetail(let cls) = path.last { return cls.id == id }
        return false
    }

    func isShowingProject(_ id: String) -> Bool {
        if case .projectDetail(let project) = path.last { return project.id == id }
        return false
    }

    func isShowingTodo(_ id: String) -> Bool {
        if case .todoDetail(let todo) = path.last { return todo.id == id }
        return false
    }

    func isShowingDate(_ id: String) -> Bool {
        if case .dateDetail(let date) = path.last { return date.id == id }
        return false
    }

    func isShowingCapsule(todoId: String, capsuleId: String) -> Bool {
        if case .capsuleDetail(let todo, let capsule) = path.last {
            return todo.id == todoId && capsule.id == capsuleId
        }
        return false
    }

    func isShowingCase(_ id: String, side: String) -> Bool {
        if case .caseDetail(let debateCase, let s) = path.last {
            return debateCase.id == id && s.lowercased() == side.lowercased()
        }
        return false
    }

    private var pendingAgentNavigate: AgentEducationNavigate?
    private var lastAppliedNavigateKey = ""

    /// Set Education's stack from the Personal Agent. Does not switch tabs.
    @discardableResult
    func applyAgentNavigate(_ nav: AgentEducationNavigate, tree: EducationTreeResponse?) -> Bool {
        let key = nav.dedupeKey
        if !key.isEmpty, key == lastAppliedNavigateKey { return true }
        let view = (nav.view ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if shouldEnterDebate(nav) || view == "case" {
            if !isDebate { enterDebate() }
        }
        let ok: Bool
        switch view {
        case "home":
            if !path.isEmpty { path = [] }
            ok = true
        case "class":
            ok = applyClassNavigate(nav.classId, tree: tree)
        case "project":
            ok = applyProjectNavigate(nav.projectId, tree: tree)
        case "todo":
            ok = applyTodoNavigate(nav, tree: tree)
        case "date":
            ok = applyDateNavigate(nav, tree: tree)
        case "capsule":
            ok = applyCapsuleNavigate(nav, tree: tree)
        case "case":
            ok = applyCaseNavigate(nav, tree: tree)
        default:
            return false
        }
        if ok {
            lastAppliedNavigateKey = key
            pendingAgentNavigate = nil
            return true
        }
        pendingAgentNavigate = nav
        return false
    }

    func applyPendingNavigate(tree: EducationTreeResponse?) {
        guard let pending = pendingAgentNavigate else { return }
        _ = applyAgentNavigate(pending, tree: tree)
    }

    private func applyClassNavigate(_ classId: String?, tree: EducationTreeResponse?) -> Bool {
        let id = (classId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !id.isEmpty else { return false }
        guard let cls = tree?.classes?.first(where: { $0.id == id }) else { return false }
        if isShowingClass(id) { return true }
        path = [.classDetail(cls)]
        return true
    }

    private func applyProjectNavigate(_ projectId: String?, tree: EducationTreeResponse?) -> Bool {
        let id = (projectId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !id.isEmpty else { return false }
        guard let project = tree?.projects?.first(where: { $0.id == id }) else { return false }
        if project.isJypePortal {
            enterJype()
            return true
        }
        if project.isDebatePortal {
            enterDebate()
            return true
        }
        if isShowingProject(id) { return true }
        path = [.projectDetail(project)]
        return true
    }

    private func applyTodoNavigate(_ nav: AgentEducationNavigate, tree: EducationTreeResponse?) -> Bool {
        let todoId = (nav.todoId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !todoId.isEmpty else { return false }
        guard let todo = EducationTodoHelpers.todo(
            todoId: todoId,
            classId: nav.classId,
            projectId: nav.projectId,
            from: tree
        ) else { return false }
        if isShowingTodo(todo.id) { return true }
        path = parentStack(for: todo, tree: tree) + [.todoDetail(todo)]
        return true
    }

    private func applyDateNavigate(_ nav: AgentEducationNavigate, tree: EducationTreeResponse?) -> Bool {
        let dateId = (nav.dateId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !dateId.isEmpty else { return false }
        guard let date = EducationDateHelpers.date(
            dateId: dateId,
            classId: nav.classId,
            projectId: nav.projectId,
            from: tree
        ) else { return false }
        if isShowingDate(date.id) { return true }
        path = parentStack(forDate: date, tree: tree) + [.dateDetail(date)]
        return true
    }

    private func applyCapsuleNavigate(_ nav: AgentEducationNavigate, tree: EducationTreeResponse?) -> Bool {
        let todoId = (nav.todoId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let capsuleId = (nav.capsuleId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !todoId.isEmpty, !capsuleId.isEmpty else { return false }
        guard let todo = EducationTodoHelpers.todo(
            todoId: todoId,
            classId: nav.classId,
            projectId: nav.projectId,
            from: tree
        ) else { return false }
        guard let capsule = (todo.capsules ?? []).first(where: { $0.id == capsuleId }) else {
            return false
        }
        if isShowingCapsule(todoId: todo.id, capsuleId: capsule.id) { return true }
        path = parentStack(for: todo, tree: tree) + [
            .todoDetail(todo),
            .capsuleDetail(todo, capsule),
        ]
        return true
    }

    private func shouldEnterDebate(_ nav: AgentEducationNavigate) -> Bool {
        let site = (nav.site ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if site == "debate" { return true }
        let raw = (nav.path ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return raw.hasPrefix("/debate")
    }

    private func applyCaseNavigate(_ nav: AgentEducationNavigate, tree: EducationTreeResponse?) -> Bool {
        let caseId = (nav.caseId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !caseId.isEmpty else { return false }
        if !isDebate { enterDebate() }
        guard let debateCase = debateCase(id: caseId, from: tree) else { return false }
        let side = Self.normalizedCaseSide(nav.caseSide)
        if isShowingCase(debateCase.id, side: side) { return true }
        path = [.caseDetail(debateCase, side: side)]
        return true
    }

    private func debateCase(id: String, from tree: EducationTreeResponse?) -> EducationCase? {
        if let match = tree?.projects?.first(where: { $0.id.lowercased() == "debate" })?
            .cases?.first(where: { $0.id == id })
        {
            return match
        }
        for project in tree?.projects ?? [] {
            if let match = project.cases?.first(where: { $0.id == id }) {
                return match
            }
        }
        return nil
    }

    private static func normalizedCaseSide(_ raw: String?) -> String {
        let side = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if side == "neg" || side == "negative" { return "neg" }
        return "aff"
    }

    private func parentStack(for todo: EducationTodo, tree: EducationTreeResponse?) -> [EducationRoute] {
        if let projectId = todo.projectId, !projectId.isEmpty,
           let project = tree?.projects?.first(where: { $0.id == projectId }) {
            if project.isJypePortal || project.isDebatePortal { return [] }
            return [.projectDetail(project)]
        }
        if let classId = todo.classId, !classId.isEmpty,
           let cls = tree?.classes?.first(where: { $0.id == classId }) {
            return [.classDetail(cls)]
        }
        return []
    }

    private func parentStack(forDate date: EducationDate, tree: EducationTreeResponse?) -> [EducationRoute] {
        if let projectId = date.projectId, !projectId.isEmpty,
           let project = tree?.projects?.first(where: { $0.id == projectId }) {
            if project.isJypePortal || project.isDebatePortal { return [] }
            return [.projectDetail(project)]
        }
        if let classId = date.classId, !classId.isEmpty,
           let cls = tree?.classes?.first(where: { $0.id == classId }) {
            return [.classDetail(cls)]
        }
        return []
    }

    /// Same shape as web `__homeUiContext` for `/api/home/agent/message`.
    func agentUiContext(tree: EducationTreeResponse?) -> AgentUiContext {
        var ctx: AgentUiContext
        switch path.last {
        case nil:
            ctx = AgentUiContext(
                client: "ios",
                view: "home",
                title: isDebate ? "Debate home" : (isJype ? "JYPE home" : "Home")
            )

        case .classDetail(let cls):
            let live = tree?.classes?.first(where: { $0.id == cls.id }) ?? cls
            ctx = AgentUiContext(
                client: "ios",
                view: "class",
                title: live.contextDisplayName,
                classId: live.id,
                className: live.name ?? live.contextDisplayName,
                period: live.period?.uppercased(),
                freePeriod: live.isFreePeriod == true ? true : nil
            )

        case .projectDetail(let project):
            let live = tree?.projects?.first(where: { $0.id == project.id }) ?? project
            ctx = AgentUiContext(
                client: "ios",
                view: "project",
                title: live.displayName,
                projectId: live.id,
                projectName: live.name ?? live.displayName
            )

        case .todoDetail(let todo):
            let live = EducationTodoHelpers.flattenTodos(from: tree).first(where: { $0.id == todo.id }) ?? todo
            ctx = AgentUiContext(
                client: "ios",
                view: "todo",
                title: live.displayName,
                todoId: live.todoId,
                todoName: live.name ?? live.displayName,
                tag: live.displayTag,
                done: live.done
            )
            if let projectId = live.projectId, !projectId.isEmpty {
                ctx.projectId = projectId
                let project = tree?.projects?.first(where: { $0.id == projectId })
                ctx.projectName = project?.name ?? project?.displayName
            } else if let classId = live.classId, !classId.isEmpty {
                ctx.classId = classId
                let cls = tree?.classes?.first(where: { $0.id == classId })
                ctx.className = cls?.name ?? cls?.contextDisplayName
                ctx.period = cls?.period?.uppercased()
            }

        case .capsuleDetail(let todo, let capsule):
            let live = EducationTodoHelpers.flattenTodos(from: tree).first(where: { $0.id == todo.id }) ?? todo
            let liveCapsule = (live.capsules ?? []).first(where: { $0.id == capsule.id }) ?? capsule
            ctx = AgentUiContext(
                client: "ios",
                view: "capsule",
                title: liveCapsule.displayTitle,
                todoId: live.todoId,
                todoName: live.name ?? live.displayName,
                capsuleId: liveCapsule.id,
                capsuleTitle: liveCapsule.displayTitle
            )
            if let category = liveCapsule.category?.trimmingCharacters(in: .whitespacesAndNewlines),
               !category.isEmpty {
                ctx.capsuleCategory = category
            }
            let body = liveCapsule.displayBody
            if !body.isEmpty { ctx.capsuleBody = body }
            let citeText = liveCapsule.citationsContextText
            if !citeText.isEmpty { ctx.capsuleCitations = citeText }
            if let projectId = live.projectId, !projectId.isEmpty {
                ctx.projectId = projectId
                let project = tree?.projects?.first(where: { $0.id == projectId })
                ctx.projectName = project?.name ?? project?.displayName
            } else if let classId = live.classId, !classId.isEmpty {
                ctx.classId = classId
                let cls = tree?.classes?.first(where: { $0.id == classId })
                ctx.className = cls?.name ?? cls?.contextDisplayName
                ctx.period = cls?.period?.uppercased()
            }

        case .dateDetail(let date):
            let live = EducationDateHelpers.flattenDates(from: tree).first(where: { $0.id == date.id }) ?? date
            ctx = AgentUiContext(
                client: "ios",
                view: "date",
                title: live.displayName,
                dateId: live.dateId,
                dateName: live.name ?? live.displayName,
                date: live.date
            )
            if let projectId = live.projectId, !projectId.isEmpty {
                ctx.projectId = projectId
                let project = tree?.projects?.first(where: { $0.id == projectId })
                ctx.projectName = project?.name ?? project?.displayName
            } else if let classId = live.classId, !classId.isEmpty {
                ctx.classId = classId
                let cls = tree?.classes?.first(where: { $0.id == classId })
                ctx.className = cls?.name ?? cls?.contextDisplayName
                ctx.period = cls?.period?.uppercased()
            }

        case .caseDetail(let debateCase, let side):
            let sideKey = side.lowercased() == "neg" ? "neg" : "aff"
            let sideLabel = sideKey == "neg" ? "Neg" : "Aff"
            ctx = AgentUiContext(
                client: "ios",
                view: "case",
                title: "\(debateCase.displayName) · \(sideLabel)",
                site: "debate",
                caseId: debateCase.id,
                caseName: debateCase.name ?? debateCase.displayName,
                caseSide: sideKey
            )
        }
        if isDebate {
            ctx.site = "debate"
        }
        return ctx
    }
}

struct AgentChatWireMessage: Decodable {
    let role: String?
    let content: String?
    let queued: Bool?
    let queueId: String?
    let widgets: [ChatWidget]?
    let files: [ChatMessageFile]?
    let mailFrom: String?
}

struct AgentInterruptQueuedBody: Encodable {
    let sessionId: String
    let queueId: String
}

struct AgentEducationNavigate: Decodable, Equatable {
    let id: String?
    let view: String?
    let classId: String?
    let projectId: String?
    let todoId: String?
    let dateId: String?
    let capsuleId: String?
    let site: String?
    let path: String?
    let caseId: String?
    let caseSide: String?

    var dedupeKey: String {
        if let id, !id.isEmpty { return id }
        return [view, classId, projectId, todoId, dateId, capsuleId, site, path, caseId, caseSide]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
            .joined(separator: "|")
    }
}

private struct EducationSSEPayload: Decodable {
    let navigate: AgentEducationNavigate?
}

struct AgentMessageResponse: Decodable {
    let ok: Bool?
    let reply: String?
    let message: String?
    let content: String?
    let status: String?
    let sessionId: String?
    let messages: [AgentChatWireMessage]?
    let queued: Bool?
    let queueLength: Int?
    let error: String?
    let workingLabel: String?

    var text: String? { reply ?? message ?? content }
}

struct AgentStateResponse: Decodable {
    let ok: Bool?
    let sessionId: String?
    let status: String?
    let messages: [AgentChatWireMessage]?
    let content: String?
    let queueLength: Int?
    let error: String?
    let workingLabel: String?
    let navigate: AgentEducationNavigate?
}

struct AgentStopBody: Encodable {
    let sessionId: String
}

struct AgentResumeBody: Encodable {
    let sessionId: String
}

struct AgentReadBody: Encodable {
    let sessionId: String
}

struct AgentReadResponse: Decodable {
    let ok: Bool?
}

struct AgentChatListItem: Decodable, Identifiable, Equatable {
    let sessionId: String
    let title: String?
    let updated: String
    let preview: String?
    let started: String?
    var working: Bool
    var unread: Bool

    var id: String { sessionId }

    var isWorking: Bool { working }
    var isUnread: Bool { unread && !working }

    var displayTitle: String {
        let t = (title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !t.isEmpty { return t }
        let p = (preview ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return p.isEmpty ? "Chat" : p
    }

    enum CodingKeys: String, CodingKey {
        case sessionId, title, updated, preview, started, working, unread
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = try c.decode(String.self, forKey: .sessionId)
        title = try c.decodeIfPresent(String.self, forKey: .title)
        updated = try c.decode(String.self, forKey: .updated)
        preview = try c.decodeIfPresent(String.self, forKey: .preview)
        started = try c.decodeIfPresent(String.self, forKey: .started)
        working = try c.decodeIfPresent(Bool.self, forKey: .working) ?? false
        unread = try c.decodeIfPresent(Bool.self, forKey: .unread) ?? false
    }
}

struct AgentChatListResponse: Decodable {
    let ok: Bool?
    let sessionId: String?
    let chats: [AgentChatListItem]?
    /// Older servers omit this.
    let drafts: [ChatDraft]?

    enum CodingKeys: String, CodingKey {
        case ok, sessionId, chats, drafts
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok)
        sessionId = try c.decodeIfPresent(String.self, forKey: .sessionId)
        chats = try c.decodeIfPresent([AgentChatListItem].self, forKey: .chats)
        drafts = try? c.decodeIfPresent([ChatDraft].self, forKey: .drafts)
    }
}

struct PendingChatAttachment: Identifiable, Equatable {
    let id: UUID
    let name: String
    /// Shown in the composer chip / bubble. Full headline for news; otherwise `name`.
    let displayName: String
    let mimeType: String
    /// Empty for files restored from a server draft (`serverFileId` set).
    let data: Data
    let byteCount: Int
    /// Id on the server draft once the upload finished.
    var serverFileId: String?
    var uploading: Bool

    init(
        id: UUID = UUID(),
        name: String,
        mimeType: String,
        data: Data,
        displayName: String? = nil,
        serverFileId: String? = nil,
        byteCount: Int? = nil,
        uploading: Bool = false
    ) {
        self.id = id
        self.name = name
        self.mimeType = mimeType
        self.data = data
        self.byteCount = byteCount ?? data.count
        self.serverFileId = serverFileId
        self.uploading = uploading
        let shown = (displayName ?? name).trimmingCharacters(in: .whitespacesAndNewlines)
        self.displayName = shown.isEmpty ? name : shown
    }

    init(draftFile file: ChatDraftFile) {
        self.init(
            name: file.name,
            mimeType: file.mimeType,
            data: Data(),
            serverFileId: file.id,
            byteCount: file.size ?? 0
        )
    }

    static func newsCapsule(todo: EducationTodo, capsule: EducationCapsule) -> PendingChatAttachment {
        let title = capsule.displayTitle
        var lines: [String] = [
            todo.displayName,
            "",
            title,
        ]
        if let category = capsule.category?.trimmingCharacters(in: .whitespacesAndNewlines), !category.isEmpty {
            lines.append("")
            lines.append("Category: \(category)")
        }
        let body = capsule.displayBody
        if !body.isEmpty {
            lines.append("")
            lines.append(body)
        }
        if !capsule.citations.isEmpty {
            lines.append("")
            lines.append("Citations:")
            for cite in capsule.citations {
                if let url = cite.url, !url.isEmpty {
                    lines.append("- \(cite.displayName): \(url)")
                } else {
                    lines.append("- \(cite.displayName)")
                }
            }
        }
        let text = lines.joined(separator: "\n") + "\n"
        let data = Data(text.utf8)
        return PendingChatAttachment(
            name: newsFilename(title),
            mimeType: "text/markdown",
            data: data,
            displayName: title
        )
    }

    private static func newsFilename(_ title: String) -> String {
        let invalid = CharacterSet(charactersIn: "/\\?%*:|\"<>")
        var base = title.components(separatedBy: invalid).joined(separator: "-")
        base = base.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if base.isEmpty { base = "news" }
        return "\(base).md"
    }
}

/// A user send waiting on `POST agent/message`. Drives the pending history row.
struct AgentPendingSend: Identifiable, Equatable {
    let id: UUID
    let draftId: String?
    var sessionId: String?
    let title: String
    let started: String
}

/// Everything `deliverAgentSend` needs after the optimistic bubble is up.
struct AgentSendTicket {
    let messageID: UUID
    let text: String
    let attachments: [PendingChatAttachment]
    let interrupt: Bool
    let draftId: String?
    let sessionId: String?
    let viewGen: Int
}

@MainActor
final class EducationStore: ObservableObject {
    @Published var tree: EducationTreeResponse?
    @Published var isLoading = false
    @Published var errorText: String?
    @Published var agentMessages: [ChatMessage] = []
    @Published var agentSessionId: String?
    @Published var agentBusy = false
    @Published var agentWorkingLabel = "Working"
    @Published var chatHistory: [AgentChatListItem] = []
    @Published var chatHistoryLoading = false
    @Published var agentNavigate: AgentEducationNavigate?
    @Published private(set) var treeEpoch = 0
    @Published private(set) var pendingSends: [AgentPendingSend] = []
    weak var focus: EducationFocusStore?
    weak var draftStore: ChatDraftStore?
    var workspace: String = ""

    private var apiPrefix: String {
        workspace == "jype" ? "api/jype" : "api/home"
    }

    private func api(_ suffix: String) -> String {
        "\(apiPrefix)/\(suffix)"
    }

    private let sse = MacSSEClient()
    private var liveToken: String?
    private var sseReloadTask: Task<Void, Never>?
    private var agentPollTask: Task<Void, Never>?
    private var persistAgentChatTask: Task<Void, Never>?
    private var persistEmail: String?
    /// Last `/api/home/data` payload. Identical bytes skip `@Published tree`
    /// so Chat map cards are not rebuilt on every agent-file SSE tick.
    private var lastEducationData: Data?
    /// Local checkoffs keep winning for 30s while Canvas/live overlay catches up.
    private var pendingTodoDone: [String: (done: Bool, at: Date)] = [:]
    /// Local thumbs keep winning for 30s when a refresh still has the old vote.
    private var pendingCapsuleVotes: [String: (vote: String?, at: Date)] = [:]
    private var lastOpenedProjectId: String?
    private var lastOpenedAt = Date.distantPast
    private var lastIngestedNavigateKey = ""
    /// Bumped when the visible thread changes so in-flight polls/resumes cannot
    /// paint an older chat.
    private var agentViewGen = 0
    /// True while `startNewChat` is replacing the visible thread. A resume
    /// must not paint the previous session over the blank one.
    private var startingNewChat = false
    /// Queued bubble held before the server assigned a queueId.
    private var pendingQueueInterruptID: UUID?

    var isStartingNewChat: Bool { startingNewChat }

    func resetTreeCache() {
        lastEducationData = nil
        tree = nil
        errorText = nil
    }

    private func chatDefaultsKey(email: String) -> String {
        let ws = workspace == "jype" ? "jype:" : ""
        return "edu-chat-v1:\(ws)\(email.lowercased())"
    }

    /// Debounced persist for poll/SSE merges. Snapshot is taken when the wait fires.
    private func persistAgentChat() {
        persistAgentChatTask?.cancel()
        persistAgentChatTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 500_000_000)
            guard let self, !Task.isCancelled else { return }
            self.persistAgentChatNow()
        }
    }

    private func persistAgentChatNow() {
        persistAgentChatTask?.cancel()
        persistAgentChatTask = nil
        guard let email = persistEmail, !email.isEmpty else { return }
        let sessionId = agentSessionId
        let messages = agentMessages.filter { !$0.pending }
        // A nil sessionId (fresh thread being prepared, or /agent/start failed)
        // must OMIT the key — `nil as Any` becomes NSNull in the dictionary and
        // UserDefaults throws NSInvalidArgumentException ("non-property list
        // object"), which crashed every lock-screen / toggle new-chat entry.
        var payload: [String: Any] = [
            "messages": messages.map { msg -> [String: Any] in
                var row: [String: Any] = ["role": msg.role, "content": msg.content]
                if msg.queued { row["queued"] = true }
                if let queueId = msg.queueId, !queueId.isEmpty {
                    row["queueId"] = queueId
                }
                if !msg.widgets.isEmpty,
                   let data = try? APIClient.encoder.encode(msg.widgets),
                   let obj = try? JSONSerialization.jsonObject(with: data)
                {
                    row["widgets"] = obj
                }
                if !msg.files.isEmpty,
                   let data = try? APIClient.encoder.encode(msg.files),
                   let obj = try? JSONSerialization.jsonObject(with: data)
                {
                    row["files"] = obj
                }
                if let mailFrom = msg.mailFrom, !mailFrom.isEmpty {
                    row["mailFrom"] = mailFrom
                }
                return row
            },
        ]
        if let sessionId, !sessionId.isEmpty {
            payload["sessionId"] = sessionId
        }
        UserDefaults.standard.set(payload, forKey: chatDefaultsKey(email: email))
    }

    private func clearPersistedAgentChat() {
        persistAgentChatTask?.cancel()
        persistAgentChatTask = nil
        guard let email = persistEmail, !email.isEmpty else { return }
        UserDefaults.standard.removeObject(forKey: chatDefaultsKey(email: email))
    }

    private static func stableEducationPayload(_ data: Data) -> Data {
        guard var obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            return data
        }
        obj.removeValue(forKey: "nowContext")
        return (try? JSONSerialization.data(withJSONObject: obj)) ?? data
    }

    private func applyWireMessages(_ list: [AgentChatWireMessage]?) {
        guard let list else { return }
        let incoming: [ChatMessage] = list.compactMap { row in
            guard let role = row.role, role == "user" || role == "assistant" else {
                return nil
            }
            let queueId = row.queueId?.trimmingCharacters(in: .whitespacesAndNewlines)
            let mailFrom = row.mailFrom?.trimmingCharacters(in: .whitespacesAndNewlines)
            return ChatMessage(
                role: role,
                content: row.content ?? "",
                queued: row.queued == true,
                queueId: (queueId?.isEmpty == false) ? queueId : nil,
                widgets: row.widgets ?? [],
                files: row.files ?? [],
                mailFrom: (mailFrom?.isEmpty == false) ? mailFrom : nil
            )
        }
        // Keep SwiftUI identities stable across poll/SSE snapshots so MapKit
        // tiles and carousel state are not torn down on every "Working" tick.
        // Pending sends are not on the server yet: keep them out of the index
        // match and pinned to the tail until their POST returns.
        let settled = agentMessages.filter { !$0.pending }
        var merged: [ChatMessage] = incoming.enumerated().map { index, msg in
            guard index < settled.count else { return msg }
            var next = msg
            next.id = settled[index].id
            return next
        }
        merged.append(contentsOf: agentMessages.filter(\.pending))
        guard merged != agentMessages else {
            flushPendingQueueInterrupt()
            return
        }
        agentMessages = merged
        persistAgentChat()
        flushPendingQueueInterrupt()
    }

    /// Hold-to-release on a queued bubble. If the server has not assigned an id
    /// yet, remember the bubble and promote when the next snapshot arrives.
    func interruptQueued(messageID: UUID, token: String) async {
        guard let msg = agentMessages.first(where: { $0.id == messageID }) else { return }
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
        guard let msg = agentMessages.first(where: { $0.id == pending }) else {
            pendingQueueInterruptID = nil
            return
        }
        guard msg.queued, let queueId = msg.queueId, !queueId.isEmpty else { return }
        pendingQueueInterruptID = nil
        guard let token = liveToken else { return }
        Task { await promoteQueuedTurn(queueId: queueId, token: token) }
    }

    private func promoteQueuedLocally(queueId: String) {
        guard let index = agentMessages.firstIndex(where: {
            $0.queued && $0.queueId == queueId
        }) else { return }
        var msg = agentMessages.remove(at: index)
        msg.queued = false
        msg.queueId = nil
        if let firstQueued = agentMessages.firstIndex(where: \.queued) {
            agentMessages.insert(msg, at: firstQueued)
        } else {
            agentMessages.append(msg)
        }
    }

    private func promoteQueuedTurn(queueId: String, token: String) async {
        guard let sid = agentSessionId, !sid.isEmpty else { return }
        let previous = agentMessages
        promoteQueuedLocally(queueId: queueId)
        do {
            let res: AgentMessageResponse = try await APIClient.shared.request(
                api("agent/interrupt-queued"),
                method: "POST",
                body: AgentInterruptQueuedBody(sessionId: sid, queueId: queueId),
                bearer: token
            )
            applyWireMessages(res.messages)
            applyAgentRunState(status: res.status ?? "running", workingLabel: res.workingLabel)
            startAgentPolling(token: token)
        } catch {
            if case let APIError.http(code, _) = error, code == 404 {
                await refreshAgentState(token: token, sessionId: sid)
                return
            }
            agentMessages = previous
            agentMessages.append(
                ChatMessage(
                    role: "assistant",
                    content: "Could not interrupt with that message."
                )
            )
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

    private func applyAgentRunState(status: String?, workingLabel: String?) {
        let running = status == "running"
        if agentBusy != running {
            agentBusy = running
        }
        let next = running ? Self.displayWorkingLabel(workingLabel) : "Working"
        if agentWorkingLabel != next {
            agentWorkingLabel = next
        }
        if let sid = agentSessionId,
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
                // Unread comes from the server list. iMessage/Teams @agent
                // first turns stay read; in-app turns still show unread.
                if let token = liveToken, !chatHistory.isEmpty {
                    Task { await loadChatList(token: token) }
                }
            }
        }
        LiveActivityCoordinator.shared.scheduleSync()
    }

    var queuedMessageCount: Int {
        agentMessages.filter(\.queued).count
    }

    var isQueueFull: Bool {
        queuedMessageCount >= 8
    }

    /// Keep education data fresh while this view task is alive.
    /// SSE for instant updates + polling fallback (same idea as `/home` web).
    /// Stop is tied to task cancellation — do not also stop from `onDisappear`
    /// (iPad sidebar tabs can fire disappear without tearing the view down).
    func runLiveSession(token: String) async {
        liveToken = token
        startLiveUpdates(token: token)
        defer { stopLiveUpdates() }
        // Website polls every 45s; use 20s on iOS as a safety net when SSE stalls.
        while !Task.isCancelled {
            do {
                try await Task.sleep(nanoseconds: 20_000_000_000)
            } catch {
                break
            }
            guard !Task.isCancelled, let token = liveToken else { break }
            await load(token: token)
        }
    }

    func startLiveUpdates(token: String) {
        liveToken = token
        sse.start(path: api("events"), bearer: token) { [weak self] data in
            self?.ingestSSEPayload(data)
            self?.scheduleReloadFromSSE()
        }
    }

    func stopLiveUpdates() {
        sseReloadTask?.cancel()
        sseReloadTask = nil
        sse.stop()
        liveToken = nil
    }

    private func ingestSSEPayload(_ data: String) {
        guard !data.isEmpty, let raw = data.data(using: .utf8) else { return }
        guard let payload = try? JSONDecoder().decode(EducationSSEPayload.self, from: raw) else {
            return
        }
        ingestAgentNavigate(payload.navigate)
    }

    private func ingestAgentNavigate(_ nav: AgentEducationNavigate?) {
        guard let nav else { return }
        let key = nav.dedupeKey
        if !key.isEmpty, key == lastIngestedNavigateKey { return }
        lastIngestedNavigateKey = key
        agentNavigate = nav
    }

    private func scheduleReloadFromSSE() {
        sseReloadTask?.cancel()
        sseReloadTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 250_000_000)
            guard let self, !Task.isCancelled, let token = self.liveToken else { return }
            await self.load(token: token)
            // Same SSE bump refreshes education agent chat (reply may land without a file write).
            if let sid = self.agentSessionId {
                await self.refreshAgentState(token: token, sessionId: sid)
            }
            if !self.chatHistory.isEmpty {
                await self.loadChatList(token: token)
            }
        }
    }

    func load(token: String, animated: Bool = false, live: Bool = false) async {
        let showLoading = tree == nil
        if showLoading { isLoading = true }
        if errorText != nil { errorText = nil }
        defer { if showLoading { isLoading = false } }
        do {
            var query = [
                URLQueryItem(
                    name: "_",
                    value: String(Int(Date().timeIntervalSince1970 * 1000))
                )
            ]
            if live {
                query.append(URLQueryItem(name: "live", value: "1"))
            }
            if let ui = focus?.agentUiContext(tree: tree) {
                if let view = ui.view, !view.isEmpty {
                    query.append(URLQueryItem(name: "view", value: view))
                }
                if let todoId = ui.todoId, !todoId.isEmpty {
                    query.append(URLQueryItem(name: "todoId", value: todoId))
                }
                if let dateId = ui.dateId, !dateId.isEmpty {
                    query.append(URLQueryItem(name: "dateId", value: dateId))
                }
                if let classId = ui.classId, !classId.isEmpty {
                    query.append(URLQueryItem(name: "classId", value: classId))
                }
                if let projectId = ui.projectId, !projectId.isEmpty {
                    query.append(URLQueryItem(name: "projectId", value: projectId))
                }
            }
            let (data, http) = try await APIClient.shared.requestRaw(
                api("data"),
                bearer: token,
                query: query
            )
            guard (200..<300).contains(http.statusCode) else {
                let msg = String(data: data, encoding: .utf8) ?? ""
                errorText = "HTTP \(http.statusCode): \(msg.prefix(120))"
                return
            }
            let res = try APIClient.decoder.decode(EducationTreeResponse.self, from: data)
            if let err = res.error, res.classes == nil {
                errorText = err
            }
            let painted = applyPendingCapsuleVotes(applyPendingTodoDone(res))
            let stable = Self.stableEducationPayload(data)
            if lastEducationData != stable {
                lastEducationData = stable
                if animated {
                    withAnimation(.spring(response: 0.42, dampingFraction: 0.86)) {
                        tree = painted
                    }
                } else {
                    tree = painted
                }
                AppGroupStore.cacheEducationData(data)
                treeEpoch += 1
            }
            if let email = res.email, !email.isEmpty {
                persistEmail = email.lowercased()
            }
            LiveActivityCoordinator.shared.scheduleSync()
        } catch {
            errorText = error.localizedDescription
        }
    }

    func setTodoDone(
        id: String,
        done: Bool,
        classId: String? = nil,
        projectId: String? = nil,
        token: String
    ) async {
        rememberPendingTodoDone(id: id, classId: classId, projectId: projectId, done: done)
        withAnimation(.spring(response: 0.42, dampingFraction: 0.86)) {
            applyLocalTodoDone(id: id, classId: classId, projectId: projectId, done: done)
        }
        do {
            var query: [URLQueryItem] = []
            if let classId, !classId.isEmpty {
                query.append(URLQueryItem(name: "classId", value: classId))
            }
            if let projectId, !projectId.isEmpty {
                query.append(URLQueryItem(name: "projectId", value: projectId))
            }
            let _: TodoDoneResponse = try await APIClient.shared.request(
                api("todo/\(id)/done"),
                method: "PATCH",
                body: TodoDoneBody(done: done, classId: classId, projectId: projectId),
                bearer: token,
                query: query
            )
        } catch {
            errorText = error.localizedDescription
            forgetPendingTodoDone(id: id, classId: classId, projectId: projectId)
            withAnimation(.spring(response: 0.42, dampingFraction: 0.86)) {
                applyLocalTodoDone(id: id, classId: classId, projectId: projectId, done: !done)
            }
        }
    }

    private func pendingTodoKey(id: String, classId: String?, projectId: String?) -> String {
        if let projectId, !projectId.isEmpty { return "p/\(projectId)/\(id)" }
        if let classId, !classId.isEmpty { return "\(classId)/\(id)" }
        return id
    }

    private func rememberPendingTodoDone(id: String, classId: String?, projectId: String?, done: Bool) {
        pendingTodoDone[pendingTodoKey(id: id, classId: classId, projectId: projectId)] = (done, Date())
    }

    private func forgetPendingTodoDone(id: String, classId: String?, projectId: String?) {
        pendingTodoDone.removeValue(forKey: pendingTodoKey(id: id, classId: classId, projectId: projectId))
    }

    private func applyPendingTodoDone(_ res: EducationTreeResponse) -> EducationTreeResponse {
        let now = Date()
        pendingTodoDone = pendingTodoDone.filter { now.timeIntervalSince($0.value.at) < 30 }
        guard !pendingTodoDone.isEmpty else { return res }
        func stamp(_ done: Bool, current: String?) -> String? {
            done ? (current ?? ISO8601DateFormatter().string(from: Date())) : nil
        }
        let classes = res.classes?.map { cls -> EducationClass in
            cls.mappingTodos { todo in
                let key = pendingTodoKey(id: todo.todoId, classId: cls.id, projectId: nil)
                guard let pending = pendingTodoDone[key] else { return todo }
                return todo.withDone(pending.done, completedAt: stamp(pending.done, current: todo.completedAt))
            }
        }
        let projects = res.projects?.map { project -> EducationProject in
            project.mappingTodos { todo in
                let key = pendingTodoKey(id: todo.todoId, classId: nil, projectId: project.id)
                guard let pending = pendingTodoDone[key] else { return todo }
                return todo.withDone(pending.done, completedAt: stamp(pending.done, current: todo.completedAt))
            }
        }
        let userTodos = res.todos?.map { todo -> EducationTodo in
            let key = pendingTodoKey(id: todo.todoId, classId: nil, projectId: nil)
            guard let pending = pendingTodoDone[key] else { return todo }
            return todo.withDone(pending.done, completedAt: stamp(pending.done, current: todo.completedAt))
        }
        return EducationTreeResponse(
            ok: res.ok,
            email: res.email,
            meta: res.meta,
            schedule: res.schedule,
            classes: classes,
            projects: projects,
            todos: userTodos,
            dates: res.dates,
            todayKey: res.todayKey,
            activeClassIdsByDate: res.activeClassIdsByDate,
            nowContext: res.nowContext,
            error: res.error
        )
    }

    private func applyLocalTodoDone(
        id: String,
        classId: String?,
        projectId: String?,
        done: Bool
    ) {
        guard let tree else { return }
        let stamp = done ? ISO8601DateFormatter().string(from: Date()) : nil
        func mapTodo(_ t: EducationTodo) -> EducationTodo {
            t.todoId == id ? t.withDone(done, completedAt: stamp) : t
        }
        let classKey = classId ?? ""
        let projectKey = projectId ?? ""
        let classes = tree.classes?.map { cls -> EducationClass in
            guard !classKey.isEmpty, cls.id == classKey else { return cls }
            return cls.mappingTodos(mapTodo)
        }
        let projects = tree.projects?.map { project -> EducationProject in
            guard !projectKey.isEmpty, project.id == projectKey else { return project }
            return project.mappingTodos(mapTodo)
        }
        let userTodos: [EducationTodo]? = {
            if !classKey.isEmpty || !projectKey.isEmpty { return tree.todos }
            return tree.todos?.map(mapTodo)
        }()
        self.tree = EducationTreeResponse(
            ok: tree.ok,
            email: tree.email,
            meta: tree.meta,
            schedule: tree.schedule,
            classes: classes,
            projects: projects,
            todos: userTodos,
            dates: tree.dates,
            todayKey: tree.todayKey,
            activeClassIdsByDate: tree.activeClassIdsByDate,
            nowContext: tree.nowContext,
            error: tree.error
        )
        treeEpoch += 1
    }

    func markProjectOpened(id: String, token: String?) async {
        guard let token, !id.isEmpty else { return }
        let now = Date()
        if id == lastOpenedProjectId, now.timeIntervalSince(lastOpenedAt) < 2 {
            return
        }
        lastOpenedProjectId = id
        lastOpenedAt = now
        _ = try? await APIClient.shared.requestRaw(
            api("project/\(id)/opened"),
            method: "POST",
            bearer: token
        )
    }

    func setCapsuleVote(
        todoId: String,
        capsuleId: String,
        vote: String?,
        classId: String? = nil,
        projectId: String? = nil,
        token: String
    ) async {
        let previous = currentCapsuleVote(
            todoId: todoId,
            capsuleId: capsuleId,
            classId: classId,
            projectId: projectId
        )
        rememberPendingCapsuleVote(
            todoId: todoId,
            capsuleId: capsuleId,
            classId: classId,
            projectId: projectId,
            vote: vote
        )
        withAnimation(.spring(response: 0.42, dampingFraction: 0.86)) {
            applyLocalCapsuleVote(
                todoId: todoId,
                capsuleId: capsuleId,
                classId: classId,
                projectId: projectId,
                vote: vote
            )
        }
        do {
            var query: [URLQueryItem] = []
            if let classId, !classId.isEmpty {
                query.append(URLQueryItem(name: "classId", value: classId))
            }
            if let projectId, !projectId.isEmpty {
                query.append(URLQueryItem(name: "projectId", value: projectId))
            }
            let _: CapsuleVoteResponse = try await APIClient.shared.request(
                api("todo/\(todoId)/capsule/\(capsuleId)/vote"),
                method: "PATCH",
                body: CapsuleVoteBody(vote: vote, classId: classId, projectId: projectId),
                bearer: token,
                query: query
            )
        } catch {
            errorText = error.localizedDescription
            forgetPendingCapsuleVote(
                todoId: todoId,
                capsuleId: capsuleId,
                classId: classId,
                projectId: projectId
            )
            withAnimation(.spring(response: 0.42, dampingFraction: 0.86)) {
                applyLocalCapsuleVote(
                    todoId: todoId,
                    capsuleId: capsuleId,
                    classId: classId,
                    projectId: projectId,
                    vote: previous
                )
            }
        }
    }

    private func pendingVoteKey(
        todoId: String,
        capsuleId: String,
        classId: String?,
        projectId: String?
    ) -> String {
        "\(pendingTodoKey(id: todoId, classId: classId, projectId: projectId))/\(capsuleId)"
    }

    private func rememberPendingCapsuleVote(
        todoId: String,
        capsuleId: String,
        classId: String?,
        projectId: String?,
        vote: String?
    ) {
        pendingCapsuleVotes[pendingVoteKey(
            todoId: todoId,
            capsuleId: capsuleId,
            classId: classId,
            projectId: projectId
        )] = (vote, Date())
    }

    private func forgetPendingCapsuleVote(
        todoId: String,
        capsuleId: String,
        classId: String?,
        projectId: String?
    ) {
        pendingCapsuleVotes.removeValue(forKey: pendingVoteKey(
            todoId: todoId,
            capsuleId: capsuleId,
            classId: classId,
            projectId: projectId
        ))
    }

    private func currentCapsuleVote(
        todoId: String,
        capsuleId: String,
        classId: String?,
        projectId: String?
    ) -> String? {
        guard let tree else { return nil }
        func vote(in todos: [EducationTodo]?) -> String? {
            guard let todo = todos?.first(where: { $0.todoId == todoId }) else { return nil }
            return todo.capsules?.first(where: { $0.id == capsuleId })?.voteKey
        }
        if let projectId, !projectId.isEmpty {
            return vote(in: tree.projects?.first(where: { $0.id == projectId })?.todos)
        }
        if let classId, !classId.isEmpty {
            let cls = tree.classes?.first(where: { $0.id == classId })
            return vote(in: cls?.todos) ?? vote(in: cls?.classOnlyTodos)
        }
        return vote(in: tree.todos)
    }

    private func applyPendingCapsuleVotes(_ res: EducationTreeResponse) -> EducationTreeResponse {
        let now = Date()
        pendingCapsuleVotes = pendingCapsuleVotes.filter { now.timeIntervalSince($0.value.at) < 30 }
        guard !pendingCapsuleVotes.isEmpty else { return res }
        func paint(_ todo: EducationTodo, classId: String?, projectId: String?) -> EducationTodo {
            var next = todo
            for cap in todo.capsules ?? [] {
                let key = pendingVoteKey(
                    todoId: todo.todoId,
                    capsuleId: cap.id,
                    classId: classId,
                    projectId: projectId
                )
                guard let pending = pendingCapsuleVotes[key] else { continue }
                next = next.withCapsuleVote(capsuleId: cap.id, vote: pending.vote)
            }
            return next
        }
        let classes = res.classes?.map { cls in
            cls.mappingTodos { paint($0, classId: cls.id, projectId: nil) }
        }
        let projects = res.projects?.map { project in
            project.mappingTodos { paint($0, classId: nil, projectId: project.id) }
        }
        let userTodos = res.todos?.map { paint($0, classId: nil, projectId: nil) }
        return EducationTreeResponse(
            ok: res.ok,
            email: res.email,
            meta: res.meta,
            schedule: res.schedule,
            classes: classes,
            projects: projects,
            todos: userTodos,
            dates: res.dates,
            todayKey: res.todayKey,
            activeClassIdsByDate: res.activeClassIdsByDate,
            nowContext: res.nowContext,
            error: res.error
        )
    }

    private func applyLocalCapsuleVote(
        todoId: String,
        capsuleId: String,
        classId: String?,
        projectId: String?,
        vote: String?
    ) {
        guard let tree else { return }
        func mapTodo(_ t: EducationTodo) -> EducationTodo {
            t.todoId == todoId ? t.withCapsuleVote(capsuleId: capsuleId, vote: vote) : t
        }
        let classKey = classId ?? ""
        let projectKey = projectId ?? ""
        let classes = tree.classes?.map { cls -> EducationClass in
            guard !classKey.isEmpty, cls.id == classKey else { return cls }
            return cls.mappingTodos(mapTodo)
        }
        let projects = tree.projects?.map { project -> EducationProject in
            guard !projectKey.isEmpty, project.id == projectKey else { return project }
            return project.mappingTodos(mapTodo)
        }
        let userTodos: [EducationTodo]? = {
            if !classKey.isEmpty || !projectKey.isEmpty { return tree.todos }
            return tree.todos?.map(mapTodo)
        }()
        self.tree = EducationTreeResponse(
            ok: tree.ok,
            email: tree.email,
            meta: tree.meta,
            schedule: tree.schedule,
            classes: classes,
            projects: projects,
            todos: userTodos,
            dates: tree.dates,
            todayKey: tree.todayKey,
            activeClassIdsByDate: tree.activeClassIdsByDate,
            nowContext: tree.nowContext,
            error: tree.error
        )
        treeEpoch += 1
    }

    /// Download a context file into a temp URL for Quick Look (caller owns cleanup).
    func downloadContextFile(
        scope: String,
        id: String?,
        classId: String? = nil,
        projectId: String? = nil,
        name: String,
        source: String? = nil,
        path: String? = nil,
        token: String
    ) async throws -> URL {
        var query: [URLQueryItem] = [
            URLQueryItem(name: "scope", value: scope),
            URLQueryItem(name: "name", value: name),
        ]
        if let id, !id.isEmpty {
            query.append(URLQueryItem(name: "id", value: id))
        }
        if let classId, !classId.isEmpty {
            query.append(URLQueryItem(name: "classId", value: classId))
        }
        if let projectId, !projectId.isEmpty {
            query.append(URLQueryItem(name: "projectId", value: projectId))
        }
        if let source, !source.isEmpty {
            query.append(URLQueryItem(name: "source", value: source))
        }
        if let path, !path.isEmpty {
            query.append(URLQueryItem(name: "path", value: path))
        }

        let (data, http) = try await APIClient.shared.requestRaw(
            api("file"),
            bearer: token,
            query: query
        )
        guard (200..<300).contains(http.statusCode) else {
            let msg = String(data: data, encoding: .utf8) ?? ""
            throw APIError.http(http.statusCode, String(msg.prefix(240)))
        }

        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("edu-context-files", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        // Unique folder per open so Quick Look gets a clean basename.
        let folder = dir.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let destName = URL(fileURLWithPath: path ?? name).lastPathComponent
        let dest = folder.appendingPathComponent(destName)
        try data.write(to: dest, options: .atomic)
        return dest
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
        if startingNewChat { return }
        if let email, !email.isEmpty {
            persistEmail = email.lowercased()
        }
        guard let sid = agentSessionId, !sid.isEmpty else { return }
        await refreshAgentState(token: token, sessionId: sid)
    }

    private func clearLocalAgentChat() {
        stopAgentPolling()
        agentSessionId = nil
        agentMessages = []
        agentBusy = false
        agentWorkingLabel = "Working"
        clearPersistedAgentChat()
    }

    private func refreshAgentState(token: String, sessionId sid: String) async {
        do {
            let state: AgentStateResponse = try await APIClient.shared.request(
                api("agent/state"),
                bearer: token,
                query: [URLQueryItem(name: "sessionId", value: sid)]
            )
            // Ignore in-flight polls after the user switched threads.
            guard agentSessionId == sid else { return }
            let nextSid = state.sessionId ?? sid
            if agentSessionId != nextSid {
                agentSessionId = nextSid
                persistAgentChatNow()
            }
            applyWireMessages(state.messages)
            applyAgentRunState(status: state.status, workingLabel: state.workingLabel)
            ingestAgentNavigate(state.navigate)
            if agentBusy {
                startAgentPolling(token: token)
            } else {
                stopAgentPolling()
            }
        } catch {
            guard agentSessionId == sid else { return }
            // Session expired / stopped on Mac — clear transcript everywhere.
            if case let APIError.http(code, _) = error, code == 404 {
                clearLocalAgentChat()
            }
        }
    }

    private func startAgentPolling(token: String) {
        if agentPollTask != nil { return }
        agentPollTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 2_000_000_000)
                guard let self, !Task.isCancelled else { return }
                guard let sid = self.agentSessionId else { return }
                await self.refreshAgentState(token: token, sessionId: sid)
                if !self.agentBusy { return }
            }
        }
    }

    private func stopAgentPolling() {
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
        guard !trimmed.isEmpty || !attachments.isEmpty else { return nil }
        if !interrupt {
            guard !isQueueFull else { return nil }
        }
        let willQueue = agentBusy && !interrupt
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
        agentMessages.append(msg)
        let title = ChatDraft.firstLine(trimmed)
            ?? attachments.first?.displayName
            ?? "New chat"
        pendingSends.append(
            AgentPendingSend(
                id: msg.id,
                draftId: draftId,
                sessionId: agentSessionId,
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
            sessionId: agentSessionId,
            viewGen: agentViewGen
        )
    }

    /// Network half. Working (orb, beams) starts only once the server accepts
    /// the turn. Returns false after restoring nothing but the error bubble;
    /// the caller puts the text back into the composer.
    func deliverAgentSend(
        _ ticket: AgentSendTicket,
        uiContext: AgentUiContext? = nil,
        token: String
    ) async -> Bool {
        var sessionId = ticket.sessionId
        if sessionId == nil {
            sessionId = await startSessionForSend(ticket, token: token)
        }
        guard let sid = sessionId else {
            failAgentSend(ticket, error: nil)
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
            let res: AgentMessageResponse = try await APIClient.shared.request(
                api("agent/message"),
                method: "POST",
                body: AgentMessageBody(
                    sessionId: sid,
                    message: ticket.text,
                    attachments: payload,
                    uiContext: context,
                    interrupt: ticket.interrupt ? true : nil,
                    draftId: draftId
                ),
                bearer: token
            )
            let visible = ticket.viewGen == agentViewGen && agentSessionId == sid
            if visible {
                if let i = agentMessages.firstIndex(where: { $0.id == ticket.messageID }) {
                    agentMessages[i].pending = false
                }
                applyWireMessages(res.messages)
                if res.status == "running" || res.content == nil {
                    applyAgentRunState(status: "running", workingLabel: res.workingLabel)
                    startAgentPolling(token: token)
                } else if let reply = res.text {
                    // Sync path fallback (shouldn't happen with 202 async API).
                    if agentMessages.last?.role != "assistant" {
                        agentMessages.append(ChatMessage(role: "assistant", content: reply))
                    }
                    applyAgentRunState(status: "idle", workingLabel: nil)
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

    /// `agent/start` for a send from a blank thread. Only adopts the session
    /// if the user is still looking at that blank thread.
    private func startSessionForSend(_ ticket: AgentSendTicket, token: String) async -> String? {
        do {
            let res: AgentStartResponse = try await APIClient.shared.request(
                api("agent/start"),
                method: "POST",
                body: EmptyBody(),
                bearer: token
            )
            guard let sid = res.sessionId, !sid.isEmpty else {
                errorText = res.error ?? "Could not start home agent."
                return nil
            }
            if ticket.viewGen == agentViewGen, agentSessionId == nil {
                agentSessionId = sid
                persistAgentChatNow()
            }
            return sid
        } catch {
            errorText = error.localizedDescription
            return nil
        }
    }

    private func failAgentSend(_ ticket: AgentSendTicket, error: Error?) {
        pendingSends.removeAll { $0.id == ticket.messageID }
        guard ticket.viewGen == agentViewGen else { return }
        agentMessages.removeAll { $0.id == ticket.messageID }
        let message: String
        if let error, case let APIError.http(code, _) = error, code == 429 {
            message = "Queue full (max 8). Wait for a reply before sending more."
        } else {
            message = "Home agent unavailable (Mac / Cursor offline)."
        }
        agentMessages.append(ChatMessage(role: "assistant", content: message))
        persistAgentChatNow()
    }

    /// Tear down the live Cursor agent for this thread. Prefer `startNewChat`
    /// so background work on the previous thread can finish.
    func stopAgent(token: String) async {
        let sid = agentSessionId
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
        agentBusy = false
        agentWorkingLabel = "Working"
        agentMessages = []
        agentSessionId = nil
        persistAgentChatNow()
    }

    /// Blank the visible thread immediately so a later resume cannot
    /// flash the previous chat. Call before `startNewChat` from lock-screen.
    func prepareNewChat() {
        agentViewGen += 1
        startingNewChat = true
        stopAgentPolling()
        agentBusy = false
        agentWorkingLabel = "Working"
        agentMessages = []
        agentSessionId = nil
        persistAgentChatNow()
    }

    /// Switch the UI to a blank thread. The previous session keeps running
    /// (including its queue) and stays in past chats.
    func startNewChat(token: String, force: Bool = false) async {
        if !startingNewChat {
            if !force, agentMessages.isEmpty && !agentBusy { return }
            prepareNewChat()
        }
        let gen = agentViewGen
        defer {
            if gen == agentViewGen {
                startingNewChat = false
            }
        }
        do {
            let res: AgentStartResponse = try await APIClient.shared.request(
                api("agent/start"),
                method: "POST",
                body: EmptyBody(),
                bearer: token
            )
            guard gen == agentViewGen else { return }
            if let sid = res.sessionId, !sid.isEmpty {
                agentSessionId = sid
            } else {
                agentSessionId = nil
            }
            persistAgentChatNow()
            await loadChatList(token: token)
        } catch {
            guard gen == agentViewGen else { return }
            agentSessionId = nil
            persistAgentChatNow()
            errorText = error.localizedDescription
        }
    }

    func loadChatList(token: String) async {
        if chatHistory.isEmpty {
            chatHistoryLoading = true
        }
        defer { chatHistoryLoading = false }
        do {
            let res: AgentChatListResponse = try await APIClient.shared.request(
                api("agent/chats"),
                bearer: token
            )
            chatHistory = res.chats ?? []
            if let drafts = res.drafts {
                draftStore?.ingest(drafts)
            }
        } catch {
            if chatHistory.isEmpty {
                errorText = error.localizedDescription
            }
        }
    }

    func markChatRead(sessionId: String, token: String) async {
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
        let sid = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !sid.isEmpty else { return }
        if agentSessionId == sid { return }
        startingNewChat = false
        agentViewGen += 1
        let gen = agentViewGen
        stopAgentPolling()
        // Loading a past transcript is not an agent run — keep Working hidden
        // unless the resumed session is actually running.
        agentBusy = false
        do {
            let res: AgentStateResponse = try await APIClient.shared.request(
                api("agent/resume"),
                method: "POST",
                body: AgentResumeBody(sessionId: sid),
                bearer: token
            )
            guard gen == agentViewGen else { return }
            agentSessionId = res.sessionId ?? sid
            agentMessages = []
            applyWireMessages(res.messages)
            applyAgentRunState(status: res.status, workingLabel: res.workingLabel)
            if agentBusy {
                startAgentPolling(token: token)
            }
            persistAgentChatNow()
        } catch {
            guard gen == agentViewGen else { return }
            applyAgentRunState(status: "idle", workingLabel: nil)
            errorText = error.localizedDescription
        }
    }
}

private struct EmptyBody: Encodable {}
