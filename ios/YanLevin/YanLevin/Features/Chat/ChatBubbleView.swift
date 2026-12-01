import SwiftUI
import UIKit

struct ChatBubbleView: View, Equatable {
    let msg: ChatMessage
    let usesEducation: Bool
    let isWide: Bool
    let chatPagePadding: CGFloat
    let showCopyMenu: Bool
    let copyMenuBelow: Bool
    let colorScheme: ColorScheme
    var palette: YLPalette = .standard
    var reportsBubbleFrame: Bool = false
    var onShowCopyMenu: () -> Void
    var onDismissCopyMenu: () -> Void
    var onInterruptQueued: () -> Void = {}
    var onOpenFile: (ChatMessageFile) -> Void = { _ in }
    var onBubbleFrame: ((CGRect) -> Void)?
    @State private var interruptArmed = false

    private var canQueueInterrupt: Bool {
        usesEducation && msg.role == "user" && msg.queued
    }

    /// Arms at one second (scale, haptic). Does not send until release.
    private var queueArmGesture: some Gesture {
        LongPressGesture(minimumDuration: InterruptHold.seconds, maximumDistance: 12)
            .onEnded { _ in
                guard canQueueInterrupt else { return }
                interruptArmed = true
                YLHaptics.medium()
                onDismissCopyMenu()
            }
    }

    /// The drag starts only after the one second press, so scrolling still wins
    /// before that. Releasing then promotes the queued turn.
    private var queueReleaseGesture: some Gesture {
        LongPressGesture(minimumDuration: InterruptHold.seconds, maximumDistance: 12)
            .sequenced(before: DragGesture(minimumDistance: 0))
            .onEnded { value in
                guard case .second(true, _) = value, canQueueInterrupt else {
                    interruptArmed = false
                    return
                }
                interruptArmed = false
                YLHaptics.interrupt()
                onInterruptQueued()
            }
    }

    static func == (lhs: ChatBubbleView, rhs: ChatBubbleView) -> Bool {
        lhs.msg == rhs.msg
            && lhs.usesEducation == rhs.usesEducation
            && lhs.isWide == rhs.isWide
            && lhs.chatPagePadding == rhs.chatPagePadding
            && lhs.showCopyMenu == rhs.showCopyMenu
            && lhs.copyMenuBelow == rhs.copyMenuBelow
            && lhs.colorScheme == rhs.colorScheme
            && lhs.palette == rhs.palette
            && lhs.reportsBubbleFrame == rhs.reportsBubbleFrame
    }

    var body: some View {
        let fromMe = msg.role == "user" && !msg.isAgentMail
        let wash = (colorScheme == .dark ? 0.26 : 0.16)
        let bubbleTint: Color? = fromMe
            ? YLTheme.chatSend(colorScheme, palette: palette).opacity(wash)
            : (msg.isAgentMail ? YLTheme.accent(colorScheme, palette: palette).opacity(wash) : nil)
        let bubbleText = msg.bubbleText
        let copyable = !bubbleText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let sentFiles = msg.role == "user" ? msg.displayFiles : []
        let showWidgets = usesEducation && msg.role != "user" && !msg.widgets.isEmpty
        return VStack(alignment: fromMe ? .trailing : .leading, spacing: sentFiles.isEmpty ? 0 : 8) {
            if !sentFiles.isEmpty {
                TrailingFileWrap(spacing: 8) {
                    ForEach(Array(sentFiles.enumerated()), id: \.offset) { _, file in
                        ChatAttachmentTile(name: file.name, opensOnTap: true) {
                            onOpenFile(file)
                        }
                    }
                }
                .chatHistorySwipeBlock()
            }
            if copyable {
            HStack {
                if fromMe { Spacer(minLength: isWide ? 120 : 40) }
                if copyable {
                    Group {
                        if usesEducation && !fromMe {
                            YLMarkdownText(source: bubbleText, scheme: colorScheme, palette: palette)
                                .equatable()
                        } else {
                            Text(bubbleText)
                                .foregroundStyle(YLTheme.fg(colorScheme))
                        }
                    }
                    .padding(12)
                    .contentShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
                    .ylGlassRounded(
                        cornerRadius: 22,
                        tint: bubbleTint,
                        interactive: true
                    )
                    .chatHistorySwipeBlock()
                    .background {
                        if reportsBubbleFrame {
                            Color.clear
                                .onGeometryChange(for: CGRect.self) { proxy in
                                    proxy.frame(in: .global)
                                } action: { frame in
                                    onBubbleFrame?(frame)
                                }
                        }
                    }
                    .opacity((msg.queued || msg.pending) && !interruptArmed ? 0.42 : 1)
                    .scaleEffect(interruptArmed ? 1.04 : 1)
                    .animation(.spring(response: 0.28, dampingFraction: 0.72), value: interruptArmed)
                    .overlay {
                        if showCopyMenu {
                            Color.clear
                                .contentShape(Rectangle())
                                .onTapGesture { onDismissCopyMenu() }
                        }
                    }
                    .overlay(alignment: copyMenuBelow ? .bottom : .top) {
                        if showCopyMenu {
                            copyMessagePill {
                                UIPasteboard.general.string = bubbleText
                                YLHaptics.tap()
                                onDismissCopyMenu()
                            }
                            .offset(y: copyMenuBelow ? 40 : -40)
                            .transition(
                                .opacity.combined(
                                    with: .scale(
                                        scale: 0.92,
                                        anchor: copyMenuBelow ? .top : .bottom
                                    )
                                )
                            )
                        }
                    }
                    .simultaneousGesture(
                        LongPressGesture(minimumDuration: 0.35)
                            .onEnded { _ in
                                guard copyable, !interruptArmed else { return }
                                onShowCopyMenu()
                            }
                    )
                    .simultaneousGesture(queueArmGesture)
                    .simultaneousGesture(queueReleaseGesture)
                    .onChange(of: msg.queued) { _, queued in
                        if !queued { interruptArmed = false }
                    }
                    .modifier(
                        QueueInterruptAccessibility(
                            enabled: canQueueInterrupt,
                            action: onInterruptQueued
                        )
                    )
                    .simultaneousGesture(
                        TapGesture().onEnded {
                            if !showCopyMenu {
                                onDismissCopyMenu()
                            }
                        }
                    )
                    .accessibilityAction(named: "Copy") {
                        guard copyable else { return }
                        UIPasteboard.general.string = bubbleText
                        YLHaptics.tap()
                    }
                }
                if !fromMe { Spacer(minLength: isWide ? 120 : 40) }
            }
            .zIndex(showCopyMenu ? 2 : 0)
            }

            if showWidgets {
                ChatWidgetCarousel(
                    widgets: msg.widgets,
                    queued: msg.queued,
                    leadingInset: chatPagePadding
                )
                .frame(maxWidth: .infinity)
                .chatHistorySwipeBlock()
                // Cancel list padding so the carousel is screen-edge to screen-edge.
                .padding(.horizontal, -chatPagePadding)
                // MapKit reloads tiles when it inherits the Working-row spring.
                .transaction { $0.animation = nil }
                .zIndex(1)
            }
        }
        .frame(maxWidth: .infinity, alignment: fromMe ? .trailing : .leading)
    }

    private func copyMessagePill(action: @escaping () -> Void) -> some View {
        Text("Copy")
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(YLTheme.fg(colorScheme))
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .ylGlassCapsule(interactive: true)
            .fixedSize()
            .highPriorityGesture(
                TapGesture().onEnded { action() }
            )
            .accessibilityAddTraits(.isButton)
            .accessibilityLabel("Copy")
    }
}

/// Working indicator: the tinted working orb in a clear glass square. The
/// label is spoken only.
struct ChatOrbBubble: View, Equatable {
    let label: String
    let isWide: Bool

    private static let side: CGFloat = 60
    private static let cornerRadius: CGFloat = 18

    var body: some View {
        HStack {
            YLTintedOrb(size: 48)
                .frame(width: Self.side, height: Self.side)
                .contentShape(RoundedRectangle(cornerRadius: Self.cornerRadius, style: .continuous))
                .ylGlassRounded(cornerRadius: Self.cornerRadius, interactive: true, clear: true)
                .chatHistorySwipeBlock()
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(label)

            Spacer(minLength: isWide ? 120 : 40)
        }
        .transition(
            .asymmetric(
                insertion: .opacity.combined(with: .move(edge: .bottom)),
                removal: .opacity
            )
        )
    }
}

/// Rows for education chat: messages plus an optional Working indicator.
/// Hidden while a send is still faded. Otherwise it sits before queued bubbles.
enum ChatRow: Identifiable, Equatable {
    case message(ChatMessage)
    case working(String)

    var id: String {
        switch self {
        case .message(let msg): return msg.id.uuidString
        case .working: return "working-indicator"
        }
    }
}

final class ChatRowsMemo {
    private var messages: [ChatMessage] = []
    private var isBusy = false
    private var usesEducation = false
    private var workingLabel = "Working"
    private var cached: [ChatRow] = []

    func rows(
        messages: [ChatMessage],
        isBusy: Bool,
        usesEducation: Bool,
        workingLabel: String
    ) -> [ChatRow] {
        if messages == self.messages,
           isBusy == self.isBusy,
           usesEducation == self.usesEducation,
           workingLabel == self.workingLabel
        {
            return cached
        }
        self.messages = messages
        self.isBusy = isBusy
        self.usesEducation = usesEducation
        self.workingLabel = workingLabel
        var rows: [ChatRow] = []
        var insertedWorking = false
        // Pending means the POST has not landed. The bubble is still faded.
        // The orb waits until that send finishes, then goes under the message.
        let hideWorking = messages.contains { $0.pending }
        for msg in messages {
            if usesEducation, isBusy, !hideWorking, !insertedWorking, msg.queued {
                rows.append(.working(workingLabel))
                insertedWorking = true
            }
            rows.append(.message(msg))
        }
        if isBusy, !hideWorking, !insertedWorking {
            rows.append(.working(workingLabel))
        }
        cached = rows
        return rows
    }
}

/// File tiles above a sent message. Rows wrap and sit on the trailing edge.
struct TrailingFileWrap: Layout {
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let laid = rows(proposal: proposal, subviews: subviews)
        let width = proposal.width ?? laid.map(\.width).max() ?? 0
        let height = laid.reduce(CGFloat(0)) { $0 + $1.height }
            + spacing * CGFloat(max(0, laid.count - 1))
        return CGSize(width: width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let laid = rows(proposal: proposal, subviews: subviews)
        var y = bounds.minY
        var index = 0
        for row in laid {
            var x = bounds.maxX - row.width
            for size in row.sizes {
                subviews[index].place(
                    at: CGPoint(x: x, y: y),
                    proposal: ProposedViewSize(width: size.width, height: size.height)
                )
                x += size.width + spacing
                index += 1
            }
            y += row.height + spacing
        }
    }

    private struct Row {
        var sizes: [CGSize] = []
        var width: CGFloat = 0
        var height: CGFloat = 0
    }

    private func rows(proposal: ProposedViewSize, subviews: Subviews) -> [Row] {
        let maxWidth = proposal.width ?? .greatestFiniteMagnitude
        var laid: [Row] = []
        var row = Row()
        for sub in subviews {
            let size = sub.sizeThatFits(.unspecified)
            let next = row.sizes.isEmpty ? size.width : row.width + spacing + size.width
            if !row.sizes.isEmpty, next > maxWidth {
                laid.append(row)
                row = Row()
            }
            row.sizes.append(size)
            row.width = row.sizes.count == 1 ? size.width : row.width + spacing + size.width
            row.height = max(row.height, size.height)
        }
        if !row.sizes.isEmpty { laid.append(row) }
        return laid
    }
}

/// VoiceOver action only on a queued user bubble.
struct QueueInterruptAccessibility: ViewModifier {
    var enabled: Bool
    var action: () -> Void

    func body(content: Content) -> some View {
        if enabled {
            content.accessibilityAction(named: "Interrupt with this message") {
                YLHaptics.interrupt()
                action()
            }
        } else {
            content
        }
    }
}

struct ChatOpenedFile: Identifiable {
    let id = UUID()
    let url: URL
}
