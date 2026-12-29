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

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        summary = try container.decodeIfPresent(String.self, forKey: .summary) ?? ""
        audioUrl = try container.decodeIfPresent(String.self, forKey: .audioUrl) ?? ""
    }
}

/// Push-to-talk client. Posts one finished recording and polls the desk.
/// The wav goes into Caches before the card appears. A tap plays that file.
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
    private var cacheGeneration = 0
    private var pollTask: Task<Void, Never>?
    private var deskStatus: String?
    private var deskAgents: String?
    private var latestReplies: [VoiceReply] = []
    private var localFiles: [String: URL] = [:]
    private var downloading = Set<String>()

    var hasToken: Bool {
        guard let token else { return false }
        return !token.isEmpty
    }

    private init() {}

    func attach(surface: VoiceSession, token: String?, device: VoiceDeviceKind) {
        self.surface = surface
        self.device = device
        let trimmed = token?.trimmingCharacters(in: .whitespacesAndNewlines)
        let next = (trimmed?.isEmpty == false) ? trimmed : nil
        if next != self.token {
            self.token = next
            clearCachedAudio()
        }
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
    /// already tells the Mac it is `phone` or `pad`, plus `modelChoice` as the
    /// chat sends it. A later pick does not change a recording that was sent.
    func upload(file: URL, modelChoice: AgentModelChoice?) {
        let token = self.token
        let device = self.device.rawValue
        let surface = self.surface
        Task { [weak self] in
            defer {
                try? FileManager.default.removeItem(at: file)
                surface?.noteUploadSettled()
            }
            guard let self, let token, !token.isEmpty else { return }
            do {
                let (body, contentType) = try Self.multipart(file: file, device: device, modelChoice: modelChoice)
                let _: VoiceRecordingResponse = try await APIClient.shared.upload(
                    "api/home/agent/voice/recording",
                    data: body,
                    headers: ["Content-Type": contentType],
                    bearer: token
                )
            } catch {
                // The next poll picks up a reply if the Mac took the file.
            }
            await self.pollOnce()
        }
    }

    /// Swipe. The card is already gone locally. Tell the Mac.
    func dismiss(id: String) {
        let trimmed = id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        dismissed.insert(trimmed)
        forgetFile(trimmed)
        if playingReply == trimmed {
            stopPlayback()
        }
        guard let token, !token.isEmpty else { return }
        Task { await self.postDismiss(trimmed, token: token) }
    }

    /// Tap on a card. Plays the wav already in Caches. Refuses while the orb
    /// is recording. The haptic is the speaker's, when that file starts.
    func play(_ reply: VoiceReply) {
        guard surface?.recording == false else { return }
        guard let url = localFiles[reply.id] else { return }
        playGeneration += 1
        let generation = playGeneration
        let id = reply.id
        Task { [weak self] in
            guard let self else { return }
            let data: Data
            do {
                data = try Data(contentsOf: url)
            } catch {
                self.forgetFile(id)
                self.publishDesk()
                return
            }
            guard generation == self.playGeneration else { return }
            guard self.surface?.recording == false else { return }
            guard data.starts(with: Data("RIFF".utf8)) else {
                self.forgetFile(id)
                self.publishDesk()
                return
            }
            let started = await VoiceCapture.shared.speaker.playReply(
                data: data,
                mime: "audio/wav",
                sampleRate: Self.wavSampleRate(data)
            )
            guard generation == self.playGeneration else {
                if started { VoiceCapture.shared.speaker.stopReply() }
                return
            }
            if started {
                self.playingReply = id
                self.surface?.notePlayback(id)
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
            guard !Task.isCancelled, self.token == token else { return }
            deskStatus = state.status
            deskAgents = state.agents
            latestReplies = (state.replies ?? []).filter { reply in
                !reply.id.isEmpty && !dismissed.contains(reply.id)
            }
            pruneCache(keeping: Set(latestReplies.map(\.id)))
            publishDesk()
            for reply in latestReplies where localFiles[reply.id] == nil {
                startDownload(reply)
            }
        } catch {
            return
        }
    }

    /// Hands the session only replies whose wav is already in Caches.
    /// `awaitingAudio` keeps rubik up while a listed wav is still downloading.
    private func publishDesk() {
        let ready = latestReplies.filter { localFiles[$0.id] != nil }
        let awaitingAudio = latestReplies.contains { reply in
            localFiles[reply.id] == nil
                && !reply.audioUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
        surface?.applyDesk(
            status: deskStatus,
            agents: deskAgents,
            replies: ready,
            awaitingAudio: awaitingAudio
        )
    }

    private func startDownload(_ reply: VoiceReply) {
        let id = reply.id
        guard !dismissed.contains(id), localFiles[id] == nil, downloading.insert(id).inserted else { return }
        let audioUrl = reply.audioUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !audioUrl.isEmpty, let token, !token.isEmpty else {
            downloading.remove(id)
            return
        }
        let generation = cacheGeneration
        Task { [weak self] in
            guard let self else { return }
            defer {
                if self.cacheGeneration == generation {
                    self.downloading.remove(id)
                }
            }
            do {
                let (data, http) = try await self.loadAudio(audioUrl, token: token)
                guard self.cacheGeneration == generation, self.token == token else { return }
                guard !self.dismissed.contains(id) else { return }
                guard self.latestReplies.contains(where: { $0.id == id }) else { return }
                guard (200..<300).contains(http.statusCode), data.starts(with: Data("RIFF".utf8)) else {
                    return
                }
                let url = try self.writeReplyFile(id: id, data: data)
                guard self.cacheGeneration == generation, !self.dismissed.contains(id) else {
                    try? FileManager.default.removeItem(at: url)
                    return
                }
                self.localFiles[id] = url
                self.publishDesk()
            } catch {
                return
            }
        }
    }

    private func writeReplyFile(id: String, data: Data) throws -> URL {
        let name = id.filter { $0.isLetter || $0.isNumber || $0 == "-" }
        guard !name.isEmpty else { throw APIError.offline("Bad reply") }
        let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("yl-voice-replies", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let url = dir.appendingPathComponent("\(name).wav")
        try data.write(to: url, options: .atomic)
        let stored = try Data(contentsOf: url)
        guard stored == data, stored.starts(with: Data("RIFF".utf8)) else {
            try? FileManager.default.removeItem(at: url)
            throw APIError.decoding
        }
        return url
    }

    private func forgetFile(_ id: String) {
        guard let url = localFiles.removeValue(forKey: id) else { return }
        try? FileManager.default.removeItem(at: url)
    }

    private func pruneCache(keeping ids: Set<String>) {
        for id in Array(localFiles.keys) where !ids.contains(id) {
            forgetFile(id)
        }
    }

    private func clearCachedAudio() {
        let wipeDesk = deskStatus != nil || !latestReplies.isEmpty || !localFiles.isEmpty
        cacheGeneration += 1
        downloading.removeAll()
        latestReplies = []
        deskStatus = nil
        deskAgents = nil
        for id in Array(localFiles.keys) {
            forgetFile(id)
        }
        if wipeDesk {
            publishDesk()
        }
    }

    /// Sample rate from a PCM wav header. Dan's files are 24 kHz.
    private static func wavSampleRate(_ data: Data) -> Double? {
        guard data.count >= 28 else { return nil }
        let bytes = [UInt8](data.subdata(in: 24..<28))
        let rate = UInt32(bytes[0])
            | (UInt32(bytes[1]) << 8)
            | (UInt32(bytes[2]) << 16)
            | (UInt32(bytes[3]) << 24)
        guard rate > 0 else { return nil }
        return Double(rate)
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
    static func multipart(file: URL, device: String, modelChoice: AgentModelChoice?) throws -> (Data, String) {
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
        if let modelChoice {
            line("--\(boundary)\r\n")
            line("Content-Disposition: form-data; name=\"modelChoice\"\r\n\r\n")
            body.append(try JSONEncoder().encode(modelChoice))
            line("\r\n")
        }
        line("--\(boundary)--\r\n")
        return (body, "multipart/form-data; boundary=\(boundary)")
    }
}

private final class PollHandle {
    var task: Task<Void, Never>?
}

private struct VoicePushState: Decodable {
    var status: String?
    /// Voice threads and the reply wav. The watch ignores this field.
    var agents: String?
    var replies: [VoiceReply]?
}

private struct VoiceRecordingResponse: Decodable {
    var id: String?
    var transcript: String?
}
