import Foundation

/// One spoken reply from `GET api/home/agent/voice/state`.
struct VoiceReply: Identifiable, Equatable {
    var id: String
    var summary: String
    var audioUrl: String
}

extension VoiceReply: Decodable {
    private enum CodingKeys: String, CodingKey {
        case id, summary, audioUrl
    }

    init(id: String, summary: String, audioUrl: String) {
        self.id = id
        self.summary = summary
        self.audioUrl = audioUrl
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        summary = try container.decodeIfPresent(String.self, forKey: .summary) ?? ""
        audioUrl = try container.decodeIfPresent(String.self, forKey: .audioUrl) ?? ""
    }
}

/// Push-to-talk client. Posts one finished recording, polls reply cards, and
/// plays a reply file with the same bearer as `POST api/home/agent/message`.
/// The phone does not stream frames and does not speak with the system voice.
@MainActor
final class VoiceStore {
    static let shared = VoiceStore()

    private static let pollWait: UInt64 = 2_000_000_000

    private weak var surface: VoiceSession?
    private var token: String?
    private var device: VoiceDeviceKind = .current
    private var foreground = true
    private var dismissed = Set<String>()
    private var playGeneration = 0
    private var pollTask: Task<Void, Never>?

    var hasToken: Bool {
        guard let token else { return false }
        return !token.isEmpty
    }

    private init() {}

    func attach(surface: VoiceSession, token: String?, device: VoiceDeviceKind) {
        self.surface = surface
        self.device = device
        let trimmed = token?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.token = (trimmed?.isEmpty == false) ? trimmed : nil
        if self.token == nil {
            pollTask?.cancel()
            pollTask = nil
            return
        }
        kickPoll()
    }

    func setForeground(_ value: Bool) {
        foreground = value
        if value {
            kickPoll()
        } else {
            pollTask?.cancel()
            pollTask = nil
        }
    }

    /// Second tap. Multipart field `audio`, plus `device` when this phone
    /// already tells the Mac it is `phone` or `pad`.
    func upload(file: URL) {
        let token = self.token
        let device = self.device.rawValue
        Task { [weak self] in
            defer { try? FileManager.default.removeItem(at: file) }
            guard let self, let token, !token.isEmpty else { return }
            do {
                let (body, contentType) = try Self.multipart(file: file, device: device)
                let _: VoiceRecordingResponse = try await APIClient.shared.upload(
                    "api/home/agent/voice/recording",
                    data: body,
                    headers: ["Content-Type": contentType],
                    bearer: token
                )
            } catch {
                // The orb is already gray. The next poll picks up a reply if the Mac took the file.
            }
            await self.pollOnce()
        }
    }

    func refresh() {
        Task { await pollOnce() }
    }

    /// Swipe. The card is already gone locally. Tell the Mac.
    func dismiss(id: String) {
        let trimmed = id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        dismissed.insert(trimmed)
        if playingReply == trimmed {
            stopPlayback()
        }
        guard let token, !token.isEmpty else { return }
        Task { await self.postDismiss(trimmed, token: token) }
    }

    /// Tap on a card. Refuses while the orb is recording. The haptic is the
    /// speaker's, when the file actually starts.
    func play(_ reply: VoiceReply) {
        guard surface?.recording == false else { return }
        let audioUrl = reply.audioUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !audioUrl.isEmpty, let token, !token.isEmpty else { return }
        playGeneration += 1
        let generation = playGeneration
        let id = reply.id
        Task { [weak self] in
            guard let self else { return }
            do {
                let (data, http) = try await self.loadAudio(audioUrl, token: token)
                guard generation == self.playGeneration else { return }
                guard self.surface?.recording == false else { return }
                guard (200..<300).contains(http.statusCode), !data.isEmpty else { return }
                let rate = Double(http.value(forHTTPHeaderField: "X-Sample-Rate") ?? "")
                let mime = http.value(forHTTPHeaderField: "Content-Type")
                let started = await VoiceCapture.shared.speaker.playReply(
                    data: data,
                    mime: mime,
                    sampleRate: rate > 0 ? rate : nil
                )
                guard generation == self.playGeneration else {
                    if started { VoiceCapture.shared.speaker.stopReply() }
                    return
                }
                if started {
                    self.playingReply = id
                    self.surface?.notePlayback(id)
                }
            } catch {
                return
            }
        }
    }

    func stopPlayback() {
        playGeneration += 1
        playingReply = nil
        VoiceCapture.shared.speaker.stopReply()
        surface?.notePlayback(nil)
    }

    private var playingReply: String?

    // MARK: Poll

    private func kickPoll() {
        guard foreground, hasToken else { return }
        if pollTask != nil { return }
        let handle = PollHandle()
        let task = Task { [weak self] in
            await self?.pollLoop()
            self?.notePollFinished(handle.task)
        }
        handle.task = task
        pollTask = task
    }

    private func notePollFinished(_ task: Task<Void, Never>?) {
        guard let task, pollTask == task else { return }
        pollTask = nil
        if !task.isCancelled, foreground, hasToken {
            kickPoll()
        }
    }

    private func pollLoop() async {
        while !Task.isCancelled {
            guard foreground, hasToken else { break }
            await pollOnce()
            if Task.isCancelled { break }
            try? await Task.sleep(nanoseconds: Self.pollWait)
        }
    }

    private func pollOnce() async {
        guard let token, !token.isEmpty else { return }
        do {
            let state: VoicePushState = try await APIClient.shared.request(
                "api/home/agent/voice/state",
                bearer: token
            )
            let rows = (state.replies ?? []).filter { reply in
                !reply.id.isEmpty && !dismissed.contains(reply.id)
            }
            surface?.showReplies(rows)
        } catch {
            return
        }
    }

    private func postDismiss(_ id: String, token: String) async {
        let path = "api/home/agent/voice/replies/\(id)/dismiss"
        do {
            let (_, http) = try await APIClient.shared.requestRaw(
                path,
                method: "POST",
                bearer: token
            )
            if http.statusCode == 401 { return }
        } catch {
            return
        }
    }

    private func loadAudio(_ audioUrl: String, token: String) async throws -> (Data, HTTPURLResponse) {
        guard let url = Self.audioURL(audioUrl) else { throw APIError.offline("Bad URL") }
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw APIError.decoding }
        return (data, http)
    }

    private static func audioURL(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let url = URL(string: trimmed),
           let scheme = url.scheme?.lowercased(),
           scheme == "https" || scheme == "http",
           url.host != nil {
            return url
        }
        return APIClient.makeURL(path: trimmed)
    }

    /// `device` is the same phone or pad value the voice calls already post.
    private static func multipart(file: URL, device: String) throws -> (Data, String) {
        let boundary = "ylvoice\(UUID().uuidString.replacingOccurrences(of: "-", with: ""))"
        let bytes = try Data(contentsOf: file)
        let m4a = file.pathExtension.lowercased() == "m4a"
        let filename = m4a ? "recording.m4a" : "recording.wav"
        let mime = m4a ? "audio/mp4" : "audio/wav"
        var body = Data()
        func line(_ text: String) {
            body.append(Data(text.utf8))
        }
        line("--\(boundary)\r\n")
        line("Content-Disposition: form-data; name=\"audio\"; filename=\"\(filename)\"\r\n")
        line("Content-Type: \(mime)\r\n\r\n")
        body.append(bytes)
        line("\r\n")
        if !device.isEmpty {
            line("--\(boundary)\r\n")
            line("Content-Disposition: form-data; name=\"device\"\r\n\r\n")
            line("\(device)\r\n")
        }
        line("--\(boundary)--\r\n")
        return (body, "multipart/form-data; boundary=\(boundary)")
    }
}

private final class PollHandle {
    var task: Task<Void, Never>?
}

private struct VoicePushState: Decodable {
    var replies: [VoiceReply]?
}

private struct VoiceRecordingResponse: Decodable {
    var id: String?
    var transcript: String?
}
