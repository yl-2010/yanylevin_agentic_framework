import SwiftUI

/// One small box for each subagent, over the main agent's big box. The big box is there
/// only while the main agent itself runs. A subagent that ended is gray and still.
/// Labels are spoken only.
struct ChatWorkingRow: View, Equatable {
    /// Nil while the main agent waits.
    let mainLabel: String?
    let subagents: [SubagentBoxItem]
    let pagePadding: CGFloat
    var onOpen: (SubagentRef) -> Void = { _ in }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    static let mainSide: CGFloat = 88
    static let subagentSide: CGFloat = 44
    private static let gap: CGFloat = 6

    static func == (a: Self, b: Self) -> Bool {
        a.mainLabel == b.mainLabel && a.subagents == b.subagents && a.pagePadding == b.pagePadding
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Self.gap) {
            if !subagents.isEmpty {
                ScrollView(.horizontal) {
                    HStack(spacing: Self.gap) {
                        ForEach(subagents) { item in
                            SubagentBox(item: item) { onOpen(item.ref) }
                                .transition(boxTransition)
                        }
                    }
                    .chatHistorySwipeBlock()
                    .padding(.horizontal, pagePadding)
                }
                .scrollIndicators(.hidden)
                .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
                .scrollClipDisabled()
                .padding(.horizontal, -pagePadding)
                .frame(height: Self.subagentSide)
                .transition(boxTransition)
            }
            if let mainLabel {
                YLTintedOrb(size: 70)
                    .frame(width: Self.mainSide, height: Self.mainSide)
                    .contentShape(RoundedRectangle(cornerRadius: 26, style: .continuous))
                    .ylGlassRounded(cornerRadius: 26, interactive: true, clear: true)
                    .chatHistorySwipeBlock()
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(mainLabel)
                    .transition(boxTransition)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .transition(boxTransition)
    }

    private var boxTransition: AnyTransition {
        guard !reduceMotion else { return .opacity }
        return .asymmetric(insertion: .opacity.combined(with: .move(edge: .bottom)), removal: .opacity)
    }
}

private struct SubagentBox: View {
    let item: SubagentBoxItem
    let open: () -> Void

    @Environment(\.colorScheme) private var colorScheme

    private var working: Bool { item.phase == .working }

    var body: some View {
        Button {
            YLHaptics.medium()
            open()
        } label: {
            // A still orb has no clock, so a gray box costs nothing after it is drawn.
            YLTintedOrb(size: 35, moving: working, compact: true, tint: working ? nil : YLTheme.muted(colorScheme))
                .frame(width: ChatWorkingRow.subagentSide, height: ChatWorkingRow.subagentSide)
                .contentShape(RoundedRectangle(cornerRadius: 13, style: .continuous))
                .ylGlassRounded(cornerRadius: 13, interactive: true, clear: true)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(item.ref.title)
        .accessibilityValue(item.detail)
        .accessibilityHint("Opens the subagent")
    }
}
