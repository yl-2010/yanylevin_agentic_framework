import AVFoundation
import Combine
import Foundation

/// Which spoken line a buffer belongs to.
/// The first sound is the voice model's first sentence. Later sentences from
/// that model use company. The answer is the Personal Agent's spoken line.
enum VoicePlaybackRole: Equatable {
    case firstSound
    /// More lines while Grok is still working. Not the answer.
    case company
    case answer
}

/// Records one push-to-talk file, and plays the Mac's reply file.
/// Session category changes stay on `AudioSessionWork`, off the main thread.
/// The engine methods below stay so the capture file can still open a mic tap.
@MainActor
final class VoiceSpeaker: NSObject, ObservableObject, AVAudioPlayerDelegate {
    @Published private(set) var spokenLine = ""
    @Published private(set) var isSpeaking = false

    /// Fires when a line's first audible buffer is handed to the player.
    var onLineStarted: ((String, VoicePlaybackRole) -> Void)?
    var onSpeakingChange: ((Bool) -> Void)?
    /// The reply file reached the end, or the player stopped on its own.
    var onReplyFinished: (() -> Void)?

    private enum AudioIntent {
        case idle
        case record
        case play
    }

    private var audioIntent: AudioIntent = .idle
    private var fileGeneration = 0
    private var playToken = 0
    private var recorder: AVAudioRecorder?
    private var recordingURL: URL?
    private var replyPlayer: AVAudioPlayer?
    private var replyFile: URL?

    private let engine = AVAudioEngine()
    private let player = AVAudioPlayerNode()
    private let sessionWork = AudioSessionWork()
    private var playFormat: AVAudioFormat
    private let tapBox = TapBox()

    private var playerConnected = false
    private var voiceProcessingSet = false
    private var tapInstalled = false
    private var micUp = false
    private var playingBuffer = false
    private var playGeneration = 0
    private var nextToken = 0
    private var queued: [Queued] = []
    private var inflight: [Queued] = []
    private var startedTokens = Set<Int>()
    private var openLines: [OpenLine] = []
    private var playedChunks = Set<String>()
    /// Stop cut the holding line. A late Mac clip for that line does not come back.
    private var holdingCut = false

    private struct OpenLine {
        var id: String
        var role: VoicePlaybackRole
        var line: String
        var started = false
    }

    private struct Queued {
        var token: Int
        var buffer: AVAudioPCMBuffer
        var role: VoicePlaybackRole
        var lineID: String
        var line: String
        var firesStart: Bool
    }

    override init() {
        playFormat = Self.floatFormat(48_000)
        super.init()
    }

    /// True while a push-to-talk file is open. Reply playback refuses this.
    var isFileRecording: Bool {
        recorder?.isRecording == true || audioIntent == .record
    }

    /// True when Mac audio is playing or queued. Waiting on a clip is silence.
    var isAudible: Bool {
        isSpeaking || playingBuffer || !queued.isEmpty
    }

    /// A new holding line may play. `stopPlayback` had closed the previous one.
    func allowHoldingLine() {
        holdingCut = false
    }

    // MARK: Push-to-talk file

    /// Opens the mic and writes 16 kHz mono PCM to a wav file. No timers.
    /// Returns false when permission is denied or a newer tap already won.
    func beginFileRecording() async -> Bool {
        audioIntent = .record
        fileGeneration += 1
        let gen = fileGeneration
        stopReply()
        stopPlayback()
        stopEngine()
        let allowed = await AVAudioApplication.requestRecordPermission()
        guard gen == fileGeneration, audioIntent == .record else { return false }
        guard allowed else {
            audioIntent = .idle
            return false
        }
        do {
            try await sessionWork.activateFileRecord()
        } catch {
            guard gen == fileGeneration, audioIntent == .record else { return false }
            audioIntent = .idle
            return false
        }
        guard gen == fileGeneration, audioIntent == .record else { return false }
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("yl-voice-\(UUID().uuidString).wav")
        do {
            let recorder = try Self.makeRecorder(url)
            guard recorder.prepareToRecord(), recorder.record() else {
                sessionWork.deactivate()
                audioIntent = .idle
                return false
            }
            guard gen == fileGeneration, audioIntent == .record else {
                recorder.stop()
                try? FileManager.default.removeItem(at: recorder.url)
                return false
            }
            self.recorder = recorder
            recordingURL = recorder.url
            return true
        } catch {
            sessionWork.deactivate()
            audioIntent = .idle
            return false
        }
    }

    /// Stops the file and returns it when there is more than a header.
    func endFileRecording() -> URL? {
        fileGeneration += 1
        let recorder = self.recorder
        recorder?.stop()
        let url = recorder?.url ?? recordingURL
        self.recorder = nil
        recordingURL = nil
        if audioIntent == .record {
            audioIntent = .idle
            sessionWork.deactivate()
        }
        guard let url else { return nil }
        let size = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.intValue ?? 0
        // A header with no samples is not a recording.
        guard size > 44 else {
            try? FileManager.default.removeItem(at: url)
            return nil
        }
        return url
    }

    /// Drops the open file. Does not upload it.
    func cancelFileRecording() {
        fileGeneration += 1
        let url = recorder?.url ?? recordingURL
        recorder?.stop()
        recorder = nil
        recordingURL = nil
        if audioIntent == .record {
            audioIntent = .idle
            sessionWork.deactivate()
        }
        if let url {
            try? FileManager.default.removeItem(at: url)
        }
    }

    /// Plays one reply file from the Mac. The haptic fires when `play` starts,
    /// not when the bytes are requested. A recording tap wins and this returns false.
    func playReply(data: Data, mime: String?, sampleRate: Double?) async -> Bool {
        guard audioIntent != .record, recorder == nil else { return false }
        guard !data.isEmpty else { return false }
        stopReply()
        audioIntent = .play
        playToken += 1
        let token = playToken
        guard let file = Self.writePlayable(data, mime: mime, sampleRate: sampleRate) else {
            if audioIntent == .play, token == playToken { audioIntent = .idle }
            return false
        }
        do {
            try await sessionWork.activate(mic: false)
        } catch {
            try? FileManager.default.removeItem(at: file)
            if audioIntent == .play, token == playToken { audioIntent = .idle }
            return false
        }
        guard token == playToken, audioIntent == .play, recorder == nil else {
            try? FileManager.default.removeItem(at: file)
            return false
        }
        do {
            let player = try AVAudioPlayer(contentsOf: file)
            player.delegate = self
            player.prepareToPlay()
            guard player.play() else {
                try? FileManager.default.removeItem(at: file)
                if audioIntent == .play { audioIntent = .idle }
                return false
            }
            replyPlayer = player
            replyFile = file
            YLHaptics.voiceFirstSound()
            return true
        } catch {
            try? FileManager.default.removeItem(at: file)
            if audioIntent == .play, token == playToken { audioIntent = .idle }
            return false
        }
    }

    func stopReply() {
        playToken += 1
        replyPlayer?.stop()
        replyPlayer = nil
        if let replyFile {
            try? FileManager.default.removeItem(at: replyFile)
            self.replyFile = nil
        }
        if audioIntent == .play {
            audioIntent = .idle
            sessionWork.deactivate()
        }
    }

    fileprivate func finishReply(_ player: AVAudioPlayer) {
        guard replyPlayer === player else { return }
        replyPlayer = nil
        if let replyFile {
            try? FileManager.default.removeItem(at: replyFile)
            self.replyFile = nil
        }
        if audioIntent == .play {
            audioIntent = .idle
            sessionWork.deactivate()
        }
        onReplyFinished?()
    }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully _: Bool) {
        Task { @MainActor in
            self.finishReply(player)
        }
    }

    private static func makeRecorder(_ url: URL) throws -> AVAudioRecorder {
        let wav: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatLinearPCM),
            AVSampleRateKey: 16_000,
            AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsFloatKey: false,
        ]
        if let recorder = try? AVAudioRecorder(url: url, settings: wav) {
            return recorder
        }
        let m4a = url.deletingPathExtension().appendingPathExtension("m4a")
        let aac: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
            AVSampleRateKey: 16_000,
            AVNumberOfChannelsKey: 1,
            AVEncoderBitRateKey: 64_000,
        ]
        return try AVAudioRecorder(url: m4a, settings: aac)
    }

    private static func writePlayable(_ data: Data, mime: String?, sampleRate: Double?) -> URL? {
        let kind = (mime ?? "").lowercased()
        let rate = Int(sampleRate ?? 0)
        if kind.contains("pcm") || kind.contains("l16") || kind.contains("raw") {
            let wav = wavWrapped(data, sampleRate: rate > 0 ? rate : 24_000)
            return writeTemp(wav, ext: "wav")
        }
        if data.starts(with: Data("RIFF".utf8)) {
            return writeTemp(data, ext: "wav")
        }
        if data.starts(with: Data("ID3".utf8)) || kind.contains("mpeg") || kind.contains("mp3") {
            return writeTemp(data, ext: "mp3")
        }
        if isM4A(data) || kind.contains("mp4") || kind.contains("m4a") || kind.contains("aac") {
            return writeTemp(data, ext: "m4a")
        }
        if kind.contains("caf") || data.starts(with: Data("caff".utf8)) {
            return writeTemp(data, ext: "caf")
        }
        if kind.contains("wav") {
            return writeTemp(data, ext: "wav")
        }
        let wav = wavWrapped(data, sampleRate: rate > 0 ? rate : 24_000)
        return writeTemp(wav, ext: "wav")
    }

    private static func isM4A(_ data: Data) -> Bool {
        guard data.count > 8 else { return false }
        return data.subdata(in: 4..<8) == Data("ftyp".utf8)
    }

    private static func wavWrapped(_ pcm: Data, sampleRate: Int) -> Data {
        let rate = sampleRate > 0 ? sampleRate : 24_000
        let channels: UInt16 = 1
        let bits: UInt16 = 16
        let byteRate = UInt32(rate) * UInt32(channels) * UInt32(bits / 8)
        let blockAlign = channels * (bits / 8)
        var data = Data()
        func ascii(_ text: String) {
            data.append(Data(text.utf8))
        }
        func u32(_ value: UInt32) {
            var le = value.littleEndian
            withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
        }
        func u16(_ value: UInt16) {
            var le = value.littleEndian
            withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
        }
        ascii("RIFF")
        u32(UInt32(36 + pcm.count))
        ascii("WAVE")
        ascii("fmt ")
        u32(16)
        u16(1)
        u16(channels)
        u32(UInt32(rate))
        u32(byteRate)
        u16(blockAlign)
        u16(bits)
        ascii("data")
        u32(UInt32(pcm.count))
        data.append(pcm)
        return data
    }

    private static func writeTemp(_ data: Data, ext: String) -> URL? {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("yl-reply-\(UUID().uuidString).\(ext)")
        do {
            try data.write(to: url, options: .atomic)
            return url
        } catch {
            return nil
        }
    }

    /// Little-endian Int16 mono from the Mac. Haru is 24 kHz, then resampled
    /// to the session rate. `chunkID` is dropped if it already played. Later
    /// chunks of the same sentence append. The system voice is not a fallback.
    func playReturnedAudio(
        chunkID: String,
        lineID: String,
        pcmLE16: Data,
        sampleRate: Double,
        role: VoicePlaybackRole,
        line: String
    ) async {
        guard !pcmLE16.isEmpty else { return }
        guard playedChunks.insert(chunkID).inserted else { return }
        if role == .firstSound, holdingCut { return }
        if !micUp {
            do {
                try await sessionWork.activate(mic: false)
            } catch {
                return
            }
        }
        do {
            try ensureEngine()
        } catch {
            return
        }
        guard let buffer = floatBuffer(pcmLE16, sampleRate: sampleRate > 0 ? sampleRate : 24_000) else { return }

        let text = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if let index = openLines.firstIndex(where: { $0.role == role && $0.id == lineID }) {
            if !text.isEmpty { openLines[index].line = text }
            let fires = !openLines[index].started && VoicePCM.isAudible(buffer) && !lineHasStart(lineID, role: role)
            enqueue(buffer, role: role, lineID: lineID, line: openLines[index].line, firesStart: fires)
            return
        }
        openLines.append(OpenLine(id: lineID, role: role, line: text))
        enqueue(buffer, role: role, lineID: lineID, line: text, firesStart: VoicePCM.isAudible(buffer))
    }

    func stopPlayback() {
        stopQueuedAudio(cutHolding: true)
    }

    /// The model yielded while the caller was in the frame. Drop what is queued.
    /// The next model frame can still play.
    func stopModelAudio() {
        stopQueuedAudio(cutHolding: false)
    }

    private func stopQueuedAudio(cutHolding: Bool) {
        playGeneration += 1
        queued.removeAll()
        inflight.removeAll()
        startedTokens.removeAll()
        openLines.removeAll()
        if cutHolding { holdingCut = true }
        playingBuffer = false
        player.stop()
        setSpeaking(false)
    }

    func resetPlayedChunks() {
        playedChunks.removeAll()
    }

    // MARK: Mic engine

    /// Session is play-and-record, speaker unless a headset is already the route.
    /// Returns the input format. The tap is not installed yet.
    func activateMic() async throws -> AVAudioFormat {
        try await sessionWork.activate(mic: true)
        if engine.isRunning { engine.stop() }
        enableVoiceProcessing()
        adoptHardwareFormat()
        engine.prepare()
        try engine.start()
        micUp = true
        adoptHardwareFormat()
        let format = engine.inputNode.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw VoiceAudioError.noInput
        }
        return format
    }

    func installTap(_ handler: @escaping @Sendable (AVAudioPCMBuffer) -> Void) {
        tapBox.set(handler)
        let input = engine.inputNode
        if tapInstalled {
            input.removeTap(onBus: 0)
            tapInstalled = false
        }
        let format = input.outputFormat(forBus: 0)
        input.installTap(onBus: 0, bufferSize: 2048, format: format) { [tapBox] buffer, _ in
            guard let copy = VoicePCM.copy(buffer) else { return }
            tapBox.call(copy)
        }
        tapInstalled = true
    }

    func removeTap() {
        tapBox.set(nil)
        guard tapInstalled else { return }
        engine.inputNode.removeTap(onBus: 0)
        tapInstalled = false
    }

    func stopEngine() {
        removeTap()
        if engine.isRunning { engine.stop() }
        micUp = false
        sessionWork.deactivate()
    }

    // MARK: Playback queue

    private var currentPlayingID: String?

    private func lineHasStart(_ lineID: String, role: VoicePlaybackRole) -> Bool {
        queued.contains { $0.lineID == lineID && $0.role == role && $0.firesStart }
            || inflight.contains { $0.lineID == lineID && $0.role == role && $0.firesStart }
    }

    private func enqueue(
        _ buffer: AVAudioPCMBuffer,
        role: VoicePlaybackRole,
        lineID: String,
        line: String,
        firesStart: Bool
    ) {
        guard buffer.frameLength > 0 else { return }
        nextToken += 1
        queued.append(Queued(
            token: nextToken,
            buffer: buffer,
            role: role,
            lineID: lineID,
            line: line,
            firesStart: firesStart
        ))
        pump()
    }

    private func pump() {
        guard !queued.isEmpty else {
            if inflight.isEmpty {
                playingBuffer = false
                retireFinishedLines()
                setSpeaking(false)
            }
            return
        }
        do {
            try ensureEngine()
        } catch {
            return
        }
        let gen = playGeneration
        while !queued.isEmpty {
            let item = queued.removeFirst()
            let startsNow = inflight.isEmpty
            inflight.append(item)
            player.scheduleBuffer(item.buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
                Task { @MainActor in
                    guard let self, gen == self.playGeneration else { return }
                    self.finishScheduled(item.token)
                }
            }
            if startsNow {
                beginIfNeeded(item)
            }
        }
        playingBuffer = !inflight.isEmpty
        if playingBuffer && !player.isPlaying {
            player.play()
        }
    }

    private func finishScheduled(_ token: Int) {
        guard let index = inflight.firstIndex(where: { $0.token == token }) else { return }
        inflight.remove(at: index)
        if let head = inflight.first {
            beginIfNeeded(head)
            return
        }
        playingBuffer = false
        retireFinishedLines()
        pump()
    }

    private func beginIfNeeded(_ item: Queued) {
        guard startedTokens.insert(item.token).inserted else { return }
        currentPlayingID = item.lineID
        guard item.firesStart else { return }
        if let index = openLines.firstIndex(where: { $0.id == item.lineID && $0.role == item.role }) {
            openLines[index].started = true
        }
        setSpeaking(true)
        if !item.line.isEmpty {
            spokenLine = item.line
        }
        switch item.role {
        case .firstSound:
            YLHaptics.voiceFirstSound()
        case .company:
            break
        case .answer:
            YLHaptics.voiceAnswer()
        }
        onLineStarted?(item.line, item.role)
    }

    private func retireFinishedLines() {
        openLines.removeAll { line in
            guard line.started else { return false }
        if line.id == currentPlayingID && playingBuffer { return false }
        if inflight.contains(where: { $0.lineID == line.id }) { return false }
        return !queued.contains { $0.lineID == line.id }
        }
    }

    private func setSpeaking(_ value: Bool) {
        guard isSpeaking != value else { return }
        isSpeaking = value
        onSpeakingChange?(value)
    }

    private func ensureEngine() throws {
        if micUp {
            if !engine.isRunning { try engine.start() }
            adoptHardwareFormat()
            return
        }
        if !engine.isRunning {
            adoptHardwareFormat()
            engine.prepare()
            try engine.start()
        }
        adoptHardwareFormat()
    }

    private func adoptHardwareFormat() {
        let rate = hardwareRate()
        guard rate > 0 else { return }
        if playerConnected && abs(playFormat.sampleRate - rate) < 1 {
            return
        }
        if !inflight.isEmpty { return }
        let restart = engine.isRunning && !micUp && !tapInstalled
        if restart { engine.stop() }
        playFormat = Self.floatFormat(rate)
        if !playerConnected {
            engine.attach(player)
            playerConnected = true
        } else {
            engine.disconnectNodeOutput(player)
        }
        engine.connect(player, to: engine.mainMixerNode, format: playFormat)
        if restart {
            engine.prepare()
            try? engine.start()
        }
    }

    private func hardwareRate() -> Double {
        if engine.isRunning {
            let mixer = engine.mainMixerNode.outputFormat(forBus: 0).sampleRate
            if mixer > 0 { return mixer }
            let output = engine.outputNode.outputFormat(forBus: 0).sampleRate
            if output > 0 { return output }
        }
        let session = AVAudioSession.sharedInstance().sampleRate
        if session > 0 { return session }
        return 48_000
    }

    private static func floatFormat(_ sampleRate: Double) -> AVAudioFormat {
        AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: sampleRate,
            channels: 1,
            interleaved: false
        )!
    }

    private func enableVoiceProcessing() {
        guard !voiceProcessingSet else { return }
        voiceProcessingSet = true
        try? engine.inputNode.setVoiceProcessingEnabled(true)
    }

    private func floatBuffer(_ pcm: Data, sampleRate: Double) -> AVAudioPCMBuffer? {
        let frames = pcm.count / MemoryLayout<Int16>.size
        guard frames > 0, pcm.count == frames * 2 else { return nil }
        let rate = sampleRate > 0 ? sampleRate : 24_000
        guard let format = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: rate,
            channels: 1,
            interleaved: false
        ), let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames)),
        let dst = buffer.floatChannelData else { return nil }
        buffer.frameLength = AVAudioFrameCount(frames)
        var samples = [Int16](repeating: 0, count: frames)
        pcm.withUnsafeBytes { raw in
            samples.withUnsafeMutableBytes { dest in
                dest.copyBytes(from: raw.prefix(frames * 2))
            }
        }
        for i in 0..<frames {
            dst[0][i] = Float(samples[i]) / 32768
        }
        return renderComplete(buffer)
    }

    private func renderComplete(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        if samePlayFormat(buffer.format) { return buffer }
        guard let converter = AVAudioConverter(from: buffer.format, to: playFormat) else { return nil }
        return convert(buffer, using: converter, flush: true)
    }

    private func convert(
        _ input: AVAudioPCMBuffer,
        using converter: AVAudioConverter,
        flush: Bool
    ) -> AVAudioPCMBuffer? {
        let ratio = playFormat.sampleRate / max(input.format.sampleRate, 1)
        let capacity = AVAudioFrameCount((Double(max(input.frameLength, 1)) * ratio).rounded(.up)) + 512
        guard let output = AVAudioPCMBuffer(pcmFormat: playFormat, frameCapacity: max(capacity, 512)) else {
            return nil
        }
        output.frameLength = output.frameCapacity
        var error: NSError?
        var fed = false
        converter.convert(to: output, error: &error) { _, status in
            if fed {
                status.pointee = flush ? .endOfStream : .noDataNow
                return nil
            }
            fed = true
            status.pointee = .haveData
            return input
        }
        if error != nil || output.frameLength == 0 { return nil }
        return output
    }

    private func samePlayFormat(_ format: AVAudioFormat) -> Bool {
        format.sampleRate == playFormat.sampleRate
            && format.channelCount == playFormat.channelCount
            && format.commonFormat == playFormat.commonFormat
            && format.isInterleaved == playFormat.isInterleaved
    }

}

enum VoiceAudioError: Error {
    case noInput
    /// A newer session change replaced this one before it ran.
    case superseded
}

/// Category and `setActive` run off the main thread. The newest request wins,
/// so a hang-up cannot deactivate a call that already replaced it.
private final class AudioSessionWork: @unchecked Sendable {
    private let queue = DispatchQueue(label: "yl.voice.audio-session")
    private let lock = NSLock()
    private var ticket = 0

    func activate(mic: Bool) async throws {
        let mine = bump()
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            queue.async {
                guard self.isCurrent(mine) else {
                    cont.resume(throwing: VoiceAudioError.superseded)
                    return
                }
                do {
                    try self.apply(mic: mic, active: true)
                    cont.resume()
                } catch {
                    cont.resume(throwing: error)
                }
            }
        }
    }

    /// File capture. Measurement mode, so the clip is the mic and not a voice-chat mix.
    func activateFileRecord() async throws {
        let mine = bump()
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            queue.async {
                guard self.isCurrent(mine) else {
                    cont.resume(throwing: VoiceAudioError.superseded)
                    return
                }
                do {
                    try self.applyFileRecord()
                    cont.resume()
                } catch {
                    cont.resume(throwing: error)
                }
            }
        }
    }

    func deactivate() {
        let mine = bump()
        queue.async {
            guard self.isCurrent(mine) else { return }
            try? self.apply(mic: false, active: false)
        }
    }

    private func bump() -> Int {
        lock.lock()
        ticket += 1
        let mine = ticket
        lock.unlock()
        return mine
    }

    private func isCurrent(_ mine: Int) -> Bool {
        lock.lock()
        let current = ticket == mine
        lock.unlock()
        return current
    }

    private func apply(mic: Bool, active: Bool) throws {
        let session = AVAudioSession.sharedInstance()
        if !active {
            try session.setActive(false, options: .notifyOthersOnDeactivation)
            return
        }
        try? session.setPreferredSampleRate(48_000)
        try? session.setPreferredIOBufferDuration(0.02)
        if mic {
            try session.setCategory(
                .playAndRecord,
                mode: .voiceChat,
                options: [.defaultToSpeaker, .duckOthers, .allowBluetoothHFP]
            )
        } else {
            try session.setCategory(.playback, mode: .spokenAudio, options: [.duckOthers])
        }
        try session.setActive(true)
    }

    private func applyFileRecord() throws {
        let session = AVAudioSession.sharedInstance()
        try? session.setPreferredSampleRate(16_000)
        try? session.setPreferredIOBufferDuration(0.02)
        try session.setCategory(
            .playAndRecord,
            mode: .measurement,
            options: [.defaultToSpeaker, .allowBluetoothHFP]
        )
        try session.setActive(true)
    }
}

enum VoicePCM {
    static func copy(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        let frames = buffer.frameLength
        guard frames > 0, let out = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: frames) else {
            return nil
        }
        out.frameLength = frames
        let channels = Int(buffer.format.channelCount)
        let count = Int(frames)
        if let src = buffer.floatChannelData, let dst = out.floatChannelData {
            for channel in 0..<channels {
                dst[channel].update(from: src[channel], count: count)
            }
            return out
        }
        if let src = buffer.int16ChannelData, let dst = out.int16ChannelData {
            let stride = max(Int(buffer.stride), 1)
            for channel in 0..<channels {
                dst[channel].update(from: src[channel], count: count * stride)
            }
            return out
        }
        return nil
    }

    static func convert(
        _ input: AVAudioPCMBuffer,
        using converter: AVAudioConverter,
        to format: AVAudioFormat
    ) -> AVAudioPCMBuffer? {
        let ratio = format.sampleRate / max(input.format.sampleRate, 1)
        let capacity = AVAudioFrameCount((Double(input.frameLength) * ratio).rounded(.up)) + 32
        guard let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: max(capacity, 1)) else {
            return nil
        }
        converter.reset()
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

    static func rms(_ buffer: AVAudioPCMBuffer) -> Float {
        let frames = Int(buffer.frameLength)
        guard frames > 0 else { return 0 }
        var sum: Float = 0
        if let samples = buffer.floatChannelData {
            for i in 0..<frames {
                let sample = samples[0][i]
                sum += sample * sample
            }
            return (sum / Float(frames)).squareRoot()
        }
        if let samples = buffer.int16ChannelData {
            for i in 0..<frames {
                let sample = Float(samples[0][i]) / 32768
                sum += sample * sample
            }
            return (sum / Float(frames)).squareRoot()
        }
        return 1
    }

    static func isAudible(_ buffer: AVAudioPCMBuffer) -> Bool {
        let level = rms(buffer)
        if level == 1 && buffer.floatChannelData == nil && buffer.int16ChannelData == nil {
            return true
        }
        return level >= 0.015
    }

    /// Mono Int16 little-endian. Float input is scaled. Int16 input is copied.
    static func pcm16(_ buffer: AVAudioPCMBuffer) -> Data {
        let frames = Int(buffer.frameLength)
        guard frames > 0 else { return Data() }
        if let samples = buffer.int16ChannelData {
            return Data(bytes: samples[0], count: frames * MemoryLayout<Int16>.size)
        }
        guard let samples = buffer.floatChannelData else { return Data() }
        var data = Data(count: frames * MemoryLayout<Int16>.size)
        data.withUnsafeMutableBytes { raw in
            let dst = raw.bindMemory(to: Int16.self)
            for i in 0..<frames {
                let sample = max(-1 as Float, min(1, samples[0][i]))
                dst[i] = Int16(sample * 32767)
            }
        }
        return data
    }
}

private final class TapBox: @unchecked Sendable {
    private let lock = NSLock()
    private var handler: (@Sendable (AVAudioPCMBuffer) -> Void)?

    func set(_ handler: (@Sendable (AVAudioPCMBuffer) -> Void)?) {
        lock.lock()
        self.handler = handler
        lock.unlock()
    }

    func call(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        let handler = self.handler
        lock.unlock()
        handler?(buffer)
    }
}
