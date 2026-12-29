import SwiftUI

/// A saved chat title, split for display. The server puts what kind of chat it is
/// and the person it is about in front, such as "iMessage: " or "Teams: Alex: ". The
/// saved title keeps them, and only the drawing changes. It puts the name first.
struct ChatTitle: Equatable {
    private(set) var name: String?
    private(set) var kind: String?
    private(set) var text: String

    /// "Alex Teams". Nil for a title that has neither.
    var label: String? {
        let parts = [name, kind].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " ")
    }

    /// The whole title in the order it is drawn, for VoiceOver.
    var spoken: String { label.map { "\($0), \(text)" } ?? text }

    /// `TITLE_ROLE_PREFIXES` in `server/home-chat-history.js`. The server renames
    /// the older ones before it sends a title.
    private static let kinds = ["Scheduled", "Voice router", "Router", "Thread", "iMessage", "Teams", "Voice"]

    /// A title that was not named by the server, such as a draft's first line.
    init(plain: String) {
        text = plain
    }

    /// One known kind and the chat's own starter, in either order. Nothing else counts,
    /// so "Physics: unit 3" stays whole.
    init(saved: String, starter: String?) {
        text = saved
        kind = takeKind()
        let starter = (starter ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !starter.isEmpty, text.range(of: "\(starter): ", options: [.anchored, .caseInsensitive]) != nil {
            name = take(starter)
        }
        if kind == nil, name != nil { kind = takeKind() }
    }

    private mutating func takeKind() -> String? {
        Self.kinds.first { text.hasPrefix("\($0): ") }.flatMap { take($0) }
    }

    /// Nil when nothing would be left of the title.
    private mutating func take(_ modifier: String) -> String? {
        let rest = text.dropFirst(modifier.count + 2).trimmingCharacters(in: .whitespaces)
        guard !rest.isEmpty else { return nil }
        defer { text = rest }
        return String(text.prefix(modifier.count))
    }

    /// One line of text. What follows the label takes the font and color around it.
    func styled(labelFont: Font, color: Color) -> Text {
        guard let label else { return Text(verbatim: text) }
        var lead = AttributedString(label)
        lead.font = labelFont
        lead.foregroundColor = color
        return Text(lead + AttributedString(" \(text)"))
    }
}
