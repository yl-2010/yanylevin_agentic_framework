import AVFoundation
import Foundation
import WatchKit

/// Push to talk on the watch. One 16 kHz mono 16-bit WAV, same shape as the phone's `TakeFile`.
/// A click when the file opens. A different tap when it closes. Backgrounding throws the file away.
@MainActor
final class WatchVoiceMic {
    private(set) var isOpen = false
    var onOpenChange: ((Bool) -> Void)?

    private let speaker = WatchVoiceSpeaker()
    private var take: WatchTakeFile?
    private var box = WatchTakeBox()
    private var openTask: Task<Void, Never>?
    private var token = 0
    private var wants = false
    private var engineUp = false
    private var interruption: NSObjectProtocol?

    init() {
        interruption = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] note in
            let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            guard raw == AVAudioSession.InterruptionType.began.rawValue else { return }
            Task { @MainActor in
                self?.discard()
            }
        }
    }

    deinit {
        if let interruption {
            NotificationCenter.default.removeObserver(interruption)
        }
    }

    func playReply(_ data: Data) async -> Bool {
        guard !wants, !isOpen else { return false }
        return await speaker.play(data)
    }

    func stopPlayback() {
        speaker.stop()
    }

    var onReplyFinished: (() -> Void)? {
        get { speaker.onFinished }
        set { speaker.onFinished = newValue }
    }

    func start() {
        guard !isOpen, !wants else { return }
        stopPlayback()
        token += 1
        let mine = token
        wants = true
        setOpen(true)
        openTask?.cancel()
        openTask = Task { await open(mine) }
    }

    /// Closes the file. Nil when the take never got a sample.
    func stop() -> URL? {
        let was = isOpen || wants
        wants = false
        openTask?.cancel()
        setOpen(false)
        let url = close()
        if was { WKInterfaceDevice.current().play(.directionUp) }
        return url
    }

    /// Background, or the audio session getting taken. The file is not posted.
    func discard() {
        guard let url = stop() else { return }
        try? FileManager.default.removeItem(at: url)
    }

    private func open(_ mine: Int) async {
        guard mine == token, wants, !Task.isCancelled else { return }
        let allowed = await AVAudioApplication.requestRecordPermission()
        guard mine == token, wants, !Task.isCancelled else { return }
        guard allowed else {
            wants = false
            setOpen(false)
            return
        }
        let input: AVAudioFormat
        do {
            input = try await speaker.activateMic()
        } catch WatchMicError.superseded {
            guard mine == token else { return }
            wants = false
            setOpen(false)
            close()
            return
        } catch {
            guard mine == token else { return }
            wants = false
            setOpen(false)
            close()
            return
        }
        engineUp = true
        guard mine == token, wants, !Task.isCancelled else {
            close()
            return
        }
        do {
            let file = try WatchTakeFile(input: input)
            take = file
            box.set(file)
            let box = box
            try speaker.installTap(format: input) { buffer in
                box.write(buffer)
            }
        } catch {
            close()
            guard mine == token else { return }
            wants = false
            setOpen(false)
            return
        }
        guard mine == token, wants, !Task.isCancelled else {
            close()
            return
        }
        setOpen(true)
        WKInterfaceDevice.current().play(.click)
    }

    private func close() -> URL? {
        speaker.removeTap()
        box.set(nil)
        let url = take?.finish()
        take = nil
        if engineUp {
            engineUp = false
            speaker.stopEngine()
        }
        return url
    }

    private func setOpen(_ value: Bool) {
        guard isOpen != value else { return }
        isOpen = value
        onOpenChange?(value)
    }
}

/// Plays one reply WAV. The haptic fires when the player starts, matching the phone's first sound.
@MainActor
final class WatchVoiceSpeaker: NSObject, AVAudioPlayerDelegate {
    var onFinished: (() -> Void)?

    /// Built after the session is play-and-record. An engine created at launch
    /// has no input, and `start` aborts on watchOS.
    private var engine: AVAudioEngine?
    private var tapInstalled = false
    private var player: AVAudioPlayer?
    private var playToken = 0

    func play(_ data: Data) async -> Bool {
        guard data.starts(with: Data("RIFF".utf8)) else { return false }
        stop()
        playToken += 1
        let mine = playToken
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("yl-watch-reply-\(UUID().uuidString).wav")
        do {
            try data.write(to: url, options: .atomic)
            try await WatchAudioSession.activate(record: false)
        } catch {
            try? FileManager.default.removeItem(at: url)
            return false
        }
        guard mine == playToken else {
            try? FileManager.default.removeItem(at: url)
            return false
        }
        do {
            let player = try AVAudioPlayer(contentsOf: url)
            player.delegate = self
            player.numberOfLoops = 0
            player.volume = 1
            player.prepareToPlay()
            guard player.play() else {
                try? FileManager.default.removeItem(at: url)
                return false
            }
            self.player = player
            WKInterfaceDevice.current().play(.retry)
            return true
        } catch {
            try? FileManager.default.removeItem(at: url)
            return false
        }
    }

    func stop() {
        playToken += 1
        player?.stop()
        player = nil
        WatchAudioSession.deactivate()
    }

    func activateMic() async throws -> AVAudioFormat {
        try await WatchAudioSession.activate(record: true)
        if engine?.isRunning == true { engine?.stop() }
        engine = nil
        let engine = AVAudioEngine()
        engine.prepare()
        let format = engine.inputNode.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw WatchMicError.noInput
        }
        self.engine = engine
        return format
    }

    /// Tap first, then start. Installing a tap on an already running watch engine aborts.
    func installTap(
        format: AVAudioFormat,
        _ handler: @escaping @Sendable (AVAudioPCMBuffer) -> Void
    ) throws {
        guard let engine else { throw WatchMicError.noInput }
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw WatchMicError.noInput
        }
        let input = engine.inputNode
        if tapInstalled {
            input.removeTap(onBus: 0)
            tapInstalled = false
        }
        if engine.isRunning { engine.stop() }
        input.installTap(onBus: 0, bufferSize: 2048, format: format) { buffer, _ in
            guard let copy = WatchPCM.copy(buffer) else { return }
            handler(copy)
        }
        tapInstalled = true
        engine.prepare()
        try engine.start()
    }

    func removeTap() {
        guard tapInstalled, let engine else {
            tapInstalled = false
            return
        }
        engine.inputNode.removeTap(onBus: 0)
        tapInstalled = false
    }

    func stopEngine() {
        removeTap()
        if engine?.isRunning == true { engine?.stop() }
        engine = nil
        WatchAudioSession.deactivate()
    }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor in
            guard self.player === player else { return }
            self.player = nil
            WatchAudioSession.deactivate()
            self.onFinished?()
        }
    }
}

private enum WatchMicError: Error {
    case noInput
    /// A newer session change replaced this one before it ran.
    case superseded
}

/// Category and `setActive` share one queue. A tap used to deactivate on one
/// queue and activate on another, and AVAudioEngine aborts when those overlap.
private enum WatchAudioSession {
    private static let work = Work()

    static func activate(record: Bool) async throws {
        try await work.activate(record: record)
    }

    static func deactivate() {
        work.deactivate()
    }

    private final class Work: @unchecked Sendable {
        private let queue = DispatchQueue(label: "yl.watch.audio-session")
        private let lock = NSLock()
        private var ticket = 0

        func activate(record: Bool) async throws {
            let mine = bump()
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                queue.async {
                    guard self.isCurrent(mine) else {
                        cont.resume(throwing: WatchMicError.superseded)
                        return
                    }
                    do {
                        try self.apply(record: record, active: true)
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
                try? self.apply(record: false, active: false)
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

        private func apply(record: Bool, active: Bool) throws {
            let session = AVAudioSession.sharedInstance()
            if !active {
                try session.setActive(false, options: .notifyOthersOnDeactivation)
                return
            }
            if record {
                try session.setCategory(.playAndRecord, mode: .default)
            } else {
                try session.setCategory(.playback, mode: .default)
            }
            try session.setActive(true)
        }
    }
}

private enum WatchPCM {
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
            for channel in 0..<channels {
                dst[channel].update(from: src[channel], count: count)
            }
            return out
        }
        return nil
    }
}

private enum WatchTakeError: Error {
    case failed
}

/// One WAV. The audio thread only appends. The URL is returned after `finish`.
private final class WatchTakeFile: @unchecked Sendable {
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
            throw WatchTakeError.failed
        }
        guard let converter = AVAudioConverter(from: input, to: format) else {
            throw WatchTakeError.failed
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
            return
        }
    }

    func finish() -> URL? {
        lock.lock()
        let open = file
        file = nil
        converter = nil
        let frames = self.frames
        let url = self.url
        lock.unlock()
        _ = open
        guard frames > 0 else {
            try? FileManager.default.removeItem(at: url)
            return nil
        }
        return url
    }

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

private final class WatchTakeBox: @unchecked Sendable {
    private let lock = NSLock()
    private var take: WatchTakeFile?

    func set(_ take: WatchTakeFile?) {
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
