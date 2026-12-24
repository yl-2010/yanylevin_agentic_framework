import Foundation

/// Office URI schemes (`ms-word:ofe|u|…`) that open the live OneDrive item.
enum OfficeDocument {
    static func url(from uri: String?) -> URL? {
        let trimmed = (uri ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        // URL(string:) re-encodes %20 as %2520 and https: as https%3A. Word then
        // shows Letter%20to%20teacher.docx and fails to open. Encode only the
        // ofe|u| pipes; keep the SharePoint URL the same as the website.
        let rfc = trimmed.replacingOccurrences(of: "|", with: "%7C")
        return URL(string: rfc, encodingInvalidCharacters: false)
    }

    static func webURL(from raw: String?) -> URL? {
        CanvasLMS.webURL(from: raw)
    }
}

/// Canvas LMS web URLs and the Student app's `canvas-courses://` scheme.
enum CanvasLMS {
    static let studentAppScheme = "canvas-courses"

    /// Normalized http(s) Canvas URL, if present.
    static func webURL(from raw: String?) -> URL? {
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let url = URL(string: trimmed) else { return nil }
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
            return nil
        }
        return url
    }

    /// Same host and path as the web URL, with the Student app scheme.
    static func studentAppURL(from webURL: URL) -> URL? {
        guard let host = webURL.host, !host.isEmpty else { return nil }
        var comps = URLComponents(url: webURL, resolvingAgainstBaseURL: false)
        comps?.scheme = studentAppScheme
        return comps?.url
    }

    /// Course gradebook from an assignment, syllabus, or course URL.
    static func gradebookURL(from raw: String?) -> URL? {
        guard let url = webURL(from: raw) else { return nil }
        let parts = url.path.split(separator: "/").map(String.init)
        guard let i = parts.firstIndex(of: "courses"), i + 1 < parts.count else {
            return nil
        }
        let courseId = parts[i + 1]
        guard courseId.allSatisfy(\.isNumber) else { return nil }
        var comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
        comps?.path = "/courses/\(courseId)/grades"
        comps?.query = nil
        comps?.fragment = nil
        return comps?.url
    }
}

struct EducationTreeResponse: Decodable {
    let ok: Bool?
    let email: String?
    let meta: EducationMeta?
    let schedule: EducationSchedule?
    let classes: [EducationClass]?
    let projects: [EducationProject]?
    let todos: [EducationTodo]?
    let dates: [EducationDate]?
    let todayKey: String?
    let activeClassIdsByDate: [String: [String]]?
    let nowContext: EducationNowContext?
    let error: String?
}

struct EducationNowContext: Decodable {
    let timezone: String?
    let dateKey: String?
    let localTime: String?
    let isSchoolDay: Bool?
    let inClass: Bool?
    let inFreePeriod: Bool?
    let currentClass: EducationNowClass?
    let nextClass: EducationNowClass?
    let previousClass: EducationNowClass?
    let schedulePdf: String?
}

struct EducationNowClass: Decodable {
    let classId: String?
    let name: String?
    let period: String?
    let start: String?
    let end: String?
    let freePeriod: Bool?
}

struct EducationMeta: Decodable {
    let displayName: String?
}

struct EducationContextFile: Decodable, Identifiable, Hashable {
    let name: String
    let size: Int?
    let mtime: String?
    let kind: String?
    let source: String?
    let path: String?
    let files: [EducationContextFile]?
    let webUrl: String?
    let officeUri: String?
    let webViewUrl: String?
    /// `"page"` when this chip opens a Write notebook page.
    let write: String?
    let pageId: String?
    let notebookId: String?
    let sectionId: String?

    var id: String {
        if isWritePage, let pageId, !pageId.isEmpty {
            return "write|\(pageId)"
        }
        return "\(source ?? "home")|\(kind ?? "file")|\(path ?? name)"
    }

    var isWritePage: Bool {
        write == "page" && !(pageId ?? "").isEmpty
    }

    /// https://yanylevin.com/write/?page=<pageId>
    var writePageURL: URL? {
        guard isWritePage, let pageId else { return nil }
        if let web = browserURL, web.query?.contains("page=") == true { return web }
        var parts = URLComponents(string: "https://yanylevin.com/write/")
        parts?.queryItems = [URLQueryItem(name: "page", value: pageId)]
        return parts?.url
    }

    var displayName: String { name }

    var isFolder: Bool { kind == "folder" }

    /// Word / Excel / PowerPoint on OneDrive. Same cloud item, not a downloaded copy.
    var opensInOfficeApp: Bool {
        guard let officeUri, !officeUri.isEmpty else { return false }
        return true
    }

    var browserURL: URL? {
        if let webViewUrl { return OfficeDocument.webURL(from: webViewUrl) }
        return OfficeDocument.webURL(from: webUrl)
    }
}

struct EducationSchedule: Decodable {
    let timezone: String?
    let schoolStart: String?
    let schoolEnd: String?
    let bells: [BellSlot]?
    let weekdayPeriods: [String: [String]]?
    let closedDates: [String]?
    let dayOverrides: [String: DayOverride]?
    let trimesters: [String: EducationTermRange]?

    init(
        timezone: String? = nil,
        schoolStart: String? = nil,
        schoolEnd: String? = nil,
        bells: [BellSlot]? = nil,
        weekdayPeriods: [String: [String]]? = nil,
        closedDates: [String]? = nil,
        dayOverrides: [String: DayOverride]? = nil,
        trimesters: [String: EducationTermRange]? = nil
    ) {
        self.timezone = timezone
        self.schoolStart = schoolStart
        self.schoolEnd = schoolEnd
        self.bells = bells
        self.weekdayPeriods = weekdayPeriods
        self.closedDates = closedDates
        self.dayOverrides = dayOverrides
        self.trimesters = trimesters
    }

    func trimesterName(for dateKey: String) -> String? {
        let keys = ["fall", "winter", "spring"]
        for name in keys {
            guard let range = trimesters?[name],
                  let start = range.start, !start.isEmpty,
                  let end = range.end, !end.isEmpty,
                  dateKey >= start, dateKey <= end
            else { continue }
            return name
        }
        return nil
    }
}

struct EducationTermRange: Decodable {
    let start: String?
    let end: String?
}

struct DayOverride: Decodable {
    let allPeriods: Bool?
    let label: String?
    let slots: [DayOverrideSlot]?

    enum CodingKeys: String, CodingKey {
        case allPeriods, label, slots, meetings
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        allPeriods = try c.decodeIfPresent(Bool.self, forKey: .allPeriods)
        label = try c.decodeIfPresent(String.self, forKey: .label)
        slots =
            try c.decodeIfPresent([DayOverrideSlot].self, forKey: .slots)
            ?? c.decodeIfPresent([DayOverrideSlot].self, forKey: .meetings)
    }
}

struct DayOverrideSlot: Decodable {
    let period: String?
    let start: String?
    let end: String?
}

struct BellSlot: Decodable, Identifiable {
    var id: Int { slot }
    let slot: Int
    let start: String?
    let end: String?
}

struct EducationClass: Decodable, Identifiable, Hashable {
    let id: String
    let name: String?
    let teacher: String?
    let room: String?
    let period: String?
    let periods: [String: String]?
    let freePeriod: Bool?
    let detail: String?
    /// Optional Canvas gradebook URL — toolbar button only when set (or derived).
    let canvasLink: String?
    /// Course percent from the Canvas snapshot, already formatted (`94.25%`).
    let canvasScoreLabel: String?
    let files: [EducationContextFile]?
    let todos: [EducationTodo]?
    /// Todos with hiddenFromHome. Class pages merge these; home lists ignore them.
    let classOnlyTodos: [EducationTodo]?
    let dates: [EducationDate]?

    enum CodingKeys: String, CodingKey {
        case id, name, teacher, room, period, periods, freePeriod, canvasLink, canvasScoreLabel, files, todos, classOnlyTodos, dates
        case detail = "description"
    }

    func periodLetter(on dateKey: String, schedule: EducationSchedule?) -> String {
        if let periods, !periods.isEmpty {
            if let term = schedule?.trimesterName(for: dateKey),
               let letter = periods[term], !letter.isEmpty {
                return letter.uppercased()
            }
        }
        return (period ?? "").uppercased()
    }

    var isFreePeriod: Bool { freePeriod == true }

    var pageTodos: [EducationTodo] { (todos ?? []) + (classOnlyTodos ?? []) }

    /// Class gradebook. Omitted until this term's Canvas course exists.
    /// Todo and date buttons keep their own links.
    var canvasURL: URL? {
        CanvasLMS.webURL(from: canvasLink)
    }

    var descriptionText: String {
        (detail ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var scoreLabel: String {
        (canvasScoreLabel ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Schedule rows: period tag + this name ("Free Period").
    var displayName: String {
        if isFreePeriod { return "Free Period" }
        return name ?? id
    }

    /// Todos / dates / nav: distinct free periods ("Free Period C").
    var contextDisplayName: String {
        if isFreePeriod {
            if let period, !period.isEmpty {
                return "Free Period \(period.uppercased())"
            }
            return "Free Period"
        }
        return displayName
    }

    func mappingTodos(_ transform: (EducationTodo) -> EducationTodo) -> EducationClass {
        EducationClass(
            id: id,
            name: name,
            teacher: teacher,
            room: room,
            period: period,
            periods: periods,
            freePeriod: freePeriod,
            detail: detail,
            canvasLink: canvasLink,
            canvasScoreLabel: canvasScoreLabel,
            files: files,
            todos: todos?.map(transform),
            classOnlyTodos: classOnlyTodos?.map(transform),
            dates: dates
        )
    }
}

struct DebateCard: Decodable, Hashable {
    let tag: String
    let summary: String?
    let quote: String
    let source: String?
    let url: String
    let means: [String]?

    var link: URL? {
        guard let parsed = URL(string: url), parsed.scheme?.lowercased() == "https" else { return nil }
        return parsed
    }
}

struct DebateContention: Decodable, Hashable, Identifiable {
    let label: String?
    let title: String
    let chain: [String]?
    let cards: [DebateCard]?

    var id: String { "\(label ?? "")-\(title)" }
    var heading: String {
        let label = (label ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if label.isEmpty { return title }
        return "\(label). \(title)"
    }
}

struct DebateDefinition: Decodable, Hashable, Identifiable {
    let term: String
    let points: [String]?
    let cards: [DebateCard]?

    var id: String { term }
}

struct DebateFramework: Decodable, Hashable {
    let value: String?
    let criterion: String?
    let text: [String]?
    let cards: [DebateCard]?
}

struct DebateSide: Decodable, Hashable {
    let framework: DebateFramework?
    let definitions: [DebateDefinition]?
    let contentions: [DebateContention]?
    let blockfile: [DebateContention]?

    var hasBody: Bool {
        if framework?.value != nil || framework?.criterion != nil || !(framework?.text ?? []).isEmpty {
            return true
        }
        if !(framework?.cards ?? []).isEmpty { return true }
        if !(definitions ?? []).isEmpty { return true }
        if !(contentions ?? []).isEmpty { return true }
        return !(blockfile ?? []).isEmpty
    }
}

struct EducationCase: Decodable, Identifiable, Hashable {
    let id: String
    let name: String?
    let resolution: String?
    let aff: DebateSide?
    let neg: DebateSide?

    var displayName: String { name ?? id }

    func side(_ key: String) -> DebateSide? {
        key.lowercased() == "neg" ? neg : aff
    }

    var hasSpeech: Bool { aff?.hasBody == true || neg?.hasBody == true }
}

struct EducationProject: Decodable, Identifiable, Hashable {
    let id: String
    let name: String?
    let filter: String?
    let order: Int?
    let detail: String?
    let href: String?
    let files: [EducationContextFile]?
    let todos: [EducationTodo]?
    let dates: [EducationDate]?
    let cases: [EducationCase]?
    let tier: String?
    let canvasLink: String?
    let canvasScoreLabel: String?

    enum CodingKeys: String, CodingKey {
        case id, name, filter, order, files, todos, dates, href, cases, tier, canvasLink, canvasScoreLabel
        case detail = "description"
    }

    var displayName: String { name ?? id }

    /// Short label on that project's Dates filter circle. Empty means the dot. Not part of the name.
    var filterLabel: String {
        (filter ?? "").trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
    }

    var descriptionText: String {
        (detail ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var isJypePortal: Bool {
        if id.lowercased() == "jype" { return true }
        let raw = (href ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return raw == "/jype" || raw == "/jype/" || raw.hasPrefix("/jype?")
    }

    var isDebatePortal: Bool {
        if id.lowercased() == "debate" { return true }
        let raw = (href ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return raw == "/debate" || raw == "/debate/" || raw.hasPrefix("/debate?")
    }

    var canvasURL: URL? {
        if let direct = CanvasLMS.webURL(from: canvasLink) { return direct }
        for todo in todos ?? [] {
            if let url = CanvasLMS.gradebookURL(from: todo.canvasLink) { return url }
        }
        for date in dates ?? [] {
            if let url = CanvasLMS.gradebookURL(from: date.canvasLink) { return url }
        }
        return nil
    }

    var scoreLabel: String {
        (canvasScoreLabel ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func mappingTodos(_ transform: (EducationTodo) -> EducationTodo) -> EducationProject {
        EducationProject(
            id: id,
            name: name,
            filter: filter,
            order: order,
            detail: detail,
            href: href,
            files: files,
            todos: todos?.map(transform),
            dates: dates,
            cases: cases,
            tier: tier,
            canvasLink: canvasLink,
            canvasScoreLabel: canvasScoreLabel
        )
    }
}

struct EducationCanvasWork: Decodable, Hashable {
    let display: String
    let graded: Bool?

    enum CodingKeys: String, CodingKey { case display, graded }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        display = (try c.decodeIfPresent(String.self, forKey: .display) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        graded = try c.decodeIfPresent(Bool.self, forKey: .graded)
    }

    var label: String { display }
}

struct EducationCanvasComment: Decodable, Hashable, Identifiable {
    let id: Int
    let createdAt: String
    /// When the student could see it. Canvas posted_at if the teacher released it later than createdAt.
    let visibleAt: String
    let comment: String

    enum CodingKeys: String, CodingKey { case id, createdAt, visibleAt, comment }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int.self, forKey: .id)
        createdAt = (try c.decodeIfPresent(String.self, forKey: .createdAt) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        visibleAt = (try c.decodeIfPresent(String.self, forKey: .visibleAt) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        comment = (try c.decodeIfPresent(String.self, forKey: .comment) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

struct EducationTodo: Decodable, Identifiable, Hashable {
    /// Folder id under todos/ (not globally unique across classes/projects).
    let todoId: String
    let name: String?
    let title: String?
    let tag: String?
    let type: String?
    let dueDate: String?
    let dueTime: String?
    let due: String?
    var done: Bool?
    /// ISO timestamp when the todo was checked off (Completed list sorts by this).
    var completedAt: String?
    /// When the todo was added (API may fill from file birthtime when omitted in JSON).
    let createdAt: String?
    /// When true, open todo also appears in Dates. MA defaults on when omitted.
    let showInDates: Bool?
    /// When true, omitted from home TODO/Completed and the unfiltered home widget.
    let hiddenFromHome: Bool?
    /// Optional Canvas LMS assignment/page URL — toolbar button only when set.
    let canvasLink: String?
    let canvasWork: EducationCanvasWork?
    let canvasComments: [EducationCanvasComment]?
    let classId: String?
    let projectId: String?
    let detail: String?
    let notes: String?
    let files: [EducationContextFile]?
    let kind: String?
    var capsules: [EducationCapsule]?
    let citations: [EducationCitation]?
    /// A page on yanylevin.com that a tap opens in place of the text, such as the 3D briefing.
    var siteUrl: String?

    enum CodingKeys: String, CodingKey {
        case todoId = "id"
        case name, title, tag, type, dueDate, dueTime, due, done, completedAt, createdAt, showInDates, hiddenFromHome, canvasLink, canvasWork, canvasComments, classId, projectId, notes, files, kind, capsules, citations, siteUrl
        case detail = "description"
    }

    /// Globally unique across user + class + project trees.
    var id: String {
        if let projectId, !projectId.isEmpty { return "p/\(projectId)/\(todoId)" }
        if let classId, !classId.isEmpty { return "\(classId)/\(todoId)" }
        return todoId
    }

    /// Only an address on yanylevin.com counts, as on the web.
    var sitePath: String? {
        guard let siteUrl, siteUrl.range(of: "^/[A-Za-z0-9]", options: .regularExpression) != nil else { return nil }
        return siteUrl
    }

    var displayName: String { Self.stripTagPrefix(name ?? title ?? todoId) }
    var displayTag: String? {
        let key = filterTagKey
        return key == "none" ? nil : key
    }

    private static let tagPrefixRegex = try? NSRegularExpression(
        pattern: #"^(CW|HW|QA|MA)(?:\s*:\s*|\s+)"#,
        options: .caseInsensitive
    )

    /// Drop a leading CW/HW/QA/MA prefix. The tag field carries that.
    static func stripTagPrefix(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let regex = tagPrefixRegex else { return trimmed }
        let range = NSRange(trimmed.startIndex..., in: trimmed)
        let stripped = regex.stringByReplacingMatches(
            in: trimmed,
            options: [],
            range: range,
            withTemplate: ""
        ).trimmingCharacters(in: .whitespacesAndNewlines)
        return stripped.isEmpty ? trimmed : stripped
    }

    /// Website type-filter key: CW / HW / QA / MA / none.
    var filterTagKey: String {
        let raw = (tag ?? type)?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() ?? ""
        switch raw {
        case "CW", "HW", "QA", "MA": return raw
        default: return "none"
        }
    }

    /// Effective Dates visibility (MA defaults on; others default off).
    var showsInDates: Bool {
        if done == true { return false }
        if let showInDates { return showInDates }
        return filterTagKey == "MA"
    }

    /// Home lists skip these; class and project pages still show them.
    var isHiddenFromHome: Bool { hiddenFromHome == true }

    /// Normalized http(s) Canvas URL, if present.
    var canvasURL: URL? { CanvasLMS.webURL(from: canvasLink) }

    var scoreLabel: String {
        (canvasWork?.label ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var dueDateValue: String? {
        if let dueDate, !dueDate.isEmpty { return dueDate }
        // Legacy single-field due: "YYYY-MM-DD" or "YYYY-MM-DDTHH:MM"
        guard let due, !due.isEmpty else { return nil }
        return String(due.prefix(10))
    }

    var dueTimeValue: String? {
        if let dueTime, !dueTime.isEmpty { return dueTime }
        guard let due, due.count >= 16 else { return nil }
        let slice = String(due.dropFirst(11).prefix(5))
        return slice.contains(":") ? slice : nil
    }

    /// Open TODO order: earliest dueDate first (overdue included), undated last;
    /// same date → timed before date-only; same due → older createdAt above newer;
    /// final tie → id.
    var dueSortKey: String {
        let d = dueDateValue ?? "9999-99-99"
        let t = dueTimeValue ?? "99:99"
        let created = createdAt ?? ""
        return "\(d)T\(t)\t\(created)\t\(id)"
    }

    /// Builds each key once. A comparator that reads `dueSortKey` builds two per comparison.
    static func sortedByDue(_ todos: [EducationTodo]) -> [EducationTodo] {
        let keys = todos.map(\.dueSortKey)
        return todos.indices.sorted { keys[$0] < keys[$1] }.map { todos[$0] }
    }

    /// Most recently checked-off first; missing completedAt sorts last.
    var completedSortKey: String {
        completedAt ?? ""
    }

    /// Due-day blocks. The newest check-off in a day pulls that day up.
    /// Inside the day, newest check-off first.
    static func sortedCompleted(_ todos: [EducationTodo]) -> [EducationTodo] {
        let groups = Dictionary(grouping: todos) { $0.dueDateValue ?? "" }
        let blocks = groups.map { day, items -> (day: String, items: [EducationTodo], newest: String) in
            let sorted = items.sorted { $0.completedSortKey > $1.completedSortKey }
            return (day, sorted, sorted.first?.completedSortKey ?? "")
        }
        .sorted { a, b in
            if a.newest != b.newest { return a.newest > b.newest }
            if a.day.isEmpty != b.day.isEmpty { return !a.day.isEmpty }
            return a.day > b.day
        }
        return blocks.flatMap(\.items)
    }

    /// Parsed `completedAt` ISO timestamp (fractional seconds optional).
    var completedAtDate: Date? {
        guard let completedAt, !completedAt.isEmpty else { return nil }
        if let date = Self.completedAtFractional.date(from: completedAt) { return date }
        return Self.completedAtPlain.date(from: completedAt)
    }

    private static let completedAtFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private static let completedAtPlain: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()

    var isDailyBriefing: Bool {
        if kind == "dailyBriefing" { return true }
        return !(capsules ?? []).isEmpty
    }

    func withDone(_ done: Bool, completedAt: String?) -> EducationTodo {
        var copy = self
        copy.done = done
        copy.completedAt = completedAt
        return copy
    }

    func withCapsuleVote(capsuleId: String, vote: String?) -> EducationTodo {
        guard var list = capsules,
              let idx = list.firstIndex(where: { $0.id == capsuleId }) else {
            return self
        }
        list[idx].vote = vote
        var copy = self
        copy.capsules = list
        return copy
    }

    func withClassId(_ classId: String) -> EducationTodo {
        if let existing = self.classId, !existing.isEmpty { return self }
        return EducationTodo(
            todoId: todoId,
            name: name,
            title: title,
            tag: tag,
            type: type,
            dueDate: dueDate,
            dueTime: dueTime,
            due: due,
            done: done,
            completedAt: completedAt,
            createdAt: createdAt,
            showInDates: showInDates,
            hiddenFromHome: hiddenFromHome,
            canvasLink: canvasLink,
            canvasWork: canvasWork,
            canvasComments: canvasComments,
            classId: classId,
            projectId: projectId,
            detail: detail,
            notes: notes,
            files: files,
            kind: kind,
            capsules: capsules,
            citations: citations,
            siteUrl: siteUrl
        )
    }

    func withProjectId(_ projectId: String) -> EducationTodo {
        if let existing = self.projectId, !existing.isEmpty { return self }
        return EducationTodo(
            todoId: todoId,
            name: name,
            title: title,
            tag: tag,
            type: type,
            dueDate: dueDate,
            dueTime: dueTime,
            due: due,
            done: done,
            completedAt: completedAt,
            createdAt: createdAt,
            showInDates: showInDates,
            hiddenFromHome: hiddenFromHome,
            canvasLink: canvasLink,
            canvasWork: canvasWork,
            canvasComments: canvasComments,
            classId: classId,
            projectId: projectId,
            detail: detail,
            notes: notes,
            files: files,
            kind: kind,
            capsules: capsules,
            citations: citations,
            siteUrl: siteUrl
        )
    }

    /// Overall briefing sources: todo-level plus every capsule, unique by name, A–Z.
    var overallCitations: [EducationCitation] {
        let fromTodo = citations ?? []
        let fromCapsules = (capsules ?? []).flatMap(\.citations)
        return EducationCitation.uniquedSorted(fromTodo + fromCapsules)
    }
}

struct EducationCitation: Decodable, Hashable, Identifiable {
    let name: String
    let url: String?

    var id: String { "\(name.lowercased())|\(url ?? "")" }

    var displayName: String { name }

    var link: URL? {
        guard let raw = url?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty,
              let url = URL(string: raw),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https"
        else { return nil }
        return url
    }

    enum CodingKeys: String, CodingKey {
        case name, title, source, outlet, url, href
    }

    init(name: String, url: String? = nil) {
        self.name = name
        self.url = url
    }

    init(from decoder: Decoder) throws {
        if let single = try? decoder.singleValueContainer(), let raw = try? single.decode(String.self) {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.lowercased().hasPrefix("http://") || trimmed.lowercased().hasPrefix("https://"),
               let parsed = URL(string: trimmed)
            {
                let host = parsed.host?.replacingOccurrences(of: "www.", with: "") ?? trimmed
                name = host
                url = trimmed
            } else {
                name = trimmed
                url = nil
            }
            return
        }
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let named = [
            try c.decodeIfPresent(String.self, forKey: .name),
            try c.decodeIfPresent(String.self, forKey: .title),
            try c.decodeIfPresent(String.self, forKey: .source),
            try c.decodeIfPresent(String.self, forKey: .outlet),
        ]
        .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
        .first { !$0.isEmpty }
        let href = (try c.decodeIfPresent(String.self, forKey: .url)
            ?? c.decodeIfPresent(String.self, forKey: .href))?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let hrefOrNil = (href?.isEmpty == false) ? href : nil
        if let named, !named.isEmpty {
            name = named
            url = hrefOrNil
        } else if let hrefOrNil, let parsed = URL(string: hrefOrNil) {
            name = parsed.host?.replacingOccurrences(of: "www.", with: "") ?? hrefOrNil
            url = hrefOrNil
        } else {
            name = ""
            url = hrefOrNil
        }
    }

    static func uniquedSorted(_ items: [EducationCitation]) -> [EducationCitation] {
        var byKey: [String: EducationCitation] = [:]
        var order: [String] = []
        for item in items {
            let label = item.name.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !label.isEmpty else { continue }
            let key = label.lowercased()
            if let existing = byKey[key] {
                if existing.url == nil, item.url != nil {
                    byKey[key] = EducationCitation(name: existing.name, url: item.url)
                }
            } else {
                byKey[key] = EducationCitation(name: label, url: item.url)
                order.append(key)
            }
        }
        return order
            .compactMap { byKey[$0] }
            .sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }
}

/// One piece of a news story, as its writer built it. `server/briefing-text.js` says what each kind is.
struct EducationCapsulePart: Decodable, Hashable {
    struct Figure: Decodable, Hashable {
        let value: String
        let label: String?
    }

    let kind: String
    let text: String?
    let by: String?
    let items: [Figure]?
}

struct EducationCapsule: Decodable, Identifiable, Hashable {
    let id: String
    let category: String?
    let title: String?
    let body: String?
    /// Empty for a card that is plain `body`.
    let parts: [EducationCapsulePart]
    var vote: String?
    let noVote: Bool?
    let citations: [EducationCitation]

    enum CodingKeys: String, CodingKey {
        case id, category, title, body, parts, vote, noVote, citations, sources
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawId = try c.decodeIfPresent(String.self, forKey: .id)?.trimmingCharacters(in: .whitespacesAndNewlines)
        id = (rawId?.isEmpty == false) ? rawId! : UUID().uuidString
        category = try c.decodeIfPresent(String.self, forKey: .category)
        title = try c.decodeIfPresent(String.self, forKey: .title)
        body = try c.decodeIfPresent(String.self, forKey: .body)
        parts = (try? c.decodeIfPresent([EducationCapsulePart].self, forKey: .parts)) ?? []
        vote = try c.decodeIfPresent(String.self, forKey: .vote)
        noVote = try c.decodeIfPresent(Bool.self, forKey: .noVote)
        let fromCitations = (try? c.decodeIfPresent([EducationCitation].self, forKey: .citations)) ?? nil
        let fromSources = (try? c.decodeIfPresent([EducationCitation].self, forKey: .sources)) ?? nil
        citations = EducationCitation.uniquedSorted((fromCitations ?? []) + (fromSources ?? []))
    }

    var displayTitle: String {
        let t = (title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? "Untitled" : t
    }

    var displayBody: String {
        (body ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var citationsContextText: String {
        citations.map { cite in
            if let url = cite.url, !url.isEmpty {
                return "\(cite.displayName): \(url)"
            }
            return cite.displayName
        }.joined(separator: "\n")
    }

    var voteKey: String? {
        if noVote == true { return nil }
        switch (vote ?? "").lowercased() {
        case "up", "down": return (vote ?? "").lowercased()
        default: return nil
        }
    }
}

struct EducationDate: Decodable, Identifiable, Hashable {
    /// Folder id under dates/ (not globally unique across classes/projects).
    let dateId: String
    let name: String?
    let title: String?
    let date: String?
    let time: String?
    let detail: String?
    let notes: String?
    let classId: String?
    let projectId: String?
    let files: [EducationContextFile]?
    /// Optional Canvas LMS event/syllabus URL — toolbar button only when set.
    let canvasLink: String?

    enum CodingKeys: String, CodingKey {
        case dateId = "id"
        case name, title, date, time, notes, classId, projectId, files, canvasLink
        case detail = "description"
    }

    var id: String {
        if let projectId, !projectId.isEmpty { return "p/\(projectId)/\(dateId)" }
        if let classId, !classId.isEmpty { return "\(classId)/\(dateId)" }
        return dateId
    }

    var displayName: String { name ?? title ?? dateId }

    var dateSortKey: String {
        "\(date ?? "9999-99-99")T\(time ?? "99:99")"
    }

    /// Normalized http(s) Canvas URL, if present.
    var canvasURL: URL? { CanvasLMS.webURL(from: canvasLink) }

    func withClassId(_ classId: String) -> EducationDate {
        if let existing = self.classId, !existing.isEmpty { return self }
        return EducationDate(
            dateId: dateId,
            name: name,
            title: title,
            date: date,
            time: time,
            detail: detail,
            notes: notes,
            classId: classId,
            projectId: projectId,
            files: files,
            canvasLink: canvasLink
        )
    }

    func withProjectId(_ projectId: String) -> EducationDate {
        if let existing = self.projectId, !existing.isEmpty { return self }
        return EducationDate(
            dateId: dateId,
            name: name,
            title: title,
            date: date,
            time: time,
            detail: detail,
            notes: notes,
            classId: classId,
            projectId: projectId,
            files: files,
            canvasLink: canvasLink
        )
    }
}

struct TodoDoneBody: Encodable {
    let done: Bool
    let classId: String?
    let projectId: String?

    init(done: Bool, classId: String? = nil, projectId: String? = nil) {
        self.done = done
        self.classId = classId
        self.projectId = projectId
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(done, forKey: .done)
        if let classId, !classId.isEmpty {
            try c.encode(classId, forKey: .classId)
        }
        if let projectId, !projectId.isEmpty {
            try c.encode(projectId, forKey: .projectId)
        }
    }

    enum CodingKeys: String, CodingKey {
        case done, classId, projectId
    }
}

struct TodoDoneResponse: Decodable {
    let ok: Bool?
    let error: String?
}

struct CapsuleVoteBody: Encodable {
    let vote: String?
    let classId: String?
    let projectId: String?

    init(vote: String?, classId: String? = nil, projectId: String? = nil) {
        self.vote = vote
        self.classId = classId
        self.projectId = projectId
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(vote, forKey: .vote)
        if let classId, !classId.isEmpty {
            try c.encode(classId, forKey: .classId)
        }
        if let projectId, !projectId.isEmpty {
            try c.encode(projectId, forKey: .projectId)
        }
    }

    enum CodingKeys: String, CodingKey {
        case vote, classId, projectId
    }
}

struct CapsuleVoteResponse: Decodable {
    let ok: Bool?
    let error: String?
}
