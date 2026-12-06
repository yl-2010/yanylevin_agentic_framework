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

/// Push-to-talk. Idle is the gray still rubik and wave blend until a tap
/// opens the mic. The second tap sends the file. A reply card plays the Mac
/// file only while the mic is closed.
@MainActor
final class VoiceSession: ObservableObject {
    let thisDevice: VoiceDeviceKind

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
    /// The voice desk is still inside the orchestrator or a subagent.
    @Published private(set) var agentRunning = false
    /// First voice state poll has landed. Until then the orb is the web.
    @Published private(set) var serverReached = false
    /// The recording file is still posting.
    @Published private(set) var sending = false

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

    /// Connecting is the web until the first poll. Idle is the rubik and wave
    /// blend, still and gray. Listening is the wave. Working is rubik while
    /// the file posts or the desk is in a turn. Speaking is the braid.
    enum OrbPhase: Equatable {
        case connecting
        case idle
        case listening
        case working
        case speaking
    }

    var orbPhase: OrbPhase {
        if recording { return .listening }
        if playingReplyID != nil { return .speaking }
        if sending || agentRunning { return .working }
        if !serverReached { return .connecting }
        return .idle
    }

    var orbAccessibilityLabel: String {
        if !micEnabled { return "Voice" }
        return recording ? "Stop recording" : "Start recording"
    }

    func bind(token: String?) {
        VoiceStore.shared.attach(surface: self, token: token, device: thisDevice)
        VoiceStore.shared.setForeground(isForeground)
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
        if playingReplyID == id {
            playingReplyID = nil
            VoiceStore.shared.stopPlayback()
        }
        VoiceStore.shared.dismiss(id: id)
    }

    /// Poll. `busy` means the orchestrator or a subagent is still in the turn.
    /// `replies` are the cards whose wav is already in Caches.
    func applyDesk(status: String?, replies next: [VoiceReply]) {
        if !serverReached { serverReached = true }
        let running = status == "busy"
        if agentRunning != running { agentRunning = running }
        if !running && !uploadOutstanding && sending { sending = false }
        showReplies(next)
    }

    /// The recording post finished, including the poll that followed it.
    func noteUploadSettled() {
        uploadOutstanding = false
        if !agentRunning && sending { sending = false }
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
        playingReplyID = nil
        self.recording = recording
        self.replies = replies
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
        VoiceStore.shared.upload(file: file)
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
