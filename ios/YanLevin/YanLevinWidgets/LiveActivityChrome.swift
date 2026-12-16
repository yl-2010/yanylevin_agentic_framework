import SwiftUI

/// Shared Live Activity chrome. The lock screen uses the system clear glass.
enum LiveActivityChrome {
    /// Dynamic Island expanded corner radius is 44pt. Keep content inside that curve.
    static let islandBottomPad: CGFloat = 16
    static let islandSidePad: CGFloat = 16
    static let islandEarPad: CGFloat = 20
    static let islandCompactLeadingPad: CGFloat = 8
    static let lockScreenPad: CGFloat = 14
}

/// Live Activity colors only. App `YLTheme` stays as-is.
enum LiveActivityPalette {
    static let mark = Color.white

    private static let darkAccent = BrandPalette.personalLiveActivityDark

    /// Dusty version of the agent accent.
    static let orange = BrandPalette.agentLiveActivity

    /// Island is always a black pill.
    static let islandAccent = darkAccent
    static let islandFg = Color.white
    static let islandMuted = Color.white.opacity(0.58)
}

struct LiveActivityYLMark: View {
    var size: CGFloat = 18
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        Image("YLMark")
            .renderingMode(.template)
            .resizable()
            .scaledToFit()
            .frame(width: size, height: size)
            .foregroundStyle(LiveActivityPalette.mark)
            .shadow(
                color: Color.black.opacity(colorScheme == .light ? 0.35 : 0),
                radius: 1.2,
                y: 0.4
            )
            .accessibilityHidden(true)
    }
}

struct LiveActivityElapsed: View {
    let start: Date
    var compact: Bool = false
    var color: Color = LiveActivityPalette.orange

    var body: some View {
        Text(
            timerInterval: start...start.addingTimeInterval(99 * 60),
            countsDown: false,
            showsHours: false
        )
        .font(compact ? .caption2.monospacedDigit().weight(.bold) : .caption.monospacedDigit().weight(.semibold))
        .foregroundStyle(color)
        .lineLimit(1)
        .minimumScaleFactor(0.7)
        .multilineTextAlignment(.trailing)
        .monospacedDigit()
        .frame(width: compact ? 40 : 48, alignment: .trailing)
    }
}

struct LiveActivityWorkingLabel: View {
    let label: String
    var startedAt: Date? = nil
    var color: Color = LiveActivityPalette.orange

    var body: some View {
        HStack(spacing: 4) {
            Text(Self.stem(label))
            if let startedAt {
                LiveActivityElapsed(start: startedAt, compact: true, color: color)
            }
        }
        .font(.caption2.weight(.semibold))
        .foregroundStyle(color)
        .lineLimit(1)
        .minimumScaleFactor(0.7)
    }

    static func stem(_ raw: String) -> String {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.hasSuffix("...") {
            s.removeLast(3)
        } else if s.hasSuffix("…") {
            s.removeLast()
        }
        while s.hasSuffix(".") { s.removeLast() }
        return s.trimmingCharacters(in: .whitespaces)
    }
}

extension View {
    func liveActivityLockScreenChrome() -> some View {
        modifier(LiveActivityLockScreenChrome())
    }

    /// Clear tint reveals the iOS 26 glass. Earlier systems keep the standard material.
    /// Apply this outside `widgetURL`. A tint inside that wrapper never reaches the card.
    @ViewBuilder
    func liveActivityRootChrome() -> some View {
        if #available(iOS 26, *) {
            activityBackgroundTint(.clear)
                .activitySystemActionForegroundColor(.primary)
        } else {
            activityBackgroundTint(nil)
                .activitySystemActionForegroundColor(.primary)
        }
    }
}

private struct LiveActivityLockScreenChrome: ViewModifier {
    func body(content: Content) -> some View {
        content.foregroundStyle(.primary)
    }
}
