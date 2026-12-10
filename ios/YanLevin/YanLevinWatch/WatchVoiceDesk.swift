import Foundation

struct WatchVoiceReply: Identifiable, Equatable, Decodable {
    var id: String
    var summary: String
    var audioUrl: String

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

/// Posts this watch's WAV and polls the same desk the phone uses.
/// A card is published only after this watch has the RIFF file in Caches.
@MainActor
final class WatchVoiceDesk {
    var onDesk: ((String?, String?, [WatchVoiceReply], Bool) -> Void)?
    var onUploadSettled: (() -> Void)?
    var onPlayback: ((String?) -> Void)?

    private var token: String?
    private var active = false
    private var dismissed = Set<String>()
    private var pollTask: Task<Void, Never>?
    private var deskStatus: String?
    private var deskAgents: String?
    private var latest: [WatchVoiceReply] = []
    private var localFiles: [String: URL] = [:]
    private var downloading = Set<String>()
    private var cacheGeneration = 0
    private var playGeneration = 0
    private var playing: String?
    private var fetches: [UUID: Task<Void, Never>] = [:]

    private let pollWait: UInt64 = 2_000_000_000
    /// State is a small JSON GET. The shared client waits 120s, which holds the watch radio.
    private let stateTimeout: TimeInterval = 12

    func attach(token: String?) {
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
        kick()
    }

    func setActive(_ value: Bool) {
        active = value
        if value {
            kick()
        } else {
            pollTask?.cancel()
            pollTask = nil
            for task in fetches.values { task.cancel() }
            fetches.removeAll()
            downloading.removeAll()
        }
    }

    func upload(file: URL) {
        let token = self.token
        Task { [weak self] in
            defer {
                try? FileManager.default.removeItem(at: file)
                self?.onUploadSettled?()
            }
            guard let self, let token, !token.isEmpty else { return }
            do {
                let (body, contentType) = try Self.multipart(file: file)
                let _: WatchRecordingResponse = try await APIClient.shared.upload(
                    "api/home/agent/voice/recording",
                    data: body,
                    headers: ["Content-Type": contentType],
                    bearer: token
                )
            } catch {
                return
            }
            await self.pollOnce()
        }
    }

    func dismiss(id: String) {
        let trimmed = id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        dismissed.insert(trimmed)
        forget(trimmed)
        if playing == trimmed { stopPlayback() }
        guard let token, !token.isEmpty else { return }
        Task { await self.postDismiss(trimmed, token: token) }
    }

    func play(_ reply: WatchVoiceReply, with mic: WatchVoiceMic) {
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
                self.forget(id)
                self.publish()
                return
            }
            guard generation == self.playGeneration else { return }
            guard data.starts(with: Data("RIFF".utf8)) else {
                self.forget(id)
                self.publish()
                return
            }
            let started = await mic.playReply(data)
            guard generation == self.playGeneration else {
                if started { mic.stopPlayback() }
                return
            }
            if started {
                self.playing = id
                self.onPlayback?(id)
            }
        }
    }

    func stopPlayback() {
        playGeneration += 1
        playing = nil
        onPlayback?(nil)
    }

    private func kick() {
        guard active, token?.isEmpty == false else { return }
        if pollTask != nil { return }
        let handle = WatchPollHandle()
        let task = Task { [weak self] in
            await self?.pollLoop()
            self?.noteFinished(handle.task)
        }
        handle.task = task
        pollTask = task
    }

    private func noteFinished(_ task: Task<Void, Never>?) {
        guard let task, pollTask == task else { return }
        pollTask = nil
        if !task.isCancelled, active, token?.isEmpty == false {
            kick()
        }
    }

    private func pollLoop() async {
        while !Task.isCancelled {
            guard active, token?.isEmpty == false else { break }
            await pollOnce()
            if Task.isCancelled { break }
            try? await Task.sleep(nanoseconds: pollWait)
        }
    }

    private func pollOnce() async {
        guard active, let token, !token.isEmpty else { return }
        do {
            let state: WatchPushState = try await APIClient.shared.request(
                "api/home/agent/voice/state",
                bearer: token,
                timeout: stateTimeout
            )
            guard active, !Task.isCancelled, self.token == token else { return }
            deskStatus = state.status
            deskAgents = state.agents
            latest = (state.replies ?? []).filter { reply in
                !reply.id.isEmpty && !dismissed.contains(reply.id)
            }
            prune(keeping: Set(latest.map(\.id)))
            publish()
            for reply in latest where localFiles[reply.id] == nil {
                startDownload(reply)
            }
        } catch {
            return
        }
    }

    /// Hands the screen only replies whose wav is already in Caches.
    /// `awaitingAudio` keeps the working orb up while a listed wav is still downloading.
    private func publish() {
        let ready = latest.filter { localFiles[$0.id] != nil }
        let awaitingAudio = latest.contains { reply in
            localFiles[reply.id] == nil
                && !reply.audioUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
        onDesk?(deskStatus, deskAgents, ready, awaitingAudio)
    }

    private func startDownload(_ reply: WatchVoiceReply) {
        guard active else { return }
        let id = reply.id
        guard !dismissed.contains(id), localFiles[id] == nil, downloading.insert(id).inserted else { return }
        let audioUrl = reply.audioUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !audioUrl.isEmpty, let token, !token.isEmpty else {
            downloading.remove(id)
            return
        }
        let generation = cacheGeneration
        let fetchID = UUID()
        let task = Task { [weak self] in
            guard let self else { return }
            defer {
                self.fetches[fetchID] = nil
                if self.cacheGeneration == generation {
                    self.downloading.remove(id)
                }
            }
            guard self.active else { return }
            do {
                let (data, http) = try await self.loadAudio(audioUrl, token: token)
                guard self.active, !Task.isCancelled else { return }
                guard self.cacheGeneration == generation, self.token == token else { return }
                guard !self.dismissed.contains(id) else { return }
                guard self.latest.contains(where: { $0.id == id }) else { return }
                guard (200..<300).contains(http.statusCode), data.starts(with: Data("RIFF".utf8)) else {
                    return
                }
                let url = try self.writeFile(id: id, data: data)
                guard self.cacheGeneration == generation, !self.dismissed.contains(id) else {
                    try? FileManager.default.removeItem(at: url)
                    return
                }
                self.localFiles[id] = url
                self.publish()
            } catch {
                return
            }
        }
        fetches[fetchID] = task
    }

    private func writeFile(id: String, data: Data) throws -> URL {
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

    private func forget(_ id: String) {
        guard let url = localFiles.removeValue(forKey: id) else { return }
        try? FileManager.default.removeItem(at: url)
    }

    private func prune(keeping ids: Set<String>) {
        for id in Array(localFiles.keys) where !ids.contains(id) {
            forget(id)
        }
    }

    private func clearCachedAudio() {
        let wipe = deskStatus != nil || !latest.isEmpty || !localFiles.isEmpty
        cacheGeneration += 1
        downloading.removeAll()
        latest = []
        deskStatus = nil
        deskAgents = nil
        for id in Array(localFiles.keys) {
            forget(id)
        }
        if wipe { publish() }
    }

    private func postDismiss(_ id: String, token: String) async {
        do {
            let (_, http) = try await APIClient.shared.requestRaw(
                "api/home/agent/voice/replies/\(id)/dismiss",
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
        request.timeoutInterval = 20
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

    /// Same multipart shape as the phone. `device` is `watch`. The desk ignores that field.
    private static func multipart(file: URL) throws -> (Data, String) {
        let boundary = "ylvoice\(UUID().uuidString.replacingOccurrences(of: "-", with: ""))"
        let bytes = try Data(contentsOf: file)
        var body = Data()
        func line(_ text: String) {
            body.append(Data(text.utf8))
        }
        line("--\(boundary)\r\n")
        line("Content-Disposition: form-data; name=\"audio\"; filename=\"recording.wav\"\r\n")
        line("Content-Type: audio/wav\r\n\r\n")
        body.append(bytes)
        line("\r\n")
        line("--\(boundary)\r\n")
        line("Content-Disposition: form-data; name=\"device\"\r\n\r\n")
        line("watch\r\n")
        line("--\(boundary)--\r\n")
        return (body, "multipart/form-data; boundary=\(boundary)")
    }
}

private final class WatchPollHandle {
    var task: Task<Void, Never>?
}

private struct WatchPushState: Decodable {
    var status: String?
    var agents: String?
    var replies: [WatchVoiceReply]?
}

private struct WatchRecordingResponse: Decodable {
    var id: String?
    var transcript: String?
}
