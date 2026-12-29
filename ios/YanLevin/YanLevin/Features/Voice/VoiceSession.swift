import Combine
import SwiftUI

/// Which phone holds the mic file. Sent as `device` on the recording post.
enum VoiceDeviceKind: String, Equatable {
    case phone
    case pad

    static var current: VoiceDeviceKind {
        AdaptiveLayout.isPad ? .pad : .phone
    }
}

/// Push-to-talk. Idle is a slow gray wave until a tap opens the mic.
/// The second tap sends the file. A reply card plays the Mac file only
/// while the mic is closed.
@MainActor
final class VoiceSession: ObservableObject {
    let thisDevice: VoiceDeviceKind
    /// What the next recording is sent with. The bar watches it.
    let modelStore = AgentModelStore.voice()
    private var modelLoad: Task<Void, Never>?

    /// Signed in with access to the Personal Agent. Guests never start the mic.
    var micEnabled: Bool {
        didSet {
            guard micEnabled != oldValue else { return }
            if !micEnabled {
                goDormant()
            }
        }
    }

    /// False until Voice is the selected tab and the app is up. Leaving stops
    /// the file without posting it, and stops the state poll.
    var isForeground = false {
        didSet {
            guard isForeground != oldValue else { return }
            VoiceStore.shared.setForeground(isForeground)
            if !isForeground {
                goDormant()
            }
        }
    }

    @Published private(set) var recording = false
    @Published private(set) var replies: [VoiceReply] = []
    @Published private(set) var playingReplyID: String?
    /// The recording desk is still inside handle. The watch reads this status too.
    @Published private(set) var agentRunning = false
    /// A voice router, a thread it started, or a subagent of that thread is still in a turn,
    /// or the reply wav is still being spoken on the Mac. The watch reads this too.
    @Published private(set) var agentsRunning = false
    /// A reply is on the desk and its wav is not in Caches yet.
    @Published private(set) var awaitingAudio = false
    /// Stay on rubik until the reply card from this turn has been laid out.
    @Published private(set) var holdingForCard = false
    /// First voice state poll has landed. Until then the orb is the web.
    @Published private(set) var serverReached = false
    /// The recording file is still posting.
    @Published private(set) var sending = false
    /// Reply cards that have a real size in the top stack.
    private var visibleReplyIDs = Set<String>()

    /// The second tap asked to post the file capture just closed.
    private var postNextFile = false
    /// True from the send tap until that post and its follow-up poll finish.
    private var uploadOutstanding = false
    /// State browser. Capture must not pull the preview orb back to idle.
    private var previewing = false
    private var capturePull: AnyCancellable?

    init(micEnabled: Bool = false, thisDevice: VoiceDeviceKind = .current, connected: Bool = false) {
        self.micEnabled = micEnabled
        self.thisDevice = thisDevice
        self.serverReached = connected
        VoiceCapture.shared.speaker.onReplyFinished = { [weak self] in
            guard let self, self.playingReplyID != nil else { return }
            self.playingReplyID = nil
        }
        capturePull = VoiceCapture.shared.objectWillChange.sink { [weak self] _ in
            Task { @MainActor in
                self?.noteCapture()
            }
        }
    }

    /// The orb is the control when this device may record.
    var orbIsControl: Bool { micEnabled }

    /// Connecting is the web until the first poll. Idle is a slow gray wave.
    /// Listening is the colored wave. Working is rubik while a voice agent
    /// is in a turn, the reply wav is still downloading, or that card is not
    /// on screen yet. Speaking is the braid.
    /// `VoiceOrbPhase` is the same list the Watch walks.
    var orbPhase: VoiceOrbPhase {
        if recording { return .listening }
        if playingReplyID != nil { return .speaking }
        if voiceWorking { return .working }
        if !serverReached { return .connecting }
        return .idle
    }

    /// Rubik. Covers the router, the thread it started, the wav download, and the
    /// layout of the card at the top. Playback and the open mic still win.
    var voiceWorking: Bool {
        sending || agentRunning || agentsRunning || awaitingAudio || holdingForCard
    }

    var orbAccessibilityLabel: String {
        if !micEnabled { return "Voice" }
        return recording ? "Stop recording" : "Start recording"
    }

    func bind(token: String?) {
        VoiceStore.shared.attach(surface: self, token: token, device: thisDevice)
        VoiceStore.shared.setForeground(isForeground)
    }

    /// Asks which models are open to this person.
    func reloadModelOptions(email: String?, token: String?) {
        guard let email, let token, !token.isEmpty else { return }
        modelStore.setAccount(email: email, workspace: "voice")
        modelLoad?.cancel()
        modelLoad = Task { [modelStore] in
            await modelStore.load(base: "api/home", token: token)
        }
    }

    /// First tap records. Second tap sends the file.
    func tapOrb() {
        guard orbIsControl else { return }
        if recording {
            sendRecording()
        } else {
            beginRecording()
        }
    }

    /// Leave the tab, leave the app, or lose the mic. Does not post the file.
    func goDormant() {
        postNextFile = false
        VoiceCapture.shared.goDormant()
        discardFinishedFile()
        recording = false
        playingReplyID = nil
        VoiceStore.shared.stopPlayback()
    }

    func playReply(_ reply: VoiceReply) {
        guard !recording else { return }
        VoiceStore.shared.play(reply)
    }

    func dismissReply(_ id: String) {
        replies.removeAll { $0.id == id }
        visibleReplyIDs.remove(id)
        if playingReplyID == id {
            playingReplyID = nil
            VoiceStore.shared.stopPlayback()
        }
        VoiceStore.shared.dismiss(id: id)
        releaseHoldIfSettled()
    }

    /// Poll. `status` is the recording desk. `agents` stays busy for a voice
    /// thread and its subagents, and while the Mac is still speaking the wav.
    /// `replies` are the cards whose wav is already in Caches.
    /// `awaitingAudio` is a reply that is listed and not downloaded yet.
    func applyDesk(
        status: String?,
        agents: String? = nil,
        replies next: [VoiceReply],
        awaitingAudio waiting: Bool = false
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
        showReplies(next)
        releaseHoldIfSettled()
    }

    /// The card joined or left the top stack.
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

    /// The recording post finished, including the poll that followed it.
    func noteUploadSettled() {
        uploadOutstanding = false
        if !agentRunning && !agentsRunning && sending { sending = false }
        releaseHoldIfSettled()
    }

    func showReplies(_ next: [VoiceReply]) {
        guard next != replies else { return }
        replies = next
        if let playingReplyID, !next.contains(where: { $0.id == playingReplyID }) {
            self.playingReplyID = nil
            VoiceStore.shared.stopPlayback()
        }
    }

    func notePlayback(_ id: String?) {
        guard !recording else {
            if id != nil { VoiceStore.shared.stopPlayback() }
            return
        }
        playingReplyID = id
    }

    /// Preview. Sets the orb and the cards without opening the mic.
    func preview(recording: Bool, replies: [VoiceReply]) {
        previewing = true
        serverReached = true
        uploadOutstanding = false
        sending = false
        agentRunning = false
        agentsRunning = false
        awaitingAudio = false
        holdingForCard = false
        visibleReplyIDs = Set(replies.map(\.id))
        playingReplyID = nil
        self.recording = recording
        self.replies = replies
    }

    /// Drop rubik once nothing is in a turn, nothing is downloading, and every
    /// current card has been laid out. No card at all means the turn had no reply.
    private func releaseHoldIfSettled() {
        guard holdingForCard else { return }
        guard !sending, !agentRunning, !agentsRunning, !awaitingAudio else { return }
        if replies.allSatisfy({ visibleReplyIDs.contains($0.id) }) {
            holdingForCard = false
        }
    }

    private func beginRecording() {
        playingReplyID = nil
        VoiceStore.shared.stopPlayback()
        VoiceCapture.shared.startListening()
        let capture = VoiceCapture.shared
        recording = capture.wantsMic || capture.isListening
    }

    /// Capture publishes the file before it returns. One consume, then the post.
    private func sendRecording() {
        postNextFile = true
        VoiceCapture.shared.goDormant()
        recording = false
        guard let file = VoiceCapture.shared.consumeFinishedRecording() else {
            postNextFile = false
            return
        }
        postNextFile = false
        uploadOutstanding = true
        sending = true
        VoiceStore.shared.upload(file: file, modelChoice: modelStore.choiceToSend)
    }

    /// A stop that was not the send tap. The file must not sit around for a later post.
    private func discardFinishedFile() {
        guard let url = VoiceCapture.shared.consumeFinishedRecording() else { return }
        try? FileManager.default.removeItem(at: url)
    }

    /// Capture closed the mic on its own, background or an interruption.
    /// The send tap consumes the file itself, before this runs.
    private func noteCapture() {
        guard !previewing else { return }
        let capture = VoiceCapture.shared
        let open = capture.wantsMic || capture.isListening
        if recording != open { recording = open }
        guard !postNextFile, capture.finishedRecordingURL != nil else { return }
        discardFinishedFile()
    }
}
