import Foundation

/// In-memory copy of one page: the manifest plus its tiles, indexed by object id.
/// Saved to Application Support so a page opens offline.
final class WriteTileCache {
    private(set) var page: WritePage
    private(set) var tiles: [WriteTileKey: WriteTile] = [:]
    private var owner: [String: WriteTileKey] = [:]
    /// Goes up on every object change, so callers can cache what they derive from `objects`.
    private(set) var version = 0

    init(snapshot: WritePageSnapshot) {
        page = snapshot.page
        replaceTiles(snapshot.tiles)
    }

    var rev: Int { page.rev }
    var tileSize: Double { page.tileSize }

    /// Every live object, ordered by `z` then id.
    var objects: [WriteObject] {
        tiles.values.flatMap(\.objects).filter { !$0.isDeleted }.sorted(by: Self.zOrder)
    }

    static func zOrder(_ a: WriteObject, _ b: WriteObject) -> Bool {
        let za = a.z ?? "", zb = b.z ?? ""
        return za == zb ? a.id < b.id : za < zb
    }

    func object(_ id: String) -> WriteObject? {
        guard let key = owner[id] else { return nil }
        return tiles[key]?.objects.first { $0.id == id }
    }

    func setRev(_ rev: Int) {
        page.rev = max(page.rev, rev)
    }

    func updateManifest(_ page: WritePage) {
        self.page = page
    }

    /// Replaces the given tiles wholesale (fresh copies from the server).
    func replaceTiles(_ fresh: [WriteTile]) {
        version += 1
        for tile in fresh {
            let key = tile.key
            if let old = tiles[key] {
                for o in old.objects where owner[o.id] == key { owner[o.id] = nil }
            }
            tiles[key] = tile
            for o in tile.objects { owner[o.id] = key }
        }
    }

    func removeTiles(_ keys: [WriteTileKey]) {
        version += 1
        for key in keys {
            guard let old = tiles.removeValue(forKey: key) else { continue }
            for o in old.objects where owner[o.id] == key { owner[o.id] = nil }
        }
    }

    /// Tiles to refetch after a `reload`: missing locally or older than the server's.
    /// Local tiles the server no longer lists are returned in `gone`.
    func staleKeys(serverRevs: [String: Int]) -> (stale: [WriteTileKey], gone: [WriteTileKey]) {
        var stale: [WriteTileKey] = []
        var seen = Set<WriteTileKey>()
        for (raw, rev) in serverRevs {
            guard let key = WriteTileKey(raw) else { continue }
            seen.insert(key)
            if let local = tiles[key], local.rev >= rev { continue }
            stale.append(key)
        }
        let gone = tiles.keys.filter { !seen.contains($0) }
        return (stale.sorted(), gone.sorted())
    }

    /// Applies ops locally. Returns the prior copy of each touched id (nil when new),
    /// which is what undo needs to invert the call.
    @discardableResult
    func apply(_ ops: [WriteOp], rev: Int? = nil) -> [String: WriteObject?] {
        var before: [String: WriteObject?] = [:]
        for op in ops {
            let id = op.objectId
            if before[id] == nil { before[id] = .some(object(id)) }
            switch op {
            case .put(var o, _):
                if let rev { o.rev = rev }
                remove(id)
                if o.isDeleted { continue }
                insert(o)
            case .del(let id, _):
                remove(id)
            }
        }
        if let rev { setRev(rev) }
        return before
    }

    private func insert(_ o: WriteObject) {
        version += 1
        let key = WriteTileKey(object: o, tileSize: tileSize) ?? WriteTileKey(tx: 0, ty: 0)
        var tile = tiles[key] ?? WriteTile(key: key, rev: page.rev)
        tile.objects.append(o)
        tiles[key] = tile
        owner[o.id] = key
    }

    private func remove(_ id: String) {
        version += 1
        guard let key = owner.removeValue(forKey: id), var tile = tiles[key] else { return }
        tile.objects.removeAll { $0.id == id }
        tiles[key] = tile
    }

    var snapshot: WritePageSnapshot {
        WritePageSnapshot(page: page, tiles: tiles.keys.sorted().compactMap { tiles[$0] })
    }

    // MARK: Disk

    static func fileURL(pageId: String, directory: URL = WriteLocalStore.defaultDirectory) -> URL {
        directory.appendingPathComponent("pages", isDirectory: true).appendingPathComponent("\(pageId).json")
    }

    func save(directory: URL = WriteLocalStore.defaultDirectory) throws {
        try WriteLocalStore.writeJSON(snapshot, to: Self.fileURL(pageId: page.id, directory: directory))
    }

    static func load(pageId: String, directory: URL = WriteLocalStore.defaultDirectory) -> WriteTileCache? {
        WriteLocalStore.readJSON(WritePageSnapshot.self, at: fileURL(pageId: pageId, directory: directory))
            .map(WriteTileCache.init(snapshot:))
    }
}
