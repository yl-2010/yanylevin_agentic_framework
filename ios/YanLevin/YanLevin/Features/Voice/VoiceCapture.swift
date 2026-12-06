import AVFoundation
import Foundation
import SwiftUI
import UIKit

/// Text compare for a caption the store already has. The mic does not use this to end a take.
enum VoicePhrase {
    static func normalize(_ text: String) -> String {
        let raw = text.lowercased().unicodeScalars.map { scalar -> Character in
            CharacterSet.alphanumerics.contains(scalar) ? Character(scalar) : " "
        }
        return String(raw).split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }
}

struct VoiceUtterance: Identifiable, Equatable {
    let id: String
    var text: String
    /// Kept so the store still compiles. Takes are files now, and this stays empty.
    let pcm16kMono: Data
    let interruptsLiveTurn: Bool
}

enum VoiceCaptureReadiness: Equatable {
    case idle
    case installing
    case ready
    case unavailable(String)
}

/// Push to talk. The mic stays closed until a tap. That tap writes one 16 kHz WAV.
/// Nothing here waits for silence, and nothing here streams a partial.
/// `AVAudioSession` changes go through `VoiceSpeaker`, which runs them off the main thread.
@MainActor
final class VoiceCapture: ObservableObject {
    static let shared = VoiceCapture()

    @Published private(set) var readiness: VoiceCaptureReadiness = .idle
    @Published private(set) var captionFinal = ""
    @Published private(set) var captionVolatile = ""
    @Published private(set) var spokenLine = ""
    @Published private(set) var isListening = false
    @Published private(set) var isHearing = false
    @Published private(set) var isSpeaking = false
    @Published private(set) var otherDeviceIsLive = false
    @Published private(set) var statusNote = ""
    /// Always empty. A take is `finishedRecordingURL`, not a streamed clip.
    @Published private(set) var utterances: [VoiceUtterance] = []
    /// 16 kHz mono 16-bit WAV from the take that just stopped.
    /// Nil until that stop, then left set so the session can send it.
    /// The next finished take replaces it. `consumeFinishedRecording()` takes it once.
    @Published private(set) var finishedRecordingURL: URL?

    /// Store sets this while a Grok turn from this session is running.
    var liveTurnRunning = false

    let speaker = VoiceSpeaker()

    @Published private(set) var wantsMic = false

    private let takeBox = TakeBox()
    private var take: TakeFile?
    private var openTask: Task<Void, Never>?
    private var micToken = 0
    /// `activateMic` has started the engine. `closeTake` is the only place that stops it.
    private var engineUp = false
    /// True once the Personal Agent's answer has taken the speaker.
    private var answerOwnsSpeaker = false
    private var backgroundObserver: NSObjectProtocol?
    private var interruptionObserver: NSObjectProtocol?

    private init() {
        speaker.onLineStarted = { [weak self] line, _ in
            self?.lineDidStart(line)
        }
        speaker.onSpeakingChange = { [weak self] speaking in
            self?.isSpeaking = speaking
        }
        backgroundObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didEnterBackgroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.goDormant()
            }
        }
        interruptionObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] note in
            let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            guard raw == AVAudioSession.InterruptionType.began.rawValue else { return }
            Task { @MainActor in
                self?.goDormant()
            }
        }
    }

    deinit {
        if let backgroundObserver {
            NotificationCenter.default.removeObserver(backgroundObserver)
        }
        if let interruptionObserver {
            NotificationCenter.default.removeObserver(interruptionObserver)
        }
    }

    /// Voice appeared. Does not open the mic and does not download a speech model.
    func prepare() {
        if case .unavailable = readiness { return }
        if readiness == .idle {
            readiness = .ready
        }
    }

    /// Orb tap. Starts a file, or closes the one that is open.
    func orbTapped() {
        if isListening || wantsMic {
            goDormant()
        } else {
            startListening()
        }
    }

    func startListening() {
        guard !otherDeviceIsLive else {
            statusNote = "Voice is still on your other device."
            return
        }
        guard !isListening else { return }
        speaker.stopPlayback()
        answerOwnsSpeaker = false
        micToken += 1
        let token = micToken
        wantsMic = true
        openTask?.cancel()
        openTask = Task { await openMic(token: token) }
    }

    /// Second tap, leaving Voice, leaving the app, or the audio session getting taken.
    /// Closes the file and publishes `finishedRecordingURL` when the take has audio.
    /// A pause does not call this.
    func goDormant() {
        endTake(playHaptic: true)
    }

    /// The session listens on one device. The other one keeps the mic closed.
    func setOtherDeviceLive(_ live: Bool) {
        otherDeviceIsLive = live
        if live {
            endTake(playHaptic: false)
            statusNote = "Voice is still on your other device."
        } else if statusNote == "Voice is still on your other device." {
            statusNote = ""
        }
    }

    /// Status line while the mic is down. Empty clears it.
    func showIdleLine(_ text: String) {
        guard !isListening, !wantsMic else { return }
        captionFinal = text.trimmingCharacters(in: .whitespacesAndNewlines)
        captionVolatile = ""
        if captionFinal.isEmpty {
            spokenLine = ""
        }
    }

    /// Parakeet's line, once the holding sentence is done. Does not cover a live partial.
    func noteServerCaption(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !isSpeaking else { return }
        guard captionFinal != trimmed else { return }
        captionFinal = trimmed
        captionVolatile = ""
    }

    /// Parakeet's line, when it differs. Does not cover the sentence being spoken.
    func replaceUtteranceText(id: String, with text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        guard let index = utterances.firstIndex(where: { $0.id == id }) else { return }
        guard utterances[index].text != trimmed else { return }
        utterances[index].text = trimmed
        if !isSpeaking {
            captionFinal = trimmed
            captionVolatile = ""
        }
    }

    func consumeUtterance(id: String) -> VoiceUtterance? {
        guard let index = utterances.firstIndex(where: { $0.id == id }) else { return nil }
        return utterances.remove(at: index)
    }

    /// Hands the session the file from the last take and clears it.
    func consumeFinishedRecording() -> URL? {
        let url = finishedRecordingURL
        finishedRecordingURL = nil
        return url
    }

    /// The voice model's sentence. The caption can show now. Audio waits for the Mac clip.
    func speakModelLine(id _: String, text: String, opening: Bool) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !answerOwnsSpeaker, !trimmed.isEmpty else { return }
        captionFinal = trimmed
        captionVolatile = ""
        spokenLine = trimmed
        if opening {
            speaker.allowHoldingLine()
        }
    }

    /// Answer sentence from the Personal Agent. Stops whatever is still playing.
    /// The Mac clip is the only thing that speaks it.
    func speakAnswer(id _: String, text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        answerOwnsSpeaker = true
        speaker.stopPlayback()
        captionFinal = trimmed
        captionVolatile = ""
        spokenLine = trimmed
    }

    func playReturnedAudio(
        chunkID: String,
        lineID: String,
        pcmLE16: Data,
        sampleRate: Double,
        role: VoicePlaybackRole,
        line: String
    ) async {
        if (role == .answer || role == .company) && !line.isEmpty && (role == .answer || !answerOwnsSpeaker) {
            captionFinal = line
            captionVolatile = ""
            spokenLine = line
        }
        await speaker.playReturnedAudio(
            chunkID: chunkID,
            lineID: lineID,
            pcmLE16: pcmLE16,
            sampleRate: sampleRate,
            role: role,
            line: line
        )
    }

    /// Summary landed. Soft haptic only while this device is in the foreground.
    func noteSummarySaved() {
        guard UIApplication.shared.applicationState == .active else { return }
        YLHaptics.voiceSaved()
    }

    func resetPlayedChunks() {
        speaker.resetPlayedChunks()
    }

    // MARK: Open and close

    private func endTake(playHaptic: Bool) {
        let was = isListening || wantsMic
        wantsMic = false
        isListening = false
        isHearing = false
        openTask?.cancel()
        closeAndPublish()
        speaker.stopPlayback()
        if playHaptic && was {
            YLHaptics.medium()
        }
    }

    private func openMic(token: Int) async {
        guard token == micToken, wantsMic, !Task.isCancelled else { return }
        let allowed = await AVAudioApplication.requestRecordPermission()
        guard token == micToken, wantsMic, !Task.isCancelled else { return }
        guard allowed else {
            wantsMic = false
            readiness = .unavailable("The microphone is turned off for Yan Levin, so the mic stays off.")
            return
        }

        var input: AVAudioFormat?
        var attempts = 0
        while input == nil {
            attempts += 1
            do {
                input = try await speaker.activateMic()
            } catch VoiceAudioError.superseded {
                if token == micToken, wantsMic, !Task.isCancelled, attempts < 4 { continue }
                if token == micToken, wantsMic {
                    wantsMic = false
                    readiness = .unavailable("The microphone didn't start, so the mic stays off.")
                }
                closeAndPublish()
                return
            } catch {
                guard token == micToken else { return }
                wantsMic = false
                readiness = .unavailable("The microphone didn't start, so the mic stays off.")
                closeAndPublish()
                return
            }
        }
        guard let input else { return }
        engineUp = true
        guard token == micToken, wantsMic, !Task.isCancelled else {
            closeAndPublish()
            return
        }
        do {
            let file = try TakeFile(input: input)
            take = file
            takeBox.set(file)
            let box = takeBox
            speaker.installTap { buffer in
                box.write(buffer)
            }
        } catch {
            closeAndPublish()
            guard token == micToken else { return }
            wantsMic = false
            readiness = .unavailable("The microphone didn't start, so the mic stays off.")
            return
        }
        guard token == micToken, wantsMic, !Task.isCancelled else {
            closeAndPublish()
            return
        }
        isListening = true
        readiness = .ready
        statusNote = ""
        YLHaptics.tap()
    }

    /// Closes the WAV and, if this take started the engine, stops it.
    /// `stopEngine` deactivates the session off the main thread.
    private func closeAndPublish() {
        if let url = closeTake() {
            finishedRecordingURL = url
        }
    }

    private func closeTake() -> URL? {
        speaker.removeTap()
        takeBox.set(nil)
        let url = take?.finish()
        take = nil
        if engineUp {
            engineUp = false
            speaker.stopEngine()
        }
        return url
    }

    private func lineDidStart(_ line: String) {
        guard !line.isEmpty else { return }
        spokenLine = line
        captionFinal = line
        captionVolatile = ""
    }
}

private enum MicFileError: Error {
    case failed
}

/// One WAV. The audio thread only appends. The file URL is published after `finish`.
private final class TakeFile: @unchecked Sendable {
    private let lock = NSLock()
    private var file: AVAudioFile?
    private var converter: AVAudioConverter?
    private let format: AVAudioFormat
    private let url: URL
    private var frames: AVAudioFramePosition = 0

    init(input: AVAudioFormat) throws {
        guard let format = AVAudioFormat(
            commonFormat: .pcmFormatInt16,
            sampleRate: 16_000,
            channels: 1,
            interleaved: true
        ) else {
            throw MicFileError.failed
        }
        guard let converter = AVAudioConverter(from: input, to: format) else {
            throw MicFileError.failed
        }
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("yl-voice", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let url = folder.appendingPathComponent("take-\(UUID().uuidString).wav")
        self.format = format
        self.url = url
        self.converter = converter
        let settings: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatLinearPCM),
            AVSampleRateKey: 16_000,
            AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsFloatKey: false,
            AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsNonInterleaved: false,
        ]
        self.file = try AVAudioFile(
            forWriting: url,
            settings: settings,
            commonFormat: .pcmFormatInt16,
            interleaved: true
        )
    }

    func write(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        let file = self.file
        let converter = self.converter
        lock.unlock()
        guard let file, let converter, let clip = Self.convert(buffer, using: converter, to: format) else { return }
        do {
            try file.write(from: clip)
            lock.lock()
            frames += AVAudioFramePosition(clip.frameLength)
            lock.unlock()
        } catch {
            // A bad buffer does not end the take.
        }
    }

    /// Closes the WAV. Nil when the take never got a sample.
    func finish() -> URL? {
        lock.lock()
        let open = file
        file = nil
        converter = nil
        let frames = self.frames
        let url = self.url
        lock.unlock()
        // Releasing `open` closes the file and writes the WAV header.
        _ = open
        guard frames > 0 else {
            try? FileManager.default.removeItem(at: url)
            return nil
        }
        return url
    }

    /// Keeps the converter's resampler state. Resetting every buffer clicks the file.
    private static func convert(
        _ input: AVAudioPCMBuffer,
        using converter: AVAudioConverter,
        to format: AVAudioFormat
    ) -> AVAudioPCMBuffer? {
        let ratio = format.sampleRate / max(input.format.sampleRate, 1)
        let capacity = AVAudioFrameCount((Double(input.frameLength) * ratio).rounded(.up)) + 32
        guard let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: max(capacity, 1)) else {
            return nil
        }
        var error: NSError?
        var fed = false
        converter.convert(to: output, error: &error) { _, status in
            if fed {
                status.pointee = .noDataNow
                return nil
            }
            fed = true
            status.pointee = .haveData
            return input
        }
        if error != nil || output.frameLength == 0 { return nil }
        return output
    }
}

private final class TakeBox: @unchecked Sendable {
    private let lock = NSLock()
    private var take: TakeFile?

    func set(_ take: TakeFile?) {
        lock.lock()
        self.take = take
        lock.unlock()
    }

    func write(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        let take = self.take
        lock.unlock()
        take?.write(buffer)
    }
}
