import SwiftUI

/// Which phone holds the mic file. Sent as `device` on the recording post.
enum VoiceDeviceKind: String, Equatable {
    case phone
    case pad

    static var current: VoiceDeviceKind {
        AdaptiveLayout.isPad ? .pad : .phone
    }
}

/// Push-to-talk. The orb is gray and still until a tap starts a file.
/// The second tap stops the file, posts it, and the orb goes gray again.
/// A reply card plays only while that orb is gray.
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

    private var recordGeneration = 0

    init(micEnabled: Bool = false, thisDevice: VoiceDeviceKind = .current) {
        self.micEnabled = micEnabled
        self.thisDevice = thisDevice
        VoiceCapture.shared.speaker.onReplyFinished = { [weak self] in
            guard let self, self.playingReplyID != nil else { return }
            self.playingReplyID = nil
        }
    }

    /// The orb is the control when this device may record.
    var orbIsControl: Bool { micEnabled }

    /// Temporary test readout. Recording while the file is open, otherwise Idle.
    var debugStateLine: String {
        recording ? "Recording" : "Idle"
    }

    var orbAccessibilityLabel: String {
        if !micEnabled { return "Voice" }
        return recording ? "Stop recording" : "Start recording"
    }

    func bind(token: String?) {
        VoiceStore.shared.attach(surface: self, token: token, device: thisDevice)
        VoiceStore.shared.setForeground(isForeground)
    }

    /// First tap records. Second tap sends the file and returns the orb to gray.
    func tapOrb() {
        guard orbIsControl else { return }
        if recording {
            sendRecording()
        } else {
            beginRecording()
        }
    }

    /// Testing control. Drops a local file without posting it, and stops playback.
    func resetCall() {
        guard micEnabled else { return }
        recordGeneration += 1
        recording = false
        playingReplyID = nil
        VoiceCapture.shared.speaker.cancelFileRecording()
        VoiceStore.shared.stopPlayback()
        VoiceCapture.shared.goDormant()
        VoiceStore.shared.refresh()
    }

    /// Leave the tab, leave the app, or lose the mic. Does not post the file.
    func goDormant() {
        recordGeneration += 1
        recording = false
        playingReplyID = nil
        VoiceCapture.shared.speaker.cancelFileRecording()
        VoiceStore.shared.stopPlayback()
        VoiceCapture.shared.goDormant()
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
        VoiceStore.shared.dismiss(id)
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
        self.recording = recording
        self.replies = replies
    }

    private func beginRecording() {
        recordGeneration += 1
        let generation = recordGeneration
        recording = true
        playingReplyID = nil
        VoiceStore.shared.stopPlayback()
        YLHaptics.tap()
        Task {
            let opened = await VoiceCapture.shared.speaker.beginFileRecording()
            // A newer tap owns the recorder. Cancelling here would cut that file.
            guard generation == recordGeneration else { return }
            if !opened {
                recording = false
            }
        }
    }

    private func sendRecording() {
        recordGeneration += 1
        recording = false
        YLHaptics.tap()
        guard let file = VoiceCapture.shared.speaker.endFileRecording() else { return }
        VoiceStore.shared.upload(file: file)
    }
}
