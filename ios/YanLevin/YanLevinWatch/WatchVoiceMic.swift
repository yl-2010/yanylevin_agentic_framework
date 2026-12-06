import AVFoundation
import Foundation
import WatchKit

/// Push to talk on the watch. A WAV file. The desk turns it into 16 kHz mono.
/// A click when the file opens. A different tap when it closes. Backgrounding throws the file away.
@MainActor
final class WatchVoiceMic {
    private(set) var isOpen = false
    var onOpenChange: ((Bool) -> Void)?

    private let speaker = WatchVoiceSpeaker()
    private var recorder: AVAudioRecorder?
    private var recordURL: URL?
    private var openTask: Task<Void, Never>?
    private var token = 0
    private var wants = false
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
        let take: WatchRecorder.Take
        do {
            take = try await WatchRecorder.start()
        } catch WatchMicError.superseded {
            guard mine == token else { return }
            wants = false
            setOpen(false)
            return
        } catch {
            guard mine == token else { return }
            wants = false
            setOpen(false)
            WatchAudioSession.deactivate()
            return
        }
        guard mine == token, wants, !Task.isCancelled else {
            take.recorder.stop()
            try? FileManager.default.removeItem(at: take.url)
            WatchAudioSession.deactivate()
            return
        }
        recorder = take.recorder
        recordURL = take.url
        setOpen(true)
        WKInterfaceDevice.current().play(.click)
    }

    /// Stops the recorder. Nil when the take never got a sample.
    private func close() -> URL? {
        let recorder = self.recorder
        let url = recordURL
        self.recorder = nil
        recordURL = nil
        let seconds = recorder?.currentTime ?? 0
        recorder?.stop()
        WatchAudioSession.deactivate()
        guard let url, seconds > 0.05 else {
            if let url { try? FileManager.default.removeItem(at: url) }
            return nil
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
/// queue and activate on another.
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
                // `.playAndRecord` builds an engine graph. watchOS has no input
                // node, and Initialize aborts. Record-only does not.
                try session.setCategory(.record, mode: .default)
            } else {
                try session.setCategory(.playback, mode: .default)
            }
            try session.setActive(true)
        }
    }
}

/// Records with `AVAudioRecorder`. The watch has no `AVAudioEngine` input node,
/// and building that graph aborts in `Initialize`.
private enum WatchRecorder {
    struct Take {
        let recorder: AVAudioRecorder
        let url: URL
    }

    static func start() async throws -> Take {
        try await WatchAudioSession.activate(record: true)
        let folder = FileManager.default.temporaryDirectory
            .appendingPathComponent("yl-voice", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let url = folder.appendingPathComponent("take-\(UUID().uuidString).wav")
        let recorder = try make(url)
        guard recorder.record() else { throw WatchMicError.noInput }
        return Take(recorder: recorder, url: url)
    }

    /// 16 kHz matches the phone. The watch hardware may refuse it, so 44.1 and 48 are next.
    /// The desk converts whatever arrives to 16 kHz mono.
    private static func make(_ url: URL) throws -> AVAudioRecorder {
        var last: Error = WatchMicError.noInput
        for rate in [16_000.0, 44_100.0, 48_000.0] {
            let settings: [String: Any] = [
                AVFormatIDKey: Int(kAudioFormatLinearPCM),
                AVSampleRateKey: rate,
                AVNumberOfChannelsKey: 1,
                AVLinearPCMBitDepthKey: 16,
                AVLinearPCMIsFloatKey: false,
                AVLinearPCMIsBigEndianKey: false,
            ]
            do {
                let recorder = try AVAudioRecorder(url: url, settings: settings)
                guard recorder.prepareToRecord() else { continue }
                return recorder
            } catch {
                last = error
            }
        }
        throw last
    }
}
