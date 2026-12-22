import Foundation

// Mirrors the notebook file format in docs/write-tab-plan.md (Storage).
// Field names match the JSON exactly. Timestamps stay ISO strings so a
// read-then-write never reformats them.

enum WriteObjectType: Codable, Hashable {
    case stroke, text, shape, image, pdf
    case unknown(String)

    var rawValue: String {
        switch self {
        case .stroke: return "stroke"
        case .text: return "text"
        case .shape: return "shape"
        case .image: return "image"
        case .pdf: return "pdf"
        case .unknown(let raw): return raw
        }
    }

    init(rawValue: String) {
        switch rawValue {
        case "stroke": self = .stroke
        case "text": self = .text
        case "shape": self = .shape
        case "image": self = .image
        case "pdf": self = .pdf
        default: self = .unknown(rawValue)
        }
    }

    init(from decoder: Decoder) throws {
        self.init(rawValue: try decoder.singleValueContainer().decode(String.self))
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(rawValue)
    }
}

/// One page object. A flat struct so every type round-trips without loss;
/// only the fields that type uses are non-nil.
struct WriteObject: Codable, Equatable, Identifiable {
    var id: String
    var type: WriteObjectType
    var rev: Int?
    var by: String?
    var updated: String?
    var z: String?
    /// `[minX, minY, maxX, maxY]` in page points.
    var bbox: [Double]?
    var deleted: Bool?

    // stroke
    var ink: String?
    var color: String?
    var width: Double?
    var seed: UInt32?
    var t0: String?
    /// `[x, y, force]`, force optional.
    var pts: [[Double]]?
    var dt: [Double]?
    var az: [Double]?
    var alt: [Double]?
    var sz: [Double]?
    var op: [Double]?
    var ss: [Double]?
    var agentic: String?
    /// The stroke is still on the page. The ink has been faded off once the
    /// chat started from that agentic batch was up.
    var faded: Bool?

    // text, image, pdf, rect/ellipse shapes
    var x: Double?
    var y: Double?
    var w: Double?
    var h: Double?
    var text: String?
    var font: String?
    var size: Double?
    var align: String?

    // shape (`width` is shared with stroke)
    var kind: String?
    var points: [[Double]]?
    var stroke: String?
    var fill: String?

    // image, pdf
    var asset: String?
    var page: Int?
    var locked: Bool?

    init(id: String, type: WriteObjectType) {
        self.id = id
        self.type = type
    }

    var isDeleted: Bool { deleted == true }

    var bboxCenter: (x: Double, y: Double)? {
        guard let b = bbox, b.count == 4 else { return nil }
        return ((b[0] + b[2]) / 2, (b[1] + b[3]) / 2)
    }
}

/// `tiles/<tx>_<ty>.json` key. A tile is `WritePage.tileSize` points square.
struct WriteTileKey: Hashable, Codable, Comparable, CustomStringConvertible {
    var tx: Int
    var ty: Int

    init(tx: Int, ty: Int) {
        self.tx = tx
        self.ty = ty
    }

    init(x: Double, y: Double, tileSize: Double = WritePage.defaultTileSize) {
        tx = Int((x / tileSize).rounded(.down))
        ty = Int((y / tileSize).rounded(.down))
    }

    init?(_ string: String) {
        let parts = string.split(separator: "_", omittingEmptySubsequences: false)
        guard parts.count == 2, let a = Int(parts[0]), let b = Int(parts[1]) else { return nil }
        tx = a
        ty = b
    }

    /// Tile that owns an object: the one holding its bbox center.
    init?(object: WriteObject, tileSize: Double = WritePage.defaultTileSize) {
        guard let c = object.bboxCenter else { return nil }
        self.init(x: c.x, y: c.y, tileSize: tileSize)
    }

    var description: String { "\(tx)_\(ty)" }

    static func < (a: WriteTileKey, b: WriteTileKey) -> Bool {
        (a.ty, a.tx) < (b.ty, b.tx)
    }

    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        guard let key = WriteTileKey(raw) else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "bad tile key \(raw)"))
        }
        self = key
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(description)
    }
}

struct WriteStub: Codable, Equatable {
    var id: String
    var anchor: String
    var bbox: [Double]
}

/// One `tiles/<tx>_<ty>.json` file.
struct WriteTile: Codable, Equatable {
    var tile: [Int]
    var rev: Int
    var objects: [WriteObject]
    var stubs: [WriteStub]?

    init(key: WriteTileKey, rev: Int = 0, objects: [WriteObject] = [], stubs: [WriteStub]? = nil) {
        tile = [key.tx, key.ty]
        self.rev = rev
        self.objects = objects
        self.stubs = stubs
    }

    var key: WriteTileKey {
        WriteTileKey(tx: tile.first ?? 0, ty: tile.count > 1 ? tile[1] : 0)
    }
}

/// Page background, a `"#RRGGBB"` string in `page.json`. Agents set it; the
/// iPad only reads it. The older `{ kind, color }` object still decodes.
struct WriteBackground: Codable, Equatable {
    static let defaultHex = "#FFFFFF"

    var hex: String

    init(hex: String) {
        self.hex = hex
    }

    private struct Legacy: Decodable {
        var color: String?
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if let s = try? c.decode(String.self) {
            hex = s
        } else {
            hex = try c.decode(Legacy.self).color ?? Self.defaultHex
        }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(hex)
    }
}

/// `{ op: "page", set: { background } }` from `ops?since`.
struct WritePageSet: Codable, Equatable {
    var background: WriteBackground?
}

struct WriteAsset: Codable, Equatable {
    var file: String
    var kind: String
    var pages: Int?
    var name: String?
}

struct WriteAgenticBatch: Codable, Equatable {
    var batch: String
    var strokes: [String]
    var bbox: [Double]?
    var session: String?
    var created: String?
}

/// `page.json`.
struct WritePage: Codable, Equatable {
    static let defaultTileSize: Double = 2048

    var schema: Int
    var id: String
    var title: String
    var created: String?
    var updated: String?
    var unit: String?
    var tile: Double?
    var rev: Int
    var bounds: [Double]?
    /// `[x, y, zoom]` for the first view.
    var home: [Double]?
    var background: WriteBackground?
    var tiles: [String]?
    var assets: [String: WriteAsset]?
    var agentic: [WriteAgenticBatch]?

    var tileSize: Double { tile ?? Self.defaultTileSize }
}

// MARK: - Ops

/// `{ op: "put", object }` or `{ op: "del", id }`, each with optional `expectRev`.
enum WriteOp: Codable, Equatable {
    case put(WriteObject, expectRev: Int? = nil)
    case del(String, expectRev: Int? = nil)

    var objectId: String {
        switch self {
        case .put(let o, _): return o.id
        case .del(let id, _): return id
        }
    }

    private enum CodingKeys: String, CodingKey { case op, object, id, expectRev }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try c.decode(String.self, forKey: .op)
        let expect = try c.decodeIfPresent(Int.self, forKey: .expectRev)
        switch kind {
        case "put": self = .put(try c.decode(WriteObject.self, forKey: .object), expectRev: expect)
        case "del": self = .del(try c.decode(String.self, forKey: .id), expectRev: expect)
        default:
            throw DecodingError.dataCorruptedError(forKey: .op, in: c, debugDescription: "unknown op \(kind)")
        }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .put(let o, let expect):
            try c.encode("put", forKey: .op)
            try c.encode(o, forKey: .object)
            try c.encodeIfPresent(expect, forKey: .expectRev)
        case .del(let id, let expect):
            try c.encode("del", forKey: .op)
            try c.encode(id, forKey: .id)
            try c.encodeIfPresent(expect, forKey: .expectRev)
        }
    }
}

/// Body of `POST /pages/:id/ops`.
struct WriteOpsRequest: Codable, Equatable {
    var baseRev: Int
    var clientId: String
    var call: String?
    var dryRun: Bool?
    var ops: [WriteOp]
}

/// An op rejected for a stale `expectRev` (HTTP 409 for the whole batch), with the stored object.
struct WriteRejectedOp: Codable, Equatable {
    var index: Int?
    var id: String
    var expectRev: Int?
    var current: WriteObject?
}

/// An op the server skipped (e.g. an edit of a deleted object, or an undo step
/// whose object changed since). `current` is the stored copy when there is one.
struct WriteSkipped: Codable, Equatable {
    var id: String
    var reason: String?
    var current: WriteObject?
}

/// A last-writer-wins loser saved under `conflicts/`.
struct WriteConflict: Codable, Equatable {
    var id: String
    var rev: Int?
    var by: String?
    var file: String?
}

/// One entry of a result's `diff`.
struct WriteDiffEntry: Codable, Equatable {
    var id: String
    var change: String
    var type: String?
    var by: String?
    var bbox: [Double]?
}

/// Response of `POST /pages/:id/ops`. Decoding is lenient so small server
/// additions do not break older builds.
struct WriteOpsResult: Codable, Equatable {
    var ok: Bool?
    var rev: Int
    var call: String?
    var error: String?
    var diff: [WriteDiffEntry]?
    var conflicts: [WriteConflict]?
    var skipped: [WriteSkipped]?
    var rejected: [WriteRejectedOp]?
}

/// One journal line from `GET /pages/:id/ops?since=rev`: `{ rev, call, by, op }`.
struct WriteJournalOp: Codable, Equatable {
    var rev: Int?
    var call: String?
    var by: String?
    var op: WriteOp
}

/// Response of `GET /pages/:id/ops?since=rev`: either the ops, or `reload`
/// with each tile's current rev so the client refetches only stale tiles.
/// Page-level `{ op: "page", set }` entries go to `pageSets`, in order. A reload
/// carries no journal, so it may send the current `background` at the top level.
struct WriteOpsSince: Codable, Equatable {
    var rev: Int
    var ops: [WriteJournalOp]?
    var reload: Bool?
    var tiles: [String: Int]?
    var pageSets: [WritePageSet] = []

    init(rev: Int, ops: [WriteJournalOp]? = nil, reload: Bool? = nil, tiles: [String: Int]? = nil, pageSets: [WritePageSet] = []) {
        self.rev = rev
        self.ops = ops
        self.reload = reload
        self.tiles = tiles
        self.pageSets = pageSets
    }

    private enum CodingKeys: String, CodingKey { case rev, ops, reload, tiles, background }

    private struct Entry: Codable {
        var object: WriteJournalOp?
        var page: WritePageSet?

        private enum Outer: String, CodingKey { case op }
        private enum Inner: String, CodingKey { case op, set }

        init(object: WriteJournalOp? = nil, page: WritePageSet? = nil) {
            self.object = object
            self.page = page
        }

        init(from decoder: Decoder) throws {
            let inner = try decoder.container(keyedBy: Outer.self).nestedContainer(keyedBy: Inner.self, forKey: .op)
            if try inner.decode(String.self, forKey: .op) == "page" {
                page = try inner.decodeIfPresent(WritePageSet.self, forKey: .set) ?? WritePageSet()
            } else {
                object = try WriteJournalOp(from: decoder)
            }
        }

        func encode(to encoder: Encoder) throws {
            if let object {
                try object.encode(to: encoder)
            } else {
                var outer = encoder.container(keyedBy: Outer.self)
                var inner = outer.nestedContainer(keyedBy: Inner.self, forKey: .op)
                try inner.encode("page", forKey: .op)
                try inner.encode(page ?? WritePageSet(), forKey: .set)
            }
        }
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        rev = try c.decode(Int.self, forKey: .rev)
        reload = try c.decodeIfPresent(Bool.self, forKey: .reload)
        tiles = try c.decodeIfPresent([String: Int].self, forKey: .tiles)
        if let entries = try c.decodeIfPresent([Entry].self, forKey: .ops) {
            ops = entries.compactMap(\.object)
            pageSets = entries.compactMap(\.page)
        }
        if let bg = try c.decodeIfPresent(WriteBackground.self, forKey: .background) {
            pageSets.append(WritePageSet(background: bg))
        }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(rev, forKey: .rev)
        try c.encodeIfPresent(reload, forKey: .reload)
        try c.encodeIfPresent(tiles, forKey: .tiles)
        if ops != nil || !pageSets.isEmpty {
            let entries = (ops ?? []).map { Entry(object: $0) } + pageSets.map { Entry(page: $0) }
            try c.encode(entries, forKey: .ops)
        }
    }
}

/// Tiles arrive keyed by `"tx_ty"` (`{ "0_0": tile }`); a plain array is accepted too.
private func decodeTiles<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K) throws -> [WriteTile] {
    if let list = try? c.decode([WriteTile].self, forKey: key) { return list }
    let byKey = try c.decodeIfPresent([String: WriteTile?].self, forKey: key) ?? [:]
    return byKey.keys.sorted().compactMap { byKey[$0] ?? nil }
}

/// Response of `GET /pages/:id`: `{ page, tiles: { "0_0": tile } }`.
struct WritePageSnapshot: Codable, Equatable {
    var page: WritePage
    var tiles: [WriteTile]

    init(page: WritePage, tiles: [WriteTile]) {
        self.page = page
        self.tiles = tiles
    }

    private enum CodingKeys: String, CodingKey { case page, tiles }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        page = try c.decode(WritePage.self, forKey: .page)
        tiles = try decodeTiles(c, .tiles)
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(page, forKey: .page)
        try c.encode(Dictionary(uniqueKeysWithValues: tiles.map { ($0.key.description, $0) }), forKey: .tiles)
    }
}

/// Response of `GET /pages/:id/tiles?keys=`.
struct WriteTilesResponse: Decodable, Equatable {
    var tiles: [WriteTile]

    private enum CodingKeys: String, CodingKey { case tiles }

    init(from decoder: Decoder) throws {
        tiles = try decodeTiles(try decoder.container(keyedBy: CodingKeys.self), .tiles)
    }
}

/// Body of `POST /pages/:id/undo`: `{ call }` or `{ by, last: true }`.
struct WriteUndoRequest: Codable, Equatable {
    var call: String?
    var by: String?
    var last: Bool?
}

struct WriteUndoResult: Codable, Equatable {
    var ok: Bool?
    /// The call that was undone.
    var undid: String?
    /// The new call, `undo:<call>`, or nil when every step was skipped.
    /// Redo is an undo of this id.
    var call: String?
    var rev: Int
    var diff: [WriteDiffEntry]?
    var skipped: [WriteSkipped]?
}

/// One entry of `GET /pages/:id/history`, newest first.
struct WriteHistoryCall: Codable, Equatable {
    var call: String
    var by: String
    var at: String?
    var rev: Int?
    /// Set on undo calls: the call this one reverses.
    var undoes: String?
    /// True when this call is currently undone (and not redone).
    var undone: Bool?
    var undoneBy: String?
    var counts: [String: Int]?
    var ids: [String]?
}

struct WriteHistoryResponse: Codable, Equatable {
    var rev: Int?
    var retentionDays: Int?
    var calls: [WriteHistoryCall]
}

/// The `{ type: "write", pageId, rev, by }` event on `/api/home/events`.
struct WriteServerEvent: Codable, Equatable {
    var type: String
    var pageId: String
    var rev: Int
    var by: String?
    var call: String?
}
