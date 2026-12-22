import Foundation

/// An object's copy before a call touched it. `object == nil` means the call created it.
struct WriteBefore: Codable, Equatable {
    var id: String
    var object: WriteObject?
}

/// One of the iPad's own calls, with what it changed and what was there before.
/// Entries loaded from server history carry no ops or befores; they undo on the server only.
struct WriteUndoEntry: Codable, Equatable {
    var call: String
    var ops: [WriteOp]
    var before: [WriteBefore]
    /// `undo:<call>` once undone; redo is an undo of this id.
    var undoCall: String?

    var isServerOnly: Bool { ops.isEmpty && before.isEmpty }

    /// Ops that reverse this call locally. An object that changed again since
    /// the call (an agent moved it, say) is left alone, the same rule the server uses.
    func inverseOps(current: (String) -> WriteObject?) -> (ops: [WriteOp], skipped: [String]) {
        var after: [String: WriteObject?] = [:]
        for op in ops {
            switch op {
            case .put(let o, _): after[op.objectId] = .some(o)
            case .del: after[op.objectId] = .some(nil)
            }
        }
        var out: [WriteOp] = []
        var skipped: [String] = []
        for b in before {
            let now = current(b.id)
            let expected = after[b.id] ?? nil
            guard Self.sameContent(now, expected) else {
                skipped.append(b.id)
                continue
            }
            if let prior = b.object {
                out.append(.put(prior))
            } else if now != nil {
                out.append(.del(b.id))
            }
        }
        return (out, skipped)
    }

    /// The same call seen from the other side, so `flipped.inverseOps` redoes it.
    var flipped: WriteUndoEntry {
        var after: [String: WriteObject?] = [:]
        for op in ops {
            switch op {
            case .put(let o, _): after[op.objectId] = .some(o)
            case .del: after[op.objectId] = .some(nil)
            }
        }
        let undoOps: [WriteOp] = before.map { b in b.object.map { .put($0) } ?? .del(b.id) }
        let afterBefores = before.map { WriteBefore(id: $0.id, object: after[$0.id] ?? nil) }
        return WriteUndoEntry(call: undoCall ?? call, ops: undoOps, before: afterBefores, undoCall: nil)
    }

    static func sameContent(_ a: WriteObject?, _ b: WriteObject?) -> Bool {
        switch (a, b) {
        case (nil, nil): return true
        case let (x?, y?):
            var x = x, y = y
            x.rev = nil; y.rev = nil
            x.updated = nil; y.updated = nil
            return x == y
        default: return false
        }
    }
}

/// Per-page undo and redo stacks of the iPad's own calls, saved in Application Support.
final class WriteUndoList {
    static let maxLocal = 200

    let pageId: String
    let fileURL: URL
    private(set) var undoStack: [WriteUndoEntry] = []
    private(set) var redoStack: [WriteUndoEntry] = []

    private struct Stored: Codable {
        var undo: [WriteUndoEntry]
        var redo: [WriteUndoEntry]
    }

    init(pageId: String, directory: URL = WriteLocalStore.defaultDirectory) {
        self.pageId = pageId
        fileURL = directory.appendingPathComponent("undo", isDirectory: true).appendingPathComponent("\(pageId).json")
        if let s = WriteLocalStore.readJSON(Stored.self, at: fileURL) {
            undoStack = s.undo
            redoStack = s.redo
        }
    }

    /// Calls already on either stack, plus the original id behind a redo
    /// (`undo:undo:<call>`), so server history never offers them twice.
    var knownCalls: Set<String> {
        var out = Set<String>()
        for c in undoStack.map(\.call) + redoStack.map(\.call) + redoStack.compactMap(\.undoCall) {
            out.insert(c)
            var base = c
            while base.hasPrefix("undo:undo:") { base.removeFirst("undo:undo:".count) }
            out.insert(base)
        }
        return out
    }

    /// A new gesture clears redo, like every editor.
    func record(call: String, ops: [WriteOp], before: [String: WriteObject?]) {
        let befores = ops.reduce(into: [WriteBefore]()) { acc, op in
            let id = op.objectId
            guard !acc.contains(where: { $0.id == id }) else { return }
            acc.append(WriteBefore(id: id, object: before[id] ?? nil))
        }
        if let i = undoStack.lastIndex(where: { $0.call == call }) {
            undoStack[i].ops += ops
            for b in befores where !undoStack[i].before.contains(where: { $0.id == b.id }) {
                undoStack[i].before.append(b)
            }
        } else {
            undoStack.append(WriteUndoEntry(call: call, ops: ops, before: befores))
        }
        if undoStack.count > Self.maxLocal { undoStack.removeFirst(undoStack.count - Self.maxLocal) }
        redoStack.removeAll()
        persist()
    }

    func popUndo() -> WriteUndoEntry? {
        defer { persist() }
        return undoStack.popLast()
    }

    func pushRedo(_ entry: WriteUndoEntry) {
        redoStack.append(entry)
        persist()
    }

    func popRedo() -> WriteUndoEntry? {
        defer { persist() }
        return redoStack.popLast()
    }

    /// After a redo the call is undoable again, under the redo's call id.
    func pushUndo(_ entry: WriteUndoEntry) {
        undoStack.append(entry)
        persist()
    }

    private func persist() {
        try? WriteLocalStore.writeJSON(Stored(undo: undoStack, redo: redoStack), to: fileURL)
    }
}
