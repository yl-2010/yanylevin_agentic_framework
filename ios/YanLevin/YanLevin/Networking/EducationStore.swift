import Combine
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
    /// The chat's model and level. Nil lets the server use its own.
    var modelChoice: AgentModelChoice? = nil
    /// Goes on with the reply above this error id. The server has the message.
    var resume: String? = nil
    /// Answers the line about a message that a safeguard stopped. `answer` is the choice's id.
    var block: String? = nil
    var answer: String? = nil
    /// Names one send, so asking twice runs it once.
    var clientId: String? = nil

    enum CodingKeys: String, CodingKey {
        case sessionId, message, attachments, uiContext, interrupt, draftId, modelChoice, resume, block, answer, clientId
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(sessionId, forKey: .sessionId)
        if resume == nil, block == nil { try c.encode(message, forKey: .message) }
        try c.encodeIfPresent(resume, forKey: .resume)
        try c.encodeIfPresent(block, forKey: .block)
        try c.encodeIfPresent(answer, forKey: .answer)
        try c.encodeIfPresent(clientId, forKey: .clientId)
        try c.encodeIfPresent(attachments, forKey: .attachments)
        try c.encodeIfPresent(uiContext, forKey: .uiContext)
        if interrupt == true {
            try c.encode(true, forKey: .interrupt)
        }
        if let draftId, !draftId.isEmpty {
            try c.encode(draftId, forKey: .draftId)
        }
        try c.encodeIfPresent(modelChoice, forKey: .modelChoice)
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
    var dueDate: String? = nil
    var dueTime: String? = nil
    var time: String? = nil
    var description: String? = nil
    var fileNames: String? = nil
    var writePage: String? = nil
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
    /// The todo whose site is open in the browser pop-up.
    @Published var siteTodo: EducationTodo?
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

    /// Description and file names already on the open class, project, todo, or date.
    private static func screenFields(description: String?, files: [EducationContextFile]?) -> (body: String?, names: String?) {
        let body = String((description ?? "").trimmingCharacters(in: .whitespacesAndNewlines).prefix(800))
        var names: [String] = []
        for file in files ?? [] {
            let name = file.name.trimmingCharacters(in: .whitespacesAndNewlines)
            if name.isEmpty { continue }
            names.append(file.isFolder ? "\(name)/" : name)
            if names.count >= 20 { break }
        }
        let joined = String(names.joined(separator: "\n").prefix(800))
        return (body.isEmpty ? nil : body, joined.isEmpty ? nil : joined)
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
            let clip = Self.screenFields(description: live.descriptionText, files: live.files)
            ctx.description = clip.body
            ctx.fileNames = clip.names

        case .projectDetail(let project):
            let live = tree?.projects?.first(where: { $0.id == project.id }) ?? project
            ctx = AgentUiContext(
                client: "ios",
                view: "project",
                title: live.displayName,
                projectId: live.id,
                projectName: live.name ?? live.displayName
            )
            let clip = Self.screenFields(description: live.descriptionText, files: live.files)
            ctx.description = clip.body
            ctx.fileNames = clip.names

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
            ctx.dueDate = live.dueDateValue
            ctx.dueTime = live.dueTimeValue
            let clip = Self.screenFields(description: live.detail, files: live.files)
            ctx.description = clip.body
            ctx.fileNames = clip.names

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
            let clock = (live.time ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !clock.isEmpty { ctx.time = clock }
            let clip = Self.screenFields(description: live.detail, files: live.files)
            ctx.description = clip.body
            ctx.fileNames = clip.names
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

struct AgentChatWireMessage: Codable {
    let role: String?
    let content: String?
    let queued: Bool?
    let queueId: String?
    let widgets: [ChatWidget]?
    let files: [ChatMessageFile]?
    let mailFrom: String?
    var resume: ChatResume? = nil
    /// Set on the line about a message that a safeguard stopped.
    @Lossy var blocked: ChatBlock? = nil
    /// Set on the row that says that subagents ended.
    @Lossy var subagentResults: LossyRows<SubagentResult>? = nil
    /// When it was sent. A queued row has none until its turn starts.
    var at: String? = nil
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

struct AgentChatListItem: Codable, Identifiable, Equatable {
    let sessionId: String
    let title: String?
    let updated: String
    let preview: String?
    let started: String?
    var working: Bool
    var unread: Bool
    /// A safeguard stopped a message here, and nobody has chosen yet.
    let needsAnswer: Bool
    /// Set on a Write chat. The Chat tab uses it for the Open in Write chip.
    let writePage: String?
    /// The person whose name the server puts in the title.
    let starter: String?

    var id: String { sessionId }

    var isWorking: Bool { working }
    var isUnread: Bool { unread && !working }

    var displayTitle: String {
        let t = (title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !t.isEmpty { return t }
        let p = (preview ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return p.isEmpty ? "Chat" : p
    }

    /// `displayTitle` for drawing. Its preview is somebody's words, so it is left whole.
    var chatTitle: ChatTitle {
        let t = (title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? ChatTitle(plain: displayTitle) : ChatTitle(saved: t, starter: starter)
    }

    enum CodingKeys: String, CodingKey {
        case sessionId, title, updated, preview, started, working, unread, needsAnswer, writePage, starter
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
        needsAnswer = try c.decodeIfPresent(Bool.self, forKey: .needsAnswer) ?? false
        let page = try c.decodeIfPresent(String.self, forKey: .writePage)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        writePage = (page?.isEmpty == false) ? page : nil
        starter = try c.decodeIfPresent(String.self, forKey: .starter)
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
    /// What the bar showed when Send was tapped.
    var modelChoice: AgentModelChoice? = nil
    let place: SentPlace
}

@MainActor
final class EducationStore: ObservableObject {
    @Published var tree: EducationTreeResponse? {
        didSet { treeRevision &+= 1 }
    }
    /// Moves with every write to `tree`, so derived lists know when to rebuild.
    private(set) var treeRevision = 0
    @Published var isLoading = false
    @Published var errorText: String?
    /// Chat tab thread. A Write panel builds its own controller.
    let thread: AgentThreadController
    @Published var agentNavigate: AgentEducationNavigate?
    @Published private(set) var treeEpoch = 0

    var agentMessages: [ChatMessage] { thread.messages }
    var agentSessionId: String? { thread.sessionId }
    var agentBusy: Bool { thread.busy }
    var agentWorking: Bool { thread.working }
    var agentSubagents: [SubagentRow] { thread.subagents }
    var agentWorkingLabel: String { thread.workingLabel }
    var chatHistory: [AgentChatListItem] { thread.chatHistory }
    var chatHistoryLoading: Bool { thread.chatHistoryLoading }
    var pendingSends: [AgentPendingSend] { thread.pendingSends }

    weak var focus: EducationFocusStore?
    weak var draftStore: ChatDraftStore? {
        didSet { thread.draftStore = draftStore }
    }
    var workspace: String = "" {
        didSet { syncThreadWorkspace() }
    }

    private var threadSink: AnyCancellable?

    private var apiPrefix: String {
        workspace == "jype" ? "api/jype" : "api/home"
    }

    private func api(_ suffix: String) -> String {
        "\(apiPrefix)/\(suffix)"
    }

    private let sse = MacSSEClient()
    private var liveToken: String?
    private var treeReloadTask: Task<Void, Never>?
    private var treeReloadAgain = false
    private var treeSettleTask: Task<Void, Never>?
    /// Home shows the tree, so it reloads for every file change. Chat only reads
    /// it for page context, so it waits for a finished turn or the poll.
    private let followsTree: Bool
    /// Fingerprint of the tree on screen. The same payload skips `@Published tree`
    /// so Chat map cards are not rebuilt on every agent-file SSE tick.
    private var lastFingerprint: Data?
    /// Account and workspace the tree on screen belongs to.
    private var treeScope: String?
    /// False while the tree on screen is only the saved copy from an earlier launch.
    private(set) var treeIsFresh = false
    /// Local checkoffs keep winning for 30s while Canvas/live overlay catches up.
    private var pendingTodoDone: [String: (done: Bool, at: Date)] = [:]
    /// Local thumbs keep winning for 30s when a refresh still has the old vote.
    private var pendingCapsuleVotes: [String: (vote: String?, at: Date)] = [:]
    private var lastOpenedProjectId: String?
    private var lastOpenedAt = Date.distantPast
    private var lastIngestedNavigateKey = ""

    var isStartingNewChat: Bool { thread.isStartingNewChat }

    init(followsTree: Bool = true) {
        self.followsTree = followsTree
        let thread = AgentThreadController(base: "api/home", workspace: "", origin: nil)
        self.thread = thread
        thread.onNavigate = { [weak self] nav in
            self?.ingestAgentNavigate(nav)
        }
        thread.onErrorText = { [weak self] text in
            self?.errorText = text
        }
        threadSink = thread.objectWillChange.sink { [weak self] _ in
            self?.objectWillChange.send()
        }
    }

    private func syncThreadWorkspace() {
        thread.workspace = workspace
        thread.base = apiPrefix
    }

    func resetTreeCache() {
        lastFingerprint = nil
        treeIsFresh = false
        tree = nil
        errorText = nil
    }

    var queuedMessageCount: Int { thread.queuedMessageCount }

    var isQueueFull: Bool { thread.isQueueFull }

    func interruptQueued(messageID: UUID, token: String) async {
        await thread.interruptQueued(messageID: messageID, token: token)
    }

    /// Keep education data fresh while this view task is alive.
    /// Live events do the work. The poll is a safety net: slow while the stream
    /// is healthy, because the API can miss events while it reconnects to the
    /// agent worker, and every 20s while the stream is down.
    /// Stop is tied to task cancellation — do not also stop from `onDisappear`
    /// (iPad sidebar tabs can fire disappear without tearing the view down).
    func runLiveSession(token: String) async {
        startLiveUpdates(token: token)
        defer { stopLiveUpdates() }
        // Home looks again soon after its first answer, which can be 20s old.
        // Chat reads the tree only for page context, and `ensureTree` covers a send.
        var settled = !followsTree
        while !Task.isCancelled {
            let live = settled && MacSSEClient.isLive(path: api("events"))
            settled = true
            let livePoll = followsTree ? Self.livePoll : Self.chatTreePoll
            do {
                try await Task.sleep(for: live ? livePoll : Self.blindPoll)
            } catch {
                break
            }
            guard !Task.isCancelled, let token = liveToken else { break }
            // Home and Chat poll on their own clocks. One answer serves both.
            await load(token: token, maxAge: 10)
            LiveActivityCoordinator.shared.scheduleSync()
        }
    }

    private static let livePoll: Duration = .seconds(45)
    private static let chatTreePoll: Duration = .seconds(120)
    private static let blindPoll: Duration = .seconds(20)

    func startLiveUpdates(token: String) {
        liveToken = token
        thread.noteLiveToken(token)
        sse.start(path: api("events"), bearer: token) { [weak self] event in
            self?.handle(event)
        }
        thread.followEvents(true)
    }

    func stopLiveUpdates() {
        treeReloadTask?.cancel()
        treeReloadTask = nil
        treeSettleTask?.cancel()
        treeSettleTask = nil
        sse.stop()
        liveToken = nil
        thread.followEvents(false)
        thread.noteLiveToken(nil)
    }

    /// Each event refreshes only what it names.
    private func handle(_ event: MacLiveEvent) {
        switch event {
        case .write(let data):
            WriteLiveEvents.ingest(data)
        case .ready:
            thread.catchUp()
        case .resync:
            scheduleTreeReload()
            thread.resync()
        case .chat(let event):
            thread.handle(event)
            // A finished turn may have edited the pages.
            if event.ended == true { scheduleTreeReload() }
        case .chats(let event):
            thread.handle(event)
        case .change(let change):
            // A page jump belongs to the thread that asked for it. Another
            // chat's jump must not move this screen.
            if let sid = thread.sessionId, change.sessionId == sid {
                ingestAgentNavigate(change.navigate)
            }
            thread.handle(change)
            if change.touchesHomeTree, followsTree || change.isAgent {
                scheduleTreeReload()
            }
        }
    }

    private func ingestAgentNavigate(_ nav: AgentEducationNavigate?) {
        guard let nav else { return }
        let key = nav.dedupeKey
        if !key.isEmpty, key == lastIngestedNavigateKey { return }
        lastIngestedNavigateKey = key
        agentNavigate = nav
    }

    /// Bursts of events become one request, and never two at once. An event that
    /// arrives during a request gets another one after it, a little later.
    private func scheduleTreeReload() {
        treeSettleTask?.cancel()
        treeSettleTask = nil
        if treeReloadTask != nil {
            treeReloadAgain = true
            return
        }
        treeReloadTask = Task { [weak self] in
            repeat {
                try? await Task.sleep(for: .milliseconds(250))
                guard let self, !Task.isCancelled, let token = self.liveToken else { return }
                self.treeReloadAgain = false
                await self.load(token: token)
                guard !Task.isCancelled else { return }
                if self.treeReloadAgain { try? await Task.sleep(for: .seconds(2)) }
            } while self?.treeReloadAgain == true && !Task.isCancelled
            guard let self, !Task.isCancelled else { return }
            self.treeReloadTask = nil
            if self.followsTree { self.confirmTreeLater() }
        }
    }

    /// The server may answer from a copy up to 20s old, so the reload right after
    /// an event can miss that very change. Look once more when the copy is gone.
    private func confirmTreeLater() {
        treeSettleTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(21))
            guard let self, !Task.isCancelled, let token = self.liveToken else { return }
            await self.load(token: token)
        }
    }

    /// `maxAge` accepts an answer another screen got that many seconds ago.
    func load(
        token: String,
        animated: Bool = false,
        live: Bool = false,
        maxAge: TimeInterval = 0
    ) async {
        let prefix = apiPrefix
        let scope = HomeTreeCenter.scope(prefix: prefix)
        // Another account signed in. Its screen must not start from the old tree.
        if let treeScope, treeScope != scope, tree != nil { resetTreeCache() }
        treeScope = scope
        if errorText != nil { errorText = nil }
        if tree == nil {
            if !isLoading { isLoading = true }
            await showSavedTree(prefix: prefix)
        }
        defer { if isLoading, apiPrefix == prefix { isLoading = false } }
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
            let snapshot = try await HomeTreeCenter.shared.fetch(
                prefix: prefix,
                token: token,
                query: query,
                live: live,
                maxAge: maxAge
            )
            // The workspace changed while this was in flight.
            guard apiPrefix == prefix, treeScope == scope else { return }
            treeIsFresh = true
            if let err = snapshot.tree.error, snapshot.tree.classes == nil {
                errorText = err
            }
            show(snapshot, animated: animated)
        } catch {
            guard apiPrefix == prefix else { return }
            errorText = error.localizedDescription
        }
    }

    /// Any tree will do: the one in memory, the saved one, or a new one.
    func ensureTree(token: String) async {
        if tree == nil { await showSavedTree(prefix: apiPrefix) }
        if tree == nil { await load(token: token) }
    }

    /// Paint the copy saved by the last session while the network answers.
    private func showSavedTree(prefix: String) async {
        guard let saved = await HomeTreeCenter.shared.saved(prefix: prefix),
              tree == nil, apiPrefix == prefix
        else { return }
        treeScope = HomeTreeCenter.scope(prefix: prefix)
        show(saved, animated: false)
        if isLoading { isLoading = false }
    }

    private func show(_ snapshot: HomeTreeCenter.Snapshot, animated: Bool) {
        if let email = snapshot.tree.email, !email.isEmpty {
            thread.setAccountEmail(email)
        }
        guard lastFingerprint != snapshot.fingerprint else { return }
        lastFingerprint = snapshot.fingerprint
        let painted = applyPendingCapsuleVotes(applyPendingTodoDone(snapshot.tree))
        if animated {
            withAnimation(.spring(response: 0.42, dampingFraction: 0.86)) {
                tree = painted
            }
        } else {
            tree = painted
        }
        treeEpoch += 1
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
        try await thread.downloadChatFile(sessionId: sessionId, name: name, token: token)
    }

    /// Refresh the chat already open in this process. Does not adopt the
    /// Mac's focused session, so a chat started on the website stays there.
    func resumeAgentChat(email: String?, token: String) async {
        await thread.resumeAgentChat(email: email, token: token)
    }

    /// Optimistic half of a send: the user bubble (pending, or queued behind a
    /// running turn) and the pending history row. No network, no Working state.
    func stageAgentSend(
        _ text: String,
        attachments: [PendingChatAttachment] = [],
        interrupt: Bool = false,
        draftId: String? = nil
    ) -> AgentSendTicket? {
        thread.stageAgentSend(text, attachments: attachments, interrupt: interrupt, draftId: draftId)
    }

    /// Network half. Working (orb, beams) starts only once the server accepts
    /// the turn. Returns false after restoring nothing but the error bubble.
    /// The caller puts the text back into the composer.
    func deliverAgentSend(
        _ ticket: AgentSendTicket,
        uiContext: AgentUiContext? = nil,
        token: String
    ) async -> Bool {
        await thread.deliverAgentSend(ticket, uiContext: uiContext, token: token)
    }

    /// Go on with a reply that was cut off, or answer a message that a safeguard stopped.
    func resumeAgentReply(
        _ id: String,
        answer: ChatBlock.Choice? = nil,
        uiContext: AgentUiContext? = nil,
        token: String
    ) async {
        await thread.resumeReply(id, answer: answer, uiContext: uiContext, token: token)
    }

    /// Tear down the live agent for this thread. Prefer `startNewChat`
    /// so background work on the previous thread can finish.
    func stopAgent(token: String) async {
        await thread.stopAgent(token: token)
    }

    /// Blank the visible thread without starting a server session.
    /// An empty `/agent/start` would replace the website's focused chat.
    func presentBlankChat() {
        thread.presentBlankChat()
    }

    /// Blank the visible thread immediately so a later resume cannot
    /// flash the previous chat. Call before `startNewChat` from the lock screen.
    func prepareNewChat() {
        thread.prepareNewChat()
    }

    /// Switch the UI to a blank thread. The previous session keeps running
    /// (including its queue) and stays in past chats.
    func startNewChat(token: String, force: Bool = false) async {
        await thread.startNewChat(token: token, force: force)
    }

    func loadChatList(token: String) async {
        await thread.loadChatList(token: token)
    }

    func markChatRead(sessionId: String, token: String) async {
        await thread.markChatRead(sessionId: sessionId, token: token)
    }

    func resumePersistedChat(sessionId: String, token: String) async {
        await thread.resumePersistedChat(sessionId: sessionId, token: token)
    }
}
