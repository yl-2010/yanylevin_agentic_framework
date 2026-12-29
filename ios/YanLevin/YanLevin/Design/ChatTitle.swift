import SwiftUI

/// A saved chat title, split for display. The server puts what kind of chat it is
/// and who started it in front, such as "iMessage: " or "Teams: Alex: ". The
/// saved title keeps them, and only the drawing changes.
struct ChatTitle: Equatable {
    var modifiers: [String] = []
    var text: String

    /// `TITLE_ROLE_PREFIXES` in `server/home-chat-history.js`. The server renames
    /// the older ones before it sends a title.
    private static let roles = ["Scheduled", "Voice router", "Router", "Thread", "iMessage", "Teams", "Voice"]

    /// A title that was not named by the server, such as a draft's first line.
    init(plain: String) {
        text = plain
    }

    /// Only a known role and the chat's own starter count, so "Physics: unit 3" stays whole.
    init(saved: String, starter: String?) {
        text = saved
        if let role = Self.roles.first(where: { saved.hasPrefix("\($0): ") }) {
            take(role)
        }
        let name = (starter ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !name.isEmpty, text.range(of: "\(name): ", options: [.anchored, .caseInsensitive]) != nil {
            take(name)
        }
    }

    private mutating func take(_ modifier: String) {
        let rest = text.dropFirst(modifier.count + 2).trimmingCharacters(in: .whitespaces)
        guard !rest.isEmpty else { return }
        modifiers.append(String(text.prefix(modifier.count)))
        text = rest
    }

    /// One line of text. What follows the modifiers takes the font and color around it.
    func styled(modifierFont: Font, color: Color) -> Text {
        guard !modifiers.isEmpty else { return Text(verbatim: text) }
        var lead = AttributedString(modifiers.joined(separator: " "))
        lead.font = modifierFont
        lead.foregroundColor = color
        return Text(lead + AttributedString(" \(text)"))
    }
}
