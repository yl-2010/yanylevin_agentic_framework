import Foundation

/// Location reports the Mac has not taken yet, oldest first. They are on disk,
/// so they outlive the app, and one report never pushes out another.
actor LocationOutbox {
    enum Answer { case taken, refused, failed }

    private struct Item: Codable {
        var id = UUID()
        var fix: AgentPhoneLocation
    }

    /// About a day offline.
    static let limit = 300
    private static let retryAfter: Duration = .seconds(60)
    static let addressWait: TimeInterval = 5

    private let file: URL
    private let send: @Sendable (AgentPhoneLocation) async -> Answer
    private var items: [Item]
    private var sending = false
    /// The report whose address is being looked up, and since when.
    private var lookups: [UUID: Date] = [:]
    private var retry: Task<Void, Never>?

    init(
        file: URL = URL.applicationSupportDirectory.appending(path: "location-outbox.json"),
        send: @escaping @Sendable (AgentPhoneLocation) async -> Answer
    ) {
        self.file = file
        self.send = send
        let saved = try? Data(contentsOf: file)
        items = saved.flatMap { try? JSONDecoder().decode([Item].self, from: $0) } ?? []
    }

    var waiting: [AgentPhoneLocation] { items.map(\.fix) }

    /// With `needsAddress`, the report waits a moment for `update`.
    @discardableResult
    func add(_ fix: AgentPhoneLocation, needsAddress: Bool = false) -> UUID {
        // Sitting still without a network needs one heartbeat, the newest.
        if let last = items.last?.fix, last.source == "periodic", fix.source == "periodic", last.fixAt == fix.fixAt {
            items.removeLast()
        }
        let item = Item(fix: fix)
        items.append(item)
        if needsAddress { lookups[item.id] = Date() }
        if items.count > Self.limit {
            // Arrivals and departures go last.
            items.remove(at: items.firstIndex { $0.fix.visitKind == nil } ?? 0)
        }
        save()
        return item.id
    }

    /// Puts the address on a report that is still waiting.
    func update(_ id: UUID, _ fix: AgentPhoneLocation) {
        lookups[id] = nil
        guard let index = items.firstIndex(where: { $0.id == id }) else { return }
        items[index].fix = fix
        save()
    }

    /// Sends until the list is empty, a send fails, or the next one waits for its address. A call during a send
    /// returns at once, and the running one takes the new report too.
    func flush() async {
        guard !sending else { return }
        sending = true
        defer { sending = false }
        retry?.cancel()
        retry = nil
        while let next = items.first {
            if let since = lookups[next.id], Date().timeIntervalSince(since) < Self.addressWait { return }
            if await send(next.fix) == .failed {
                if !items.isEmpty { retryLater() }
                return
            }
            items.removeAll { $0.id == next.id }
            save()
        }
    }

    func clear() {
        retry?.cancel()
        retry = nil
        items = []
        lookups = [:]
        try? FileManager.default.removeItem(at: file)
    }

    private func retryLater() {
        retry = Task { [weak self] in
            try? await Task.sleep(for: Self.retryAfter)
            guard !Task.isCancelled else { return }
            await self?.retryNow()
        }
    }

    private func retryNow() async {
        // So that `flush` does not cancel the task it runs in.
        retry = nil
        await flush()
    }

    private func save() {
        guard !items.isEmpty else {
            try? FileManager.default.removeItem(at: file)
            return
        }
        do {
            try FileManager.default.createDirectory(
                at: file.deletingLastPathComponent(), withIntermediateDirectories: true
            )
            // Reports come in while the phone is locked.
            try JSONEncoder().encode(items)
                .write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            var file = file
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try file.setResourceValues(values)
        } catch {
            NSLog("LocationOutbox: %@", error.localizedDescription)
        }
    }
}
