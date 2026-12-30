import SwiftUI
import XCTest
@testable import YanLevin

/// The rendering helpers were rewritten for speed. These hold them to the old output.
final class RenderingTests: XCTestCase {
    private let samples: [String] = [
        "",
        "Plain text only.",
        "**bold** then *italic*, ***both***, __under__, ~~gone~~, H~2~O and x^2^.",
        "Unclosed **bold and *italic and `code and ~~strike",
        "a ** b * c _ d __ e ~ f ^ g [ h ] ( i )",
        "`code **not bold**` and `` empty",
        "[link](https://example.com/a?b=c) and [bad](javascript:x) and [rel](/home) [x]",
        "see https://example.com/path, then http://example.org. Done http",
        "note[^1] again[^2] and [^1] missing[^9] and [^1](x)",
        "emoji 👩‍👩‍👧 **👍🏽 bold** é e\u{301} *️⃣ keycap 日本語 *斜体*",
        "nested **bold with *italic* and `code` and [link](https://example.com)** end",
        "****",
        "line one\r\nline **two**\nline three",
        "~~strike **bold** text~~ hhhh https https:// h",
        "Costs $5 and $10, not math. $x + y$ is math.",
    ]

    func testInlineMatchesTheOldOutput() {
        for sample in samples + [samples.joined(separator: " ")] {
            let ids: Set<String> = ["1", "2"]
            let newNotes = YLMarkdown.NoteContext(ids: ids, order: [])
            let oldNotes = YLMarkdown.NoteContext(ids: ids, order: [])
            let new = YLMarkdown.inline(sample, fg: .primary, accent: .teal, font: .body, notes: newNotes)
            let old = OldMarkdown.inline(sample, fg: .primary, accent: .teal, font: .body, notes: oldNotes)
            XCTAssertEqual(new, old, sample)
            XCTAssertEqual(newNotes.order, oldNotes.order, sample)
        }
    }

    func testMathDetectionMatchesTheOldRules() {
        let extra = [
            "$$a$$", "\\[a\\]", "\\(a\\)", "```math\nx\n```", "```latex\nx\n```", "```swift\nlet a = $0\n```",
            "`$x$`", "$ x $", "$x$5", "5$x$", "$x$ `$`", "C:\\path", "$a\nb$",
        ]
        for sample in samples + extra {
            for _ in 0..<2 {
                XCTAssertEqual(YLMarkdown.containsMath(sample), OldMarkdown.containsMath(sample), sample)
            }
        }
    }

    func testTheTitleLabelPutsTheNameFirst() {
        func split(_ title: String, _ starter: String? = nil) -> [String?] {
            let t = ChatTitle(saved: title, starter: starter)
            return [t.label, t.text]
        }
        XCTAssertEqual(split("Teams: Alex: Rules: part 2", "Alex"), ["Alex Teams", "Rules: part 2"])
        XCTAssertEqual(split("Alex: Teams: Rules: part 2", "Alex"), ["Alex Teams", "Rules: part 2"])
        XCTAssertEqual(split("Voice router: Alex: Rules", " alex "), ["Alex Voice router", "Rules"])
        XCTAssertEqual(split("Alex: Scheduled: Rules", "Alex"), ["Alex Scheduled", "Rules"])
        XCTAssertEqual(split("iMessage: Cafe hunt", "Alex"), ["iMessage", "Cafe hunt"])
        XCTAssertEqual(split("Voice router: Cafe hunt"), ["Voice router", "Cafe hunt"])
        XCTAssertEqual(split("Alex: Rules", "alex"), ["Alex", "Rules"])
        // One kind, and no name but the starter's.
        XCTAssertEqual(split("Teams: Voice: Rules"), ["Teams", "Voice: Rules"])
        XCTAssertEqual(split("Teams: Alex: Voice: Rules", "Alex"), ["Alex Teams", "Voice: Rules"])
        XCTAssertEqual(split("Teams: Alex: Rules"), ["Teams", "Alex: Rules"])
        XCTAssertEqual(split("Teams: Alex: Rules", "Jordan"), ["Teams", "Alex: Rules"])
        XCTAssertEqual(split("Alex: Teams: Rules"), [nil, "Alex: Teams: Rules"])
        for whole in [
            "Physics: unit 3 review", "Fictional Poem: Truths About Comfort", "Teams meeting: notes",
            "imessage: lower", "iMessage:", "Alexander: x", "",
        ] {
            XCTAssertEqual(split(whole, "Alex"), [nil, whole])
        }
        XCTAssertEqual(split("Teams: Alex: ", "Alex"), ["Teams", "Alex:"])
        XCTAssertEqual(split("Alex: Teams: ", "Alex"), ["Alex", "Teams:"])
        XCTAssertNil(ChatTitle(plain: "iMessage: draft words").label)
        XCTAssertEqual(ChatTitle(saved: "Teams: Alex: Rules", starter: "Alex").spoken, "Alex Teams, Rules")
        XCTAssertEqual(ChatTitle(saved: "Physics: unit 3", starter: "Alex").spoken, "Physics: unit 3")
    }

    func testChatRowsReadTheStarter() throws {
        func row(_ json: String) throws -> AgentChatListItem {
            try JSONDecoder().decode(AgentChatListItem.self, from: Data(json.utf8))
        }
        let named = try row(#"{"sessionId":"a","updated":"","title":"Teams: Alex: Rules","starter":"Alex"}"#)
        XCTAssertEqual(named.chatTitle.label, "Alex Teams")
        XCTAssertEqual(named.displayTitle, "Teams: Alex: Rules")
        let untitled = try row(#"{"sessionId":"a","updated":"","preview":"Teams: my words"}"#)
        XCTAssertEqual(untitled.chatTitle, ChatTitle(plain: "Teams: my words"))
    }

    /// The saved list and a live change both have to keep the name.
    func testTheStarterSurvivesTheSavedListAndEvents() throws {
        func reply(_ json: String) throws -> ChatListReply { try XCTUnwrap(ChatListReply.event(json)) }
        let first = try reply(
            #"{"cursor":"e.1","chats":[{"sessionId":"a","updated":"1","title":"Teams: Alex: Rules","starter":"Alex"}]}"#
        )
        let list = try XCTUnwrap(ChatListCopy.after(first, on: nil))
        let saved = try JSONDecoder().decode(ChatListCopy.self, from: JSONEncoder().encode(list))
        XCTAssertEqual(saved.rows.map(\.chatTitle.label), ["Alex Teams"])
        let event = try reply(
            #"{"cursor":"e.2","base":"e.1","snapshot":false,"chats":[{"sessionId":"b","updated":"2","title":"Teams: Jordan: Lunch","starter":"Jordan"}]}"#
        )
        let next = try XCTUnwrap(ChatListCopy.after(event, on: saved))
        XCTAssertEqual(next.rows.map(\.chatTitle.label), ["Jordan Teams", "Alex Teams"])

        let running = AgentActivityRow(
            sessionId: "a", title: "Teams: Alex: Rules", workingLabel: "", startedAt: Date(), starter: "Alex"
        )
        let shown = try JSONDecoder().decode(AgentActivityRow.self, from: JSONEncoder().encode(running))
        XCTAssertEqual(shown.starter, "Alex")
    }

    func testFileTagsStillSplit() {
        let fence = "Look\n```chat-files\n[{\"name\":\"a.png\",\"mimeType\":\"image/png\"}]\n```"
        XCTAssertEqual(ChatFileTag.split(fence).text, "Look")
        XCTAssertEqual(ChatFileTag.split(fence).files.map(\.name), ["a.png"])
        let legacy = "Look\n[2 files: a.png, b.pdf]\n \u{2028}"
        XCTAssertEqual(ChatFileTag.split(legacy).text, "Look")
        XCTAssertEqual(ChatFileTag.split(legacy).files.map(\.name), ["a.png", "b.pdf"])
        XCTAssertEqual(ChatFileTag.split("[1 file: a.png]").files.map(\.name), ["a.png"])
        XCTAssertEqual(ChatFileTag.split("a list [1, 2]").text, "a list [1, 2]")
        XCTAssertEqual(ChatFileTag.split("[2 files: a, b] later").files.count, 0)
    }

    func testDueSortMatchesTheComparator() throws {
        let todos = try (0..<400).map { i -> EducationTodo in
            let due = i % 7 == 0 ? "" : ",\"dueDate\":\"2026-12-\(String(format: "%02d", 1 + (i * 13) % 28))\""
            let time = i % 3 == 0 ? ",\"dueTime\":\"\(10 + i % 9):30\"" : ""
            return try JSONDecoder().decode(
                EducationTodo.self,
                from: Data("{\"id\":\"t\(i)\",\"name\":\"HW: Task \(i)\"\(due)\(time)}".utf8)
            )
        }
        let clock = ContinuousClock()
        var byKey: [EducationTodo] = []
        var byComparator: [EducationTodo] = []
        let new = clock.measure { byKey = EducationTodo.sortedByDue(todos) }
        let old = clock.measure { byComparator = todos.sorted { $0.dueSortKey < $1.dueSortKey } }
        print("RENDER due sort of \(todos.count) old \(old) new \(new)")
        XCTAssertEqual(byKey.map(\.id), byComparator.map(\.id))
        XCTAssertEqual(todos[3].displayName, "Task 3")
    }

    func testCommentWindowNeedsTheCalendarOnlyBetweenTheLimits() {
        let now = Date(timeIntervalSince1970: 1_790_000_000)
        for hours in stride(from: 0.0, through: 72.0, by: 0.5) {
            XCTAssertEqual(
                EducationScheduleHelper.homeCommentIsFresh(
                    postedAt: now.addingTimeInterval(-hours * 3600), schedule: nil, now: now
                ),
                hours < 48
            )
        }
    }

    func testHistoryMemoFollowsItsLists() throws {
        let memo = ChatHistoryMemo()
        let now = Date()
        func chat(_ id: String) throws -> AgentChatListItem {
            let stamp = ISO8601DateFormatter().string(from: now)
            return try JSONDecoder().decode(
                AgentChatListItem.self,
                from: Data("{\"sessionId\":\"\(id)\",\"title\":\"\(id)\",\"updated\":\"\(stamp)\"}".utf8)
            )
        }
        let one = try [chat("a")]
        XCTAssertEqual(memo.sections(chats: one, drafts: [], pending: [], now: now).flatMap(\.entries).count, 1)
        let two = try [chat("a"), chat("b")]
        XCTAssertEqual(memo.sections(chats: two, drafts: [], pending: [], now: now).flatMap(\.entries).count, 2)
        XCTAssertEqual(
            memo.sections(chats: two, drafts: [], pending: [], now: now),
            ChatHistoryGrouping.sections(
                from: ChatHistoryGrouping.entries(chats: two, drafts: [], pending: []), now: now
            )
        )
    }

    /// Prints old and new times for one long reply. It fails only if the new code is slower.
    func testInlineIsFaster() {
        let text = String(repeating: "Some plain words with **bold** and `code` and a [link](https://example.com). ", count: 25)
        let notes = YLMarkdown.NoteContext()
        let clock = ContinuousClock()
        let old = clock.measure {
            for _ in 0..<20 { _ = OldMarkdown.inline(text, fg: .primary, accent: .teal, font: .body, notes: notes) }
        }
        let new = clock.measure {
            for _ in 0..<20 { _ = YLMarkdown.inline(text, fg: .primary, accent: .teal, font: .body, notes: notes) }
        }
        let oldMath = clock.measure { for _ in 0..<200 { _ = OldMarkdown.containsMath(text) } }
        let newMath = clock.measure { for _ in 0..<200 { _ = YLMarkdown.containsMath(text) } }
        print("RENDER inline old \(old / 20) new \(new / 20), math check old \(oldMath / 200) new \(newMath / 200)")
        XCTAssertLessThan(new, old)
        XCTAssertLessThan(newMath, oldMath)
    }
}

/// The code before the rewrite, unchanged.
private enum OldMarkdown {
    typealias NoteContext = YLMarkdown.NoteContext
    static func safeURL(_ raw: String) -> URL? { YLMarkdown.safeURL(raw) }

    static func inline(
        _ raw: String,
        fg: Color,
        accent: Color,
        font: Font,
        notes: NoteContext
    ) -> AttributedString {
        var result = AttributedString()
        var i = raw.startIndex

        func appendText(_ s: String) {
            guard !s.isEmpty else { return }
            result.append(plain(s, font: font, color: fg))
        }

        while i < raw.endIndex {
            let rest = raw[i...]

            if rest.hasPrefix("`") {
                let after = raw.index(after: i)
                if after < raw.endIndex, let end = raw[after...].firstIndex(of: "`") {
                    let code = String(raw[after..<end])
                    var run = AttributedString(code)
                    run.font = font.monospaced()
                    run.foregroundColor = fg
                    run.backgroundColor = fg.opacity(0.08)
                    result.append(run)
                    i = raw.index(after: end)
                    continue
                }
            }

            if rest.hasPrefix("***"),
               let end = findClose(raw, from: raw.index(i, offsetBy: 3), mark: "***")
            {
                let inner = String(raw[raw.index(i, offsetBy: 3)..<end])
                result.append(inline(inner, fg: fg, accent: accent, font: font.bold().italic(), notes: notes))
                i = raw.index(end, offsetBy: 3)
                continue
            }

            if rest.hasPrefix("**"),
               let end = findClose(raw, from: raw.index(i, offsetBy: 2), mark: "**")
            {
                let inner = String(raw[raw.index(i, offsetBy: 2)..<end])
                result.append(inline(inner, fg: fg, accent: accent, font: font.weight(.bold), notes: notes))
                i = raw.index(end, offsetBy: 2)
                continue
            }

            if rest.hasPrefix("__"),
               let end = findClose(raw, from: raw.index(i, offsetBy: 2), mark: "__")
            {
                let inner = String(raw[raw.index(i, offsetBy: 2)..<end])
                result.append(inline(inner, fg: fg, accent: accent, font: font.weight(.bold), notes: notes))
                i = raw.index(end, offsetBy: 2)
                continue
            }

            if rest.hasPrefix("~~"),
               let end = findClose(raw, from: raw.index(i, offsetBy: 2), mark: "~~")
            {
                let inner = String(raw[raw.index(i, offsetBy: 2)..<end])
                var run = inline(inner, fg: fg, accent: accent, font: font, notes: notes)
                run.inlinePresentationIntent = .strikethrough
                run.strikethroughStyle = .single
                result.append(run)
                i = raw.index(end, offsetBy: 2)
                continue
            }

            if rest.hasPrefix("*"),
               !rest.hasPrefix("**"),
               let end = findClose(raw, from: raw.index(after: i), mark: "*")
            {
                let inner = String(raw[raw.index(after: i)..<end])
                result.append(inline(inner, fg: fg, accent: accent, font: font.italic(), notes: notes))
                i = raw.index(after: end)
                continue
            }

            if rest.hasPrefix("~"),
               !rest.hasPrefix("~~"),
               let end = findClose(raw, from: raw.index(after: i), mark: "~"),
               end != raw.index(after: i)
            {
                let inner = String(raw[raw.index(after: i)..<end])
                var run = inline(inner, fg: fg, accent: accent, font: .caption2, notes: notes)
                run.baselineOffset = -3
                result.append(run)
                i = raw.index(after: end)
                continue
            }

            if rest.hasPrefix("^"),
               let end = findClose(raw, from: raw.index(after: i), mark: "^"),
               end != raw.index(after: i)
            {
                let inner = String(raw[raw.index(after: i)..<end])
                var run = inline(inner, fg: fg, accent: accent, font: .caption2, notes: notes)
                run.baselineOffset = 6
                result.append(run)
                i = raw.index(after: end)
                continue
            }

            if rest.hasPrefix("[^"),
               let close = raw[raw.index(i, offsetBy: 2)...].firstIndex(of: "]")
            {
                let id = String(raw[raw.index(i, offsetBy: 2)..<close])
                let after = raw.index(after: close)
                if after >= raw.endIndex || raw[after] != "(" {
                    if let num = notes.number(for: id) {
                        var run = AttributedString("\(num)")
                        run.font = .caption2.weight(.semibold)
                        run.foregroundColor = accent
                        run.baselineOffset = 6
                        result.append(run)
                        i = after
                        continue
                    }
                }
            }

            if rest.hasPrefix("["), let link = parseLink(raw, from: i) {
                var run = inline(link.label, fg: accent, accent: accent, font: font, notes: notes)
                run.link = link.url
                run.underlineStyle = .single
                result.append(run)
                i = link.end
                continue
            }

            if rest.hasPrefix("http://") || rest.hasPrefix("https://"),
               let match = rest.firstMatch(of: /^https?:\/\/[^\s<>\]"'`]+/)
            {
                var urlStr = String(match.output)
                while let last = urlStr.last, ".,;:!?".contains(last) {
                    urlStr.removeLast()
                }
                if let url = safeURL(urlStr) {
                    var run = AttributedString(urlStr)
                    run.font = font
                    run.foregroundColor = accent
                    run.link = url
                    run.underlineStyle = .single
                    result.append(run)
                    i = raw.index(i, offsetBy: urlStr.count)
                    continue
                }
            }

            appendText(String(raw[i]))
            i = raw.index(after: i)
        }

        return result
    }

    private static func findClose(_ raw: String, from: String.Index, mark: String) -> String.Index? {
        var i = from
        while i < raw.endIndex {
            if raw[i...].hasPrefix(mark) { return i }
            i = raw.index(after: i)
        }
        return nil
    }

    private static func parseLink(_ raw: String, from: String.Index) -> (label: String, url: URL, end: String.Index)? {
        guard raw[from] == "[" else { return nil }
        guard let closeLabel = raw[raw.index(after: from)...].firstIndex(of: "]") else { return nil }
        let afterLabel = raw.index(after: closeLabel)
        guard afterLabel < raw.endIndex, raw[afterLabel] == "(" else { return nil }
        guard let closeUrl = raw[raw.index(after: afterLabel)...].firstIndex(of: ")") else { return nil }
        let label = String(raw[raw.index(after: from)..<closeLabel])
        var urlRaw = String(raw[raw.index(after: afterLabel)..<closeUrl])
        if let space = urlRaw.firstIndex(of: " ") {
            urlRaw = String(urlRaw[..<space])
        }
        guard let url = safeURL(urlRaw) else { return nil }
        return (label, url, raw.index(after: closeUrl))
    }

    static func containsMath(_ source: String) -> Bool {
        var s = source.replacingOccurrences(of: "\r\n", with: "\n")
        if s.range(
            of: #"```(?:math|latex|tex|katex)\b"#,
            options: [.regularExpression, .caseInsensitive]
        ) != nil {
            return true
        }
        if let fence = try? NSRegularExpression(pattern: "```[\\s\\S]*?```") {
            s = fence.stringByReplacingMatches(
                in: s,
                range: NSRange(s.startIndex..., in: s),
                withTemplate: " "
            )
        }
        if let code = try? NSRegularExpression(pattern: "`[^`]+`") {
            s = code.stringByReplacingMatches(
                in: s,
                range: NSRange(s.startIndex..., in: s),
                withTemplate: " "
            )
        }
        if s.range(of: #"\$\$[\s\S]+?\$\$"#, options: .regularExpression) != nil {
            return true
        }
        if s.range(of: #"\\\[[\s\S]+?\\\]"#, options: .regularExpression) != nil {
            return true
        }
        if s.range(of: #"\\\([\s\S]+?\\\)"#, options: .regularExpression) != nil {
            return true
        }
        guard let inline = try? NSRegularExpression(
            pattern: #"(^|[^$0-9])\$([^$\n]+?)\$(?![$0-9])"#,
            options: .anchorsMatchLines
        ) else { return false }
        let ns = s as NSString
        let matches = inline.matches(in: s, range: NSRange(location: 0, length: ns.length))
        for match in matches where match.numberOfRanges >= 3 {
            let inner = ns.substring(with: match.range(at: 2))
            if inner.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { continue }
            if inner.first?.isWhitespace == true || inner.last?.isWhitespace == true { continue }
            return true
        }
        return false
    }

    static func plain(_ text: String, font: Font, color: Color) -> AttributedString {
        var run = AttributedString(text)
        run.font = font
        run.foregroundColor = color
        return run
    }
}

/// The glow around the screen edge, as it is drawn.
@MainActor
final class BorderBeamTests: XCTestCase {
    private final class Switch: ObservableObject { @Published var on = true }
    private struct Host: View {
        @ObservedObject var beam: Switch
        var body: some View { Color.black.ylBorderBeam(cornerRadius: 20, active: beam.on, lineWidth: 4) }
    }

    private let beam = Switch()
    private var window: UIWindow!

    override func setUp() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        window = UIWindow(windowScene: scene)
        window.windowLevel = .alert
        window.frame = CGRect(x: 0, y: 0, width: 200, height: 200)
        window.rootViewController = UIHostingController(rootView: Host(beam: beam).ignoresSafeArea())
        window.isHidden = false
        try await wait(0.3)
    }

    override func tearDown() async throws {
        window.isHidden = true
        window = nil
    }

    private func wait(_ seconds: Double) async throws { try await Task.sleep(for: .seconds(seconds)) }

    /// Anything brighter than the black behind the beam.
    private var isLit: Bool {
        let side = 200
        var pixels = [UInt8](repeating: 0, count: side * side * 4)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let image = UIGraphicsImageRenderer(bounds: window.bounds, format: format).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: false)
        }
        CGContext(
            data: &pixels, width: side, height: side, bitsPerComponent: 8, bytesPerRow: side * 4,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
        )?.draw(image.cgImage!, in: window.bounds)
        return stride(from: 0, to: pixels.count, by: 4).contains { pixels[$0] > 60 || pixels[$0 + 1] > 60 || pixels[$0 + 2] > 60 }
    }

    /// From one working chat to another. The second one answers before the glow of
    /// the first has faded out.
    func testABeamThatComesBackDuringItsFadeStaysOn() async throws {
        XCTAssertTrue(isLit)
        for _ in 0..<3 {
            beam.on = false
            try await wait(0.15)
            beam.on = true
            try await wait(1)
            XCTAssertTrue(isLit, "the old fade-out took the new beam away")
        }
        beam.on = false
        try await wait(0.15)
        beam.on = true
        try await wait(0.1)
        beam.on = false
        try await wait(1)
        XCTAssertFalse(isLit)
    }
}
