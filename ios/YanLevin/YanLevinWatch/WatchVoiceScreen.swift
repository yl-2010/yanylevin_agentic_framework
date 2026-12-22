import SwiftUI
import WatchKit

/// One page for the 41mm Series 8, 176 by 215 points.
/// Push to talk matches the phone. Cards sit at the top.
/// The orb clock and the state poll run only while this app is on screen and lit.
/// With a reply card up, the crown is the watch's system volume. Otherwise it spins the orb.
@MainActor
final class WatchVoiceModel: ObservableObject {
    @Published private(set) var recording = false
    @Published private(set) var replies: [WatchVoiceReply] = []
    @Published private(set) var playingReplyID: String?
    @Published private(set) var agentRunning = false
    /// A voice thread is still in a turn, or the reply wav is still being spoken on the Mac.
    @Published private(set) var agentsRunning = false
    /// A reply is on the desk and its wav is not in Caches yet.
    @Published private(set) var awaitingAudio = false
    /// Stay on the working orb until the reply card from this turn is on screen.
    @Published private(set) var holdingForCard = false
    @Published private(set) var serverReached = false
    @Published private(set) var sending = false
    @Published private(set) var micEnabled = false

    private let mic = WatchVoiceMic()
    private let desk = WatchVoiceDesk()
    private var uploadOutstanding = false
    private var followingScreen = false
    /// Reply cards that have appeared. The card is the play control.
    private var visibleReplyIDs = Set<String>()

    /// Same priority as the phone. Recording stays the wave even if the desk is busy.
    /// Working stays through the wav on the Mac, the download, and until that card is on screen.
    var phase: VoiceOrbPhase {
        if recording { return .listening }
        if playingReplyID != nil { return .speaking }
        if voiceWorking { return .working }
        if !serverReached { return .connecting }
        return .idle
    }

    /// Rubik. Covers the thread, the wav download, and the card at the top.
    /// Playback and the open mic still win.
    private var voiceWorking: Bool {
        sending || agentRunning || agentsRunning || awaitingAudio || holdingForCard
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
        desk.onDesk = { [weak self] status, agents, next, waiting in
            self?.applyDesk(status: status, agents: agents, replies: next, awaitingAudio: waiting)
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

    func followScreen() {
        guard !followingScreen else { return }
        followingScreen = true
        WatchVoicePresence.shared.follow { [weak self] live in
            self?.applyScreen(live)
        } onBackground: { [weak self] in
            self?.backgrounded()
        }
    }

    private func applyScreen(_ live: Bool) {
        desk.setActive(live)
        if !live { mic.releaseIfIdle() }
    }

    /// Left for the watch face. The open take is not posted.
    /// A lowered wrist stays in the foreground and does not come through here.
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
        visibleReplyIDs.remove(id)
        if playingReplyID == id {
            playingReplyID = nil
            mic.stopPlayback()
            desk.stopPlayback()
        }
        desk.dismiss(id: id)
        releaseHoldIfSettled()
    }

    /// The card joined or left the top of the screen. That card is the play control.
    func noteReplyShown(_ id: String, shown: Bool) {
        let trimmed = id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if shown {
            guard visibleReplyIDs.insert(trimmed).inserted else { return }
        } else {
            guard visibleReplyIDs.remove(trimmed) != nil else { return }
        }
        releaseHoldIfSettled()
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
        if allowed {
            WatchBuildReporter.report(token: token)
        }
        if known, (token ?? "").isEmpty, !serverReached {
            serverReached = true
        }
    }

    /// `status` is the recording desk. `agents` stays busy for a voice thread
    /// and while the Mac is still speaking the wav. `replies` are the cards
    /// whose wav is already in Caches. `awaitingAudio` is a reply that is
    /// listed and not downloaded yet.
    private func applyDesk(
        status: String?,
        agents: String?,
        replies next: [WatchVoiceReply],
        awaitingAudio waiting: Bool
    ) {
        if !serverReached { serverReached = true }
        let running = status == "busy"
        let threadsBusy = agents == "busy"
        if agentRunning != running { agentRunning = running }
        if agentsRunning != threadsBusy { agentsRunning = threadsBusy }
        if awaitingAudio != waiting { awaitingAudio = waiting }
        if (running || threadsBusy || sending || waiting) && !holdingForCard {
            holdingForCard = true
        }
        if !running && !threadsBusy && !uploadOutstanding && sending { sending = false }
        let live = Set(next.map(\.id))
        if visibleReplyIDs.contains(where: { !live.contains($0) }) {
            visibleReplyIDs = visibleReplyIDs.intersection(live)
        }
        if next != replies {
            replies = next
            if let playingReplyID, !next.contains(where: { $0.id == playingReplyID }) {
                self.playingReplyID = nil
                mic.stopPlayback()
                desk.stopPlayback()
            }
        }
        releaseHoldIfSettled()
    }

    private func noteUploadSettled() {
        uploadOutstanding = false
        if !agentRunning && !agentsRunning && sending { sending = false }
        releaseHoldIfSettled()
    }

    /// Drop the working orb once nothing is in a turn, nothing is downloading,
    /// and every current card is on screen. No card at all means the turn had no reply.
    private func releaseHoldIfSettled() {
        guard holdingForCard else { return }
        guard !sending, !agentRunning, !agentsRunning, !awaitingAudio else { return }
        if replies.allSatisfy({ visibleReplyIDs.contains($0.id) }) {
            holdingForCard = false
        }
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
    @State private var crown = OrbCrownSpin()
    @State private var crownActive = false
    @State private var crownValue = 0.0
    @State private var volume = WatchVolumeCrown()
    @FocusState private var crownFocused: Bool

    private let orbPoints: CGFloat = 120
    private var circlePoints: CGFloat { orbPoints * 60 / 48 }

    /// Low sensitivity. One binding unit is one full turn of the orb.
    /// Rolling the crown up, toward 12 o'clock, is positive and carries the near side to the right.
    /// Haptics are the crown's own small detents. They do not change this rate.
    private static let radiansPerCrownUnit = Double.pi * 2
    private static let crownBound = 1_000_000.0
    private static let crownRateLimit = 80.0

    var body: some View {
        let playVisible = !model.replies.isEmpty
        crownHost(playVisible: playVisible)
            .onAppear {
                model.bindAccount()
                WatchVoicePresence.shared.setSceneActive(scenePhase == .active)
                WatchVoicePresence.shared.setDimmed(wristDown)
                model.followScreen()
                routeCrown(playVisible: playVisible)
            }
            .onChange(of: model.replies.isEmpty) { _, empty in
                routeCrown(playVisible: !empty)
            }
            .onChange(of: scenePhase) { _, phase in
                WatchVoicePresence.shared.setSceneActive(phase == .active)
                if phase != .active { stopCrownSpin() }
                if phase == .background {
                    volume.setActive(false)
                    model.backgrounded()
                } else {
                    routeCrown(playVisible: !model.replies.isEmpty)
                }
            }
            .onChange(of: wristDown) { _, dimmed in
                WatchVoicePresence.shared.setDimmed(dimmed)
                if dimmed { stopCrownSpin() }
            }
    }

    private var page: some View {
        let drawing = model.phase.drawing
        let hold = wristDown
        return ZStack {
            VoiceOrbDrawing(
                state: drawing.state,
                companion: drawing.companion,
                size: orbPoints,
                tinted: drawing.tinted,
                moving: drawing.moving && !hold,
                calm: drawing.calm,
                tint: colorScheme == .dark ? BrandPalette.agentAccentDark : BrandPalette.agentAccentLight,
                crown: crown,
                crownActive: crownActive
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
                                onDismiss: { model.dismiss(reply.id) },
                                onLaidOut: { model.noteReplyShown(reply.id, shown: $0) }
                            )
                        }
                    }
                }
                .scrollIndicators(.hidden)
                .focusable(false)
                Spacer(minLength: 0)
            }
        }
        .padding(.horizontal, 4)
        .padding(.top, 2)
    }

    /// The crown spins the orb until a reply card is on screen. That card is the
    /// play control. While one is up, the crown is handed to the watch volume.
    @ViewBuilder
    private func crownHost(playVisible: Bool) -> some View {
        if playVisible {
            page
        } else {
            page
                .focusable()
                .focused($crownFocused)
                .defaultFocus($crownFocused, true)
                .digitalCrownRotation(
                    $crownValue,
                    from: -Self.crownBound,
                    through: Self.crownBound,
                    sensitivity: .low,
                    isContinuous: true,
                    isHapticFeedbackEnabled: true,
                    onChange: { event in
                        noteCrown(event.velocity)
                    },
                    onIdle: {
                        stopCrownSpin()
                    }
                )
        }
    }

    /// A card on screen hands the crown to the system volume. Otherwise the orb keeps it.
    /// Wrist-down stays in the foreground, so a raised wrist does not focus the volume again.
    private func routeCrown(playVisible: Bool) {
        let onScreen = scenePhase != .background
        if playVisible && onScreen {
            stopCrownSpin()
            volume.setActive(true)
        } else {
            volume.setActive(false)
            if !playVisible, scenePhase == .active {
                crownFocused = true
            }
        }
    }

    private func stopCrownSpin() {
        crown.driving = false
        crown.radiansPerSecond = 0
        crownActive = false
    }

    /// Positive velocity rolls the crown toward 12 o'clock.
    private func noteCrown(_ velocity: Double) {
        guard velocity.isFinite else { return }
        let scaled = velocity * Self.radiansPerCrownUnit
        crown.radiansPerSecond = min(Self.crownRateLimit, max(-Self.crownRateLimit, scaled))
        crown.updatedAt = Date().timeIntervalSinceReferenceDate
        crown.driving = true
        if !crownActive { crownActive = true }
    }
}

/// The watch's own system volume. Focusing it is what sends the crown there.
/// There is no call that sets the level. Origin `.local` is this watch, not the phone.
private final class WatchVolumeCrown {
    private var control: WKInterfaceVolumeControl?
    private var focused = false

    func setActive(_ active: Bool) {
        guard active != focused else { return }
        if active {
            let control = self.control ?? WKInterfaceVolumeControl(origin: .local)
            self.control = control
            control.focus()
            focused = true
        } else {
            control?.resignFocus()
            focused = false
        }
    }
}

/// Purple summary. Tap plays on this watch. Swipe up or sideways uses the phone's 72 and 180.
private struct WatchReplyCard: View {
    let reply: WatchVoiceReply
    let canPlay: Bool
    let onPlay: () -> Void
    let onDismiss: () -> Void
    /// True once the card, which is the play control, is in the stack. False once it leaves.
    let onLaidOut: (Bool) -> Void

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
            .glassEffect(
                .regular.tint((colorScheme == .dark ? BrandPalette.agentAccentDark : BrandPalette.agentAccentLight).opacity(0.34)),
                in: RoundedRectangle(cornerRadius: 22, style: .continuous)
            )
            .offset(drag)
            .onAppear { onLaidOut(true) }
            .onDisappear { onLaidOut(false) }
            .contentShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
            .highPriorityGesture(cardTouch)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(reply.summary)
            .accessibilityHint(canPlay ? "Plays the spoken reply" : "Recording")
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { play() }
            .accessibilityAction(named: "Dismiss") { onDismiss() }
    }

    /// A drag with a minimum distance never ends on a lift, so the press is
    /// what makes a tap play. The drag still owns the swipe.
    private var cardTouch: some Gesture {
        LongPressGesture(minimumDuration: 0, maximumDistance: 1_000)
            .sequenced(before: DragGesture(minimumDistance: 0))
            .onChanged { value in
                guard case .second(true, let update?) = value else { return }
                drag = update.translation
            }
            .onEnded { value in
                switch value {
                case .second(true, let update?):
                    finish(update.translation, predicted: update.predictedEndTranslation)
                case .first(true), .second(true, nil):
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                        drag = .zero
                    }
                    play()
                default:
                    break
                }
            }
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
