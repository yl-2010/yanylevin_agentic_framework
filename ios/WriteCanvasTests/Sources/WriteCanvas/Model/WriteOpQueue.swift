import Foundation

/// One gesture's ops waiting for `POST /pages/:id/ops`.
struct WriteQueuedCall: Codable, Equatable {
    var pageId: String
    var call: String
    var baseRev: Int
    var ops: [WriteOp]
    var enqueued: Date
}

/// Ops that have not reached the server yet, oldest first. Every change is
/// written to disk before it returns, so the queue survives an app kill and a
/// reinstall over the old build (the app container is kept) and replays on launch.
final class WriteOpQueue {
    let fileURL: URL
    private(set) var calls: [WriteQueuedCall]

    init(directory: URL = WriteLocalStore.defaultDirectory) {
        fileURL = directory.appendingPathComponent("op-queue.json")
        calls = WriteLocalStore.readJSON([WriteQueuedCall].self, at: fileURL) ?? []
    }

    var isEmpty: Bool { calls.isEmpty }

    func calls(forPage pageId: String) -> [WriteQueuedCall] {
        calls.filter { $0.pageId == pageId }
    }

    func enqueue(_ call: WriteQueuedCall) {
        if let i = calls.firstIndex(where: { $0.call == call.call && $0.pageId == call.pageId }) {
            calls[i].ops += call.ops
        } else {
            calls.append(call)
        }
        persist()
    }

    func first(forPage pageId: String) -> WriteQueuedCall? {
        calls.first { $0.pageId == pageId }
    }

    /// Takes off what the server answered for. Ops that joined the call while it
    /// was being sent stay in the queue.
    func remove(sent: WriteQueuedCall) {
        guard let i = calls.firstIndex(where: { $0.call == sent.call && $0.pageId == sent.pageId }),
              calls[i].ops.starts(with: sent.ops) else { return }
        calls[i].ops.removeFirst(sent.ops.count)
        if calls[i].ops.isEmpty { calls.remove(at: i) }
        persist()
    }

    func remove(call: String, pageId: String) {
        calls.removeAll { $0.call == call && $0.pageId == pageId }
        persist()
    }

    private func persist() {
        try? WriteLocalStore.writeJSON(calls, to: fileURL)
    }
}
