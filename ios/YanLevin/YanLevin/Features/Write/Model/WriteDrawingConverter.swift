import Foundation
import PencilKit
import UIKit

/// `PKStroke` has no id. Its key is `randomSeed` plus `path.creationDate`,
/// mapped to the stroke's ULID in `WriteStrokeTable`.
struct WriteStrokeKey: Hashable {
    var seed: UInt32
    /// `creationDate` in ms, so tiny Double drift never splits a key.
    var createdMs: Int64

    init(seed: UInt32, created: Date) {
        self.seed = seed
        createdMs = Int64((created.timeIntervalSince1970 * 1000).rounded())
    }

    init(_ stroke: PKStroke) {
        self.init(seed: stroke.randomSeed, created: stroke.path.creationDate)
    }
}

/// Side table from stroke key to object id, plus the last stored copy of each stroke.
struct WriteStrokeTable {
    private(set) var ids: [WriteStrokeKey: String] = [:]
    private(set) var objects: [String: WriteObject] = [:]

    mutating func set(_ key: WriteStrokeKey, _ object: WriteObject) {
        ids[key] = object.id
        objects[object.id] = object
    }

    mutating func remove(_ key: WriteStrokeKey) {
        if let id = ids.removeValue(forKey: key) { objects[id] = nil }
    }

    func id(for stroke: PKStroke) -> String? { ids[WriteStrokeKey(stroke)] }
}

/// Strokes that changed between two drawings, as ops for one call.
struct WriteDrawingDiff {
    var added: [WriteObject] = []
    var changed: [WriteObject] = []
    var removed: [String] = []

    var ops: [WriteOp] {
        added.map { .put($0) } + changed.map { .put($0) } + removed.map { .del($0) }
    }

    var isEmpty: Bool { added.isEmpty && changed.isEmpty && removed.isEmpty }
}

/// JSON stroke objects <-> `PKDrawing`. Page point = canvas point + `contentOrigin`.
enum WriteDrawingConverter {
    static let iso: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    static func date(_ s: String?) -> Date? {
        guard let s else { return nil }
        if let d = iso.date(from: s) { return d }
        let plain = ISO8601DateFormatter()
        return plain.date(from: s)
    }

    static func isoString(_ d: Date) -> String { iso.string(from: d) }

    // MARK: Ink

    static func inkType(_ name: String?) -> PKInk.InkType {
        switch name {
        case "pencil": return .pencil
        case "marker": return .marker
        case "monoline": return .monoline
        case "fountainPen": return .fountainPen
        case "watercolor": return .watercolor
        case "crayon": return .crayon
        default: return .pen
        }
    }

    static func inkName(_ type: PKInk.InkType) -> String {
        switch type {
        case .pencil: return "pencil"
        case .marker: return "marker"
        case .monoline: return "monoline"
        case .fountainPen: return "fountainPen"
        case .watercolor: return "watercolor"
        case .crayon: return "crayon"
        default: return "pen"
        }
    }

    // MARK: Color

    /// `#rgb`, `#rrggbb`, or `#rrggbbaa`.
    static func color(_ hex: String?) -> UIColor {
        guard var s = hex?.trimmingCharacters(in: .whitespaces), s.hasPrefix("#") else { return .black }
        s.removeFirst()
        if s.count == 3 { s = s.map { "\($0)\($0)" }.joined() }
        guard s.count == 6 || s.count == 8, let v = UInt64(s, radix: 16) else { return .black }
        let a, r, g, b: CGFloat
        if s.count == 8 {
            r = CGFloat((v >> 24) & 0xff) / 255
            g = CGFloat((v >> 16) & 0xff) / 255
            b = CGFloat((v >> 8) & 0xff) / 255
            a = CGFloat(v & 0xff) / 255
        } else {
            r = CGFloat((v >> 16) & 0xff) / 255
            g = CGFloat((v >> 8) & 0xff) / 255
            b = CGFloat(v & 0xff) / 255
            a = 1
        }
        return UIColor(red: r, green: g, blue: b, alpha: a)
    }

    static func hex(_ color: UIColor) -> String {
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        let resolved = color.resolvedColor(with: UITraitCollection(userInterfaceStyle: .light))
        if !resolved.getRed(&r, green: &g, blue: &b, alpha: &a) {
            var white: CGFloat = 0
            resolved.getWhite(&white, alpha: &a)
            r = white; g = white; b = white
        }
        func byte(_ c: CGFloat) -> Int { Int((min(max(c, 0), 1) * 255).rounded()) }
        let rgb = String(format: "#%02x%02x%02x", byte(r), byte(g), byte(b))
        return byte(a) == 255 ? rgb : rgb + String(format: "%02x", byte(a))
    }

    // MARK: JSON -> PencilKit

    static func stroke(from o: WriteObject, contentOrigin: CGPoint = .zero) -> PKStroke? {
        guard o.type == .stroke, !o.isDeleted, let pts = o.pts, !pts.isEmpty else { return nil }
        let width = o.width ?? 2
        let created = date(o.t0) ?? date(o.updated) ?? Date()
        let points: [PKStrokePoint] = pts.enumerated().map { i, p in
            let x = (p.first ?? 0) - contentOrigin.x
            let y = (p.count > 1 ? p[1] : 0) - contentOrigin.y
            let force = p.count > 2 ? p[2] : 1
            let w = o.sz.flatMap { i < $0.count ? $0[i] : nil } ?? width
            return PKStrokePoint(
                location: CGPoint(x: x, y: y),
                timeOffset: (o.dt.flatMap { i < $0.count ? $0[i] : nil } ?? 0) / 1000,
                size: CGSize(width: w, height: w),
                opacity: o.op.flatMap { i < $0.count ? $0[i] : nil } ?? 1,
                force: force,
                azimuth: o.az.flatMap { i < $0.count ? $0[i] : nil } ?? 0,
                altitude: o.alt.flatMap { i < $0.count ? $0[i] : nil } ?? .pi / 2,
                secondaryScale: o.ss.flatMap { i < $0.count ? $0[i] : nil } ?? 1
            )
        }
        let path = PKStrokePath(controlPoints: points, creationDate: created)
        let ink = PKInk(inkType(o.ink), color: color(o.color))
        return PKStroke(ink: ink, path: path, transform: .identity, mask: nil, randomSeed: o.seed ?? 0)
    }

    /// Builds a drawing from every live stroke, in z order, and the id table for it.
    static func drawing(from objects: [WriteObject], contentOrigin: CGPoint = .zero) -> (PKDrawing, WriteStrokeTable) {
        var table = WriteStrokeTable()
        var strokes: [PKStroke] = []
        for o in objects.sorted(by: WriteTileCache.zOrder) {
            guard let s = stroke(from: o, contentOrigin: contentOrigin) else { continue }
            strokes.append(s)
            table.set(WriteStrokeKey(s), o)
        }
        return (PKDrawing(strokes: strokes), table)
    }

    // MARK: PencilKit -> JSON

    private static func r2(_ v: Double) -> Double { (v * 100).rounded() / 100 }
    private static func r3(_ v: Double) -> Double { (v * 1000).rounded() / 1000 }

    /// Converts a stroke to an object. `base` carries the id, `z`, `agentic`, and other
    /// fields PencilKit does not hold; the stroke's transform is baked into its points.
    static func object(
        from stroke: PKStroke,
        base: WriteObject,
        contentOrigin: CGPoint = .zero,
        by: String = WritePageSession.iPadAuthor,
        now: Date = Date()
    ) -> WriteObject {
        var o = base
        o.type = .stroke
        o.by = by
        o.updated = isoString(now)
        o.ink = inkName(stroke.ink.inkType)
        o.color = hex(stroke.ink.color)
        o.seed = stroke.randomSeed
        o.t0 = isoString(stroke.path.creationDate)
        let t = stroke.transform
        var pts: [[Double]] = [], dt: [Double] = [], az: [Double] = [], alt: [Double] = []
        var sz: [Double] = [], op: [Double] = [], ss: [Double] = []
        var minX = Double.infinity, minY = Double.infinity, maxX = -Double.infinity, maxY = -Double.infinity
        for p in stroke.path {
            let loc = p.location.applying(t)
            let x = r2(loc.x + contentOrigin.x), y = r2(loc.y + contentOrigin.y)
            pts.append([x, y, r3(p.force)])
            dt.append(r2(p.timeOffset * 1000))
            az.append(r3(p.azimuth))
            alt.append(r3(p.altitude))
            sz.append(r2(p.size.width))
            op.append(r3(p.opacity))
            ss.append(r3(p.secondaryScale))
            let half = p.size.width / 2
            minX = min(minX, x - half); minY = min(minY, y - half)
            maxX = max(maxX, x + half); maxY = max(maxY, y + half)
        }
        o.pts = pts
        o.width = sz.first ?? base.width ?? 2
        o.bbox = pts.isEmpty ? base.bbox : [r2(minX), r2(minY), r2(maxX), r2(maxY)]
        func keep(_ a: [Double], default d: Double, prior: [Double]?) -> [Double]? {
            if prior != nil { return a }
            return a.allSatisfy({ abs($0 - d) < 0.0005 }) ? nil : a
        }
        o.dt = keep(dt, default: 0, prior: base.dt)
        o.az = keep(az, default: 0, prior: base.az)
        o.alt = keep(alt, default: r3(.pi / 2), prior: base.alt)
        o.sz = base.sz != nil || Set(sz).count > 1 ? sz : nil
        o.op = keep(op, default: 1, prior: base.op)
        o.ss = keep(ss, default: 1, prior: base.ss)
        return o
    }

    /// Diffs the canvas drawing against the table, keyed by seed and creation date.
    /// New strokes get fresh ULIDs and `z` values above `topZ`. A stroke whose key
    /// survives but whose points or transform moved (a lasso move) is a change.
    /// Updates `table` to match `drawing`.
    static func diff(
        _ drawing: PKDrawing,
        table: inout WriteStrokeTable,
        contentOrigin: CGPoint = .zero,
        topZ: String? = nil,
        agenticBatch: (PKStroke) -> String? = { _ in nil },
        now: Date = Date()
    ) -> WriteDrawingDiff {
        var result = WriteDrawingDiff()
        var seen = Set<WriteStrokeKey>()
        var z = topZ
        for s in drawing.strokes {
            let key = WriteStrokeKey(s)
            seen.insert(key)
            if let id = table.ids[key], let old = table.objects[id] {
                let fresh = object(from: s, base: old, contentOrigin: contentOrigin, by: old.by ?? WritePageSession.iPadAuthor, now: now)
                if fresh.pts != old.pts || fresh.color != old.color || fresh.ink != old.ink {
                    var edited = fresh
                    edited.by = WritePageSession.iPadAuthor
                    table.set(key, edited)
                    result.changed.append(edited)
                }
            } else {
                z = WriteZIndex.after(z)
                var base = WriteObject(id: WriteULID.make(date: now), type: .stroke)
                base.z = z
                base.agentic = agenticBatch(s)
                let o = object(from: s, base: base, contentOrigin: contentOrigin, now: now)
                table.set(key, o)
                result.added.append(o)
            }
        }
        for (key, id) in table.ids where !seen.contains(key) {
            result.removed.append(id)
            table.remove(key)
        }
        result.removed.sort()
        return result
    }
}

/// Short fractional-index strings for `z`. Lexicographic order is draw order.
enum WriteZIndex {
    private static let digits = Array("0123456789abcdefghijklmnopqrstuvwxyz")

    /// A key that sorts after `key` (or a first key when nil).
    static func after(_ key: String?) -> String {
        guard let key, !key.isEmpty else { return "a0" }
        var chars = Array(key)
        if let last = chars.last, let i = digits.firstIndex(of: last), i < digits.count - 1 {
            chars[chars.count - 1] = digits[i + 1]
            return String(chars)
        }
        return key + "1"
    }
}
