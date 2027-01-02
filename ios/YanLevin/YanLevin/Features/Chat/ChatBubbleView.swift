import SwiftUI
import UIKit

struct ChatBubbleView: View, Equatable {
    let msg: ChatMessage
    let usesEducation: Bool
    let isWide: Bool
    let chatPagePadding: CGFloat
    let colorScheme: ColorScheme
    var palette: YLPalette = .standard
    var reportsBubbleFrame: Bool = false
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
            && lhs.colorScheme == rhs.colorScheme
            && lhs.palette == rhs.palette
            && lhs.reportsBubbleFrame == rhs.reportsBubbleFrame
    }

    var body: some View {
        // Mail from another agent sits where a person's message does, on the plain
        // glass of a reply. The tint is for what a person typed.
        let onRight = msg.role == "user"
        let typed = onRight && !msg.isAgentMail
        let wash = (colorScheme == .dark ? 0.26 : 0.16)
        let bubbleTint: Color? = typed ? YLTheme.chatSend(colorScheme, palette: palette).opacity(wash) : nil
        let bubbleText = msg.bubbleText
        let copyable = !bubbleText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let sentFiles = onRight ? msg.displayFiles : []
        let showWidgets = usesEducation && !onRight && !msg.widgets.isEmpty
        return VStack(alignment: onRight ? .trailing : .leading, spacing: sentFiles.isEmpty ? 0 : 8) {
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
                if onRight { Spacer(minLength: isWide ? 120 : 40) }
                if copyable {
                    Group {
                        if usesEducation && !typed {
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
                    .modifier(BubbleCopyMenu(text: bubbleText, enabled: !canQueueInterrupt))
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
                    .accessibilityAction(named: "Copy") {
                        guard copyable else { return }
                        UIPasteboard.general.string = bubbleText
                        YLHaptics.tap()
                    }
                    .modifier(AgentMailAccessibility(enabled: msg.isAgentMail))
                }
                if !onRight { Spacer(minLength: isWide ? 120 : 40) }
            }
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
        .frame(maxWidth: .infinity, alignment: onRight ? .trailing : .leading)
    }
}

/// Goes on with a reply that was cut off. Only the sender of the message sees it.
struct ChatResumeButton: View {
    @ObservedObject var store: AgentModelStore
    let resume: ChatResume
    let palette: YLPalette
    let action: () async -> Void
    @State private var sending = false

    var body: some View {
        if store.mayResume(resume) {
            Button {
                guard !sending else { return }
                sending = true
                YLHaptics.tap()
                Task {
                    await action()
                    sending = false
                }
            } label: {
                ChatActionLabel(title: "Resume", symbol: "play.fill", palette: palette)
            }
            .buttonStyle(.plain)
            .opacity(sending ? 0.5 : 1)
            .disabled(sending)
            .accessibilityLabel("Resume the reply")
            .accessibilityHint("The agent goes on where it was cut off")
            .chatHistorySwipeBlock()
        }
    }
}

/// What the person can do after a safeguard stopped their message. The server names
/// the choices.
struct ChatChoiceButtons: View {
    @ObservedObject var store: AgentModelStore
    let block: ChatBlock
    let palette: YLPalette
    let action: (ChatBlock.Choice) async -> Void
    @State private var sending = false

    var body: some View {
        if store.mayAnswer(block) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { buttons }
                VStack(alignment: .leading, spacing: 8) { buttons }
            }
            .opacity(sending ? 0.5 : 1)
            .disabled(sending)
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Choose how to go on")
            .chatHistorySwipeBlock()
        }
    }

    private var buttons: some View {
        ForEach(block.choices) { choice in
            Button {
                guard !sending else { return }
                sending = true
                YLHaptics.tap()
                Task {
                    await action(choice)
                    sending = false
                }
            } label: {
                ChatActionLabel(title: choice.label, tinted: choice.modelChoice != nil, palette: palette)
            }
            .buttonStyle(.plain)
        }
    }
}

/// The glass capsule of a button under a reply.
private struct ChatActionLabel: View {
    let title: String
    var symbol: String? = nil
    var tinted = true
    let palette: YLPalette
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        HStack(spacing: 7) {
            if let symbol {
                Image(systemName: symbol)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(YLTheme.chatSend(scheme, palette: palette))
            }
            Text(title)
                .font(.body.weight(.medium))
                .foregroundStyle(YLTheme.fg(scheme))
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 8)
        .frame(minHeight: 44)
        .contentShape(Capsule())
        .ylGlassCapsule(
            tint: tinted ? YLTheme.chatSend(scheme, palette: palette).opacity(scheme == .dark ? 0.26 : 0.16) : nil
        )
    }
}

/// VoiceOver says who wrote it as it enters the bubble, then reads the text.
private struct AgentMailAccessibility: ViewModifier {
    let enabled: Bool

    func body(content: Content) -> some View {
        if enabled {
            content
                .accessibilityElement(children: .contain)
                .accessibilityLabel("From another agent")
        } else {
            content
        }
    }
}

/// System long-press menu with Copy. A queued bubble gets an empty menu, so
/// none shows: the one second hold there interrupts with that message.
private struct BubbleCopyMenu: ViewModifier {
    let text: String
    let enabled: Bool

    func body(content: Content) -> some View {
        content
            .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: 22, style: .continuous))
            .contextMenu {
                if enabled {
                    Button("Copy", systemImage: "doc.on.doc") {
                        UIPasteboard.general.string = text
                    }
                }
            }
    }
}

/// Rows for education chat: messages, subagent boxes, and an optional Working
/// indicator, which sits before queued bubbles.
enum ChatRow: Identifiable, Equatable {
    case message(ChatMessage)
    /// Subagents that ended at this point of the chat, with more of it below.
    case ended(id: String, [SubagentBoxItem])
    /// The bottom of the chat. The label is nil while the main agent waits.
    case working(String?, [SubagentBoxItem])

    var id: String {
        switch self {
        case .message(let msg): return msg.id.uuidString
        case .ended(let id, _): return id
        case .working: return "working-indicator"
        }
    }
}

final class ChatRowsMemo {
    private var messages: [ChatMessage] = []
    private var isBusy = false
    private var usesEducation = false
    private var workingLabel = "Working"
    private var subagents: [SubagentRow] = []
    private var cached: [ChatRow] = []
    /// Subagents seen at work, in launch order. A box keeps its place when it turns gray.
    private var launched: [String: Int] = [:]

    func rows(
        messages: [ChatMessage],
        isBusy: Bool,
        usesEducation: Bool,
        workingLabel: String,
        subagents: [SubagentRow] = []
    ) -> [ChatRow] {
        if messages == self.messages,
           isBusy == self.isBusy,
           usesEducation == self.usesEducation,
           workingLabel == self.workingLabel,
           subagents == self.subagents
        {
            return cached
        }
        self.messages = messages
        self.isBusy = isBusy
        self.usesEducation = usesEducation
        self.workingLabel = workingLabel
        self.subagents = subagents
        for row in subagents where launched[row.sessionId] == nil {
            launched[row.sessionId] = launched.count
        }
        cached = build()
        return cached
    }

    private func build() -> [ChatRow] {
        // One box for each subagent: at work, or where it ended last.
        let atWork = Set(subagents.map(\.sessionId))
        var lastEnd: [String: UUID] = [:]
        for msg in messages {
            for result in msg.subagentResults { lastEnd[result.sessionId] = msg.id }
        }
        func boxes(_ msg: ChatMessage) -> [SubagentBoxItem] {
            var seen = atWork
            return msg.subagentResults.reversed().filter {
                lastEnd[$0.sessionId] == msg.id && seen.insert($0.sessionId).inserted
            }.reversed().map(SubagentBoxItem.init)
        }

        // Pending means the POST has not landed. The bubble is still faded.
        // The big box waits until that send finishes, then goes under the message.
        let showMain = isBusy && !messages.contains { $0.pending }
        var rows: [ChatRow] = []
        var queued: [ChatRow] = []
        var ended: [SubagentBoxItem] = []
        var endedID = ""
        for msg in messages {
            if !msg.subagentResults.isEmpty {
                if ended.isEmpty { endedID = "ended-\(msg.id.uuidString)" }
                ended += boxes(msg)
            } else if usesEducation, msg.queued || !queued.isEmpty {
                queued.append(.message(msg))
            } else {
                if !ended.isEmpty { rows.append(.ended(id: endedID, ended)) }
                ended = []
                rows.append(.message(msg))
            }
        }
        // The last ones share a row with those still at work.
        let last = (ended + subagents.map(SubagentBoxItem.init)).enumerated().sorted { a, b in
            (launched[a.element.id] ?? -1, a.offset) < (launched[b.element.id] ?? -1, b.offset)
        }.map(\.element)
        if showMain || !last.isEmpty { rows.append(.working(showMain ? workingLabel : nil, last)) }
        return rows + queued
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
