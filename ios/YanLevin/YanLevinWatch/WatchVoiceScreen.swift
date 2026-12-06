import SwiftUI

/// One page for the 41mm Series 8, 176 by 215 points.
/// Push to talk matches the phone. Cards sit at the top. A lowered wrist holds one frame.
@MainActor
final class WatchVoiceModel: ObservableObject {
    @Published private(set) var recording = false
    @Published private(set) var replies: [WatchVoiceReply] = []
    @Published private(set) var playingReplyID: String?
    @Published private(set) var agentRunning = false
    @Published private(set) var serverReached = false
    @Published private(set) var sending = false
    @Published private(set) var micEnabled = false

    private let mic = WatchVoiceMic()
    private let desk = WatchVoiceDesk()
    private var uploadOutstanding = false

    /// Same priority as the phone. Recording stays the wave even if the desk is busy.
    var phase: VoiceOrbPhase {
        if recording { return .listening }
        if playingReplyID != nil { return .speaking }
        if sending || agentRunning { return .working }
        if !serverReached { return .connecting }
        return .idle
    }

    var orbLabel: String {
        if !micEnabled { return "Voice" }
        return recording ? "Stop recording" : "Start recording"
    }

    init() {
        mic.onOpenChange = { [weak self] open in
            self?.recording = open
        }
        mic.onReplyFinished = { [weak self] in
            guard let self, self.playingReplyID != nil else { return }
            self.playingReplyID = nil
        }
        desk.onDesk = { [weak self] status, next in
            self?.applyDesk(status: status, replies: next)
        }
        desk.onUploadSettled = { [weak self] in
            self?.noteUploadSettled()
        }
        desk.onPlayback = { [weak self] id in
            self?.notePlayback(id)
        }
    }

    func bindAccount() {
        let link = WatchVoiceLink.shared
        applyAccount(token: link.token, full: link.fullAccess, known: link.accountKnown)
        link.onAccount = { [weak self] token, full, known in
            self?.applyAccount(token: token, full: full, known: known)
        }
        link.start()
    }

    func setActive(_ active: Bool) {
        desk.setActive(active)
    }

    /// Wrist down into the background. The open take is not posted.
    func backgrounded() {
        if recording || mic.isOpen {
            mic.discard()
        }
        playingReplyID = nil
        mic.stopPlayback()
        desk.stopPlayback()
    }

    func tapOrb() {
        guard micEnabled else { return }
        if recording {
            let file = mic.stop()
            recording = false
            guard let file else { return }
            uploadOutstanding = true
            sending = true
            desk.upload(file: file)
        } else {
            playingReplyID = nil
            mic.stopPlayback()
            desk.stopPlayback()
            mic.start()
        }
    }

    func play(_ reply: WatchVoiceReply) {
        guard !recording else { return }
        desk.play(reply, with: mic)
    }

    func dismiss(_ id: String) {
        replies.removeAll { $0.id == id }
        if playingReplyID == id {
            playingReplyID = nil
            mic.stopPlayback()
            desk.stopPlayback()
        }
        desk.dismiss(id: id)
    }

    private func applyAccount(token: String?, full: Bool, known: Bool) {
        let allowed = full && !(token ?? "").isEmpty
        if micEnabled != allowed {
            micEnabled = allowed
            if !allowed, recording || mic.isOpen {
                mic.discard()
            }
        }
        desk.attach(token: token)
        if known, (token ?? "").isEmpty, !serverReached {
            serverReached = true
        }
    }

    private func applyDesk(status: String?, replies next: [WatchVoiceReply]) {
        if !serverReached { serverReached = true }
        let running = status == "busy"
        if agentRunning != running { agentRunning = running }
        if !running && !uploadOutstanding && sending { sending = false }
        guard next != replies else { return }
        replies = next
        if let playingReplyID, !next.contains(where: { $0.id == playingReplyID }) {
            self.playingReplyID = nil
            mic.stopPlayback()
            desk.stopPlayback()
        }
    }

    private func noteUploadSettled() {
        uploadOutstanding = false
        if !agentRunning && sending { sending = false }
    }

    private func notePlayback(_ id: String?) {
        guard !recording else {
            if id != nil {
                mic.stopPlayback()
                desk.stopPlayback()
            }
            return
        }
        playingReplyID = id
    }
}

struct WatchVoiceScreen: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.isLuminanceReduced) private var wristDown
    @StateObject private var model = WatchVoiceModel()

    private let orbPoints: CGFloat = 120
    private var circlePoints: CGFloat { orbPoints * 60 / 48 }

    var body: some View {
        let drawing = model.phase.drawing
        let hold = wristDown
        ZStack {
            VoiceOrbDrawing(
                state: drawing.state,
                companion: drawing.companion,
                size: orbPoints,
                tinted: drawing.tinted,
                moving: drawing.moving && !hold,
                calm: drawing.calm,
                tint: colorScheme == .dark ? BrandPalette.agentAccentDark : BrandPalette.agentAccentLight
            )
            .frame(width: circlePoints, height: circlePoints)
            .contentShape(Circle())
            .onTapGesture { model.tapOrb() }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(model.orbLabel)
            .accessibilityAddTraits(.isButton)

            VStack(spacing: 6) {
                ScrollView {
                    VStack(spacing: 6) {
                        ForEach(model.replies) { reply in
                            WatchReplyCard(
                                reply: reply,
                                canPlay: !model.recording,
                                onPlay: { model.play(reply) },
                                onDismiss: { model.dismiss(reply.id) }
                            )
                        }
                    }
                }
                .scrollIndicators(.hidden)
                Spacer(minLength: 0)
            }
        }
        .padding(.horizontal, 4)
        .padding(.top, 2)
        .onAppear {
            model.bindAccount()
            model.setActive(scenePhase == .active)
        }
        .onChange(of: scenePhase) { _, phase in
            model.setActive(phase == .active)
            if phase == .background {
                model.backgrounded()
            }
        }
    }
}

/// Purple summary. Tap plays on this watch. Swipe up or sideways uses the phone's 72 and 180.
private struct WatchReplyCard: View {
    let reply: WatchVoiceReply
    let canPlay: Bool
    let onPlay: () -> Void
    let onDismiss: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @State private var drag = CGSize.zero

    var body: some View {
        Text(reply.summary)
            .font(.subheadline)
            .foregroundStyle(colorScheme == .dark
                ? Color(red: 0xE9 / 255, green: 0xEE / 255, blue: 0xF2 / 255)
                : Color(red: 0x14 / 255, green: 0x18 / 255, blue: 0x1D / 255))
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background {
                RoundedRectangle(cornerRadius: 22, style: .continuous)
                    .fill(.ultraThinMaterial)
                RoundedRectangle(cornerRadius: 22, style: .continuous)
                    .fill((colorScheme == .dark ? BrandPalette.agentAccentDark : BrandPalette.agentAccentLight).opacity(0.34))
            }
            .offset(drag)
            .highPriorityGesture(
                DragGesture(minimumDistance: 8)
                    .onChanged { value in
                        drag = value.translation
                    }
                    .onEnded { value in
                        finish(value.translation, predicted: value.predictedEndTranslation)
                    }
            )
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(reply.summary)
            .accessibilityHint(canPlay ? "Plays the spoken reply" : "Recording")
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { play() }
            .accessibilityAction(named: "Dismiss") { onDismiss() }
    }

    private func play() {
        guard canPlay else { return }
        onPlay()
    }

    private func finish(_ translation: CGSize, predicted: CGSize) {
        let horizontal = abs(translation.width) >= abs(translation.height)
        let tiny = abs(translation.width) < 12 && abs(translation.height) < 12
        if tiny {
            withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                drag = .zero
            }
            play()
            return
        }
        if horizontal {
            let far = abs(translation.width) > 72 || abs(predicted.width) > 180
            if far {
                let direction: CGFloat = translation.width >= 0 ? 1 : -1
                withAnimation(.easeIn(duration: 0.16)) {
                    drag = CGSize(width: direction * 240, height: 0)
                } completion: {
                    onDismiss()
                }
            } else {
                withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                    drag = .zero
                }
            }
            return
        }
        let far = translation.height < -72 || predicted.height < -180
        if far {
            withAnimation(.easeIn(duration: 0.16)) {
                drag = CGSize(width: 0, height: -240)
            } completion: {
                onDismiss()
            }
        } else {
            withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                drag = .zero
            }
        }
    }
}
