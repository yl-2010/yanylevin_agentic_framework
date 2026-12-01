import CoreGraphics
import Foundation

// Canvas rules with no UIKit or PencilKit, so ios/WriteCanvasTests can run them on macOS.

enum WriteTool: String, CaseIterable, Codable {
    case pen, highlighter, eraser, agentic, lasso, text

    var isInking: Bool { self == .pen || self == .highlighter || self == .agentic }
}

struct WriteCanvasGrowth: Equatable {
    var left: CGFloat = 0
    var top: CGFloat = 0
    var right: CGFloat = 0
    var bottom: CGFloat = 0

    var isEmpty: Bool { left == 0 && top == 0 && right == 0 && bottom == 0 }
}

/// Canvas point + `contentOrigin` = page point. The content covers the page
/// bounds plus one screen of margin per side and grows when Yan nears an edge.
enum WriteCanvasGeometry {
    /// Side of the fixed square used when growing is off (`WRITE_CANVAS_FIXED=1`).
    static let fixedSide: CGFloat = 100_000

    static func initialLayout(pageBounds: CGRect?, viewport: CGSize, fixed: Bool = false) -> (origin: CGPoint, extent: CGSize) {
        if fixed {
            return (CGPoint(x: -fixedSide / 2, y: -fixedSide / 2), CGSize(width: fixedSide, height: fixedSide))
        }
        let vw = max(viewport.width, 1), vh = max(viewport.height, 1)
        let base = pageBounds.flatMap { $0.isNull || $0.isEmpty ? nil : $0 } ?? CGRect(x: 0, y: 0, width: vw, height: vh)
        let content = base.union(CGRect(x: base.minX, y: base.minY, width: vw, height: vh)).insetBy(dx: -vw, dy: -vh)
        return (content.origin, content.size)
    }

    /// How much to grow each side. `visible` is in canvas points (unscaled).
    /// A side grows by `margin` once the view is within half a margin of it.
    static func growth(visible: CGRect, extent: CGSize, margin: CGSize) -> WriteCanvasGrowth {
        var g = WriteCanvasGrowth()
        if visible.minX < margin.width / 2 { g.left = margin.width }
        if visible.minY < margin.height / 2 { g.top = margin.height }
        if visible.maxX > extent.width - margin.width / 2 { g.right = margin.width }
        if visible.maxY > extent.height - margin.height / 2 { g.bottom = margin.height }
        return g
    }

    /// Growth step for a viewport at a zoom: one screen, rounded up to 256 pt.
    static func margin(viewport: CGSize, zoom: CGFloat) -> CGSize {
        func step(_ v: CGFloat) -> CGFloat { (max(v / max(zoom, 0.01), 256) / 256).rounded(.up) * 256 }
        return CGSize(width: step(viewport.width), height: step(viewport.height))
    }

    static func pagePoint(canvas p: CGPoint, origin: CGPoint) -> CGPoint {
        CGPoint(x: p.x + origin.x, y: p.y + origin.y)
    }

    static func canvasPoint(page p: CGPoint, origin: CGPoint) -> CGPoint {
        CGPoint(x: p.x - origin.x, y: p.y - origin.y)
    }

    /// Page point to the scroll view's own coordinates (what the slot sees).
    static func viewPoint(page p: CGPoint, origin: CGPoint, zoom: CGFloat, contentOffset: CGPoint) -> CGPoint {
        CGPoint(x: (p.x - origin.x) * zoom - contentOffset.x, y: (p.y - origin.y) * zoom - contentOffset.y)
    }

    /// `[minX, minY, maxX, maxY]` to a rect.
    static func rect(_ bbox: [Double]?) -> CGRect? {
        guard let b = bbox, b.count == 4 else { return nil }
        return CGRect(x: b[0], y: b[1], width: b[2] - b[0], height: b[3] - b[1])
    }

    static func bbox(_ r: CGRect) -> [Double] {
        [Double(r.minX), Double(r.minY), Double(r.maxX), Double(r.maxY)]
    }
}

// MARK: - Off-screen agent edit

enum WriteEdge: Equatable {
    case top, bottom, leading, trailing
}

enum WriteEdgeChipPlacement {
    /// Nil when `target` is on screen. Otherwise the edge to point at and the
    /// chip center, clamped inside `bounds` inset by `inset`.
    static func place(target: CGPoint, in bounds: CGRect, inset: CGFloat = 36) -> (edge: WriteEdge, center: CGPoint)? {
        guard !bounds.contains(target) else { return nil }
        let inner = bounds.insetBy(dx: inset, dy: inset)
        let c = CGPoint(x: min(max(target.x, inner.minX), inner.maxX), y: min(max(target.y, inner.minY), inner.maxY))
        let dx = target.x < bounds.minX ? bounds.minX - target.x : (target.x > bounds.maxX ? target.x - bounds.maxX : 0)
        let dy = target.y < bounds.minY ? bounds.minY - target.y : (target.y > bounds.maxY ? target.y - bounds.maxY : 0)
        let edge: WriteEdge
        if dx >= dy {
            edge = target.x < bounds.minX ? .leading : .trailing
        } else {
            edge = target.y < bounds.minY ? .top : .bottom
        }
        return (edge, c)
    }
}

// MARK: - Agentic pen batch

/// The open agentic-pen batch: strokes drawn with the agentic pen since the
/// last Ask agent or dismiss.
struct WriteAgenticTracker: Equatable {
    private(set) var batch: String?
    private(set) var strokeIds: [String] = []
    private(set) var bounds: CGRect = .null

    var isOpen: Bool { batch != nil && !strokeIds.isEmpty }

    /// The batch id new agentic strokes join, opening one if needed.
    mutating func batchForNewStroke(makeId: () -> String) -> String {
        if let batch { return batch }
        let id = makeId()
        batch = id
        return id
    }

    mutating func add(strokeId: String, bbox: CGRect) {
        guard batch != nil, !strokeIds.contains(strokeId) else { return }
        strokeIds.append(strokeId)
        bounds = bounds.union(bbox)
    }

    mutating func remove(strokeId: String) {
        strokeIds.removeAll { $0 == strokeId }
    }

    /// Closes the batch and returns what it held.
    mutating func close() -> (batch: String, strokeIds: [String], bounds: CGRect)? {
        defer { self = WriteAgenticTracker() }
        guard let batch, !strokeIds.isEmpty else { return nil }
        return (batch, strokeIds, bounds)
    }
}

// MARK: - Partial eraser

enum WriteStrokeSplit {
    /// Index runs of points that stay visible after a partial erase.
    /// Runs shorter than `minPoints` are dropped.
    static func keptRuns(count: Int, minPoints: Int = 2, isVisible: (Int) -> Bool) -> [Range<Int>] {
        var runs: [Range<Int>] = []
        var start: Int?
        for i in 0..<count {
            if isVisible(i) {
                if start == nil { start = i }
            } else if let s = start {
                if i - s >= minPoints { runs.append(s..<i) }
                start = nil
            }
        }
        if let s = start, count - s >= minPoints { runs.append(s..<count) }
        return runs
    }
}

// MARK: - Agent edits of Yan's ink

enum WriteAgentEditCheck {
    static func isAgent(_ by: String?) -> Bool { by?.hasPrefix("agent") == true }

    /// True when an agent moved, changed, or erased one of Yan's strokes,
    /// which gets the dashed ghost and the Undo chip.
    static func needsGhost(old: WriteObject?, new: WriteObject?, author: String?) -> Bool {
        guard let old, old.type == .stroke, !old.isDeleted, old.by == WriteAuthor.iPad else { return false }
        guard isAgent(author ?? new?.by) else { return false }
        guard let new, !new.isDeleted else { return true }
        return new.pts != old.pts
    }
}

enum WriteAuthor {
    static let iPad = "ipad"
}


// MARK: - Default ink colors from the theme

struct WriteRGB: Equatable {
    var r: Double, g: Double, b: Double

    /// WCAG relative luminance.
    var luminance: Double {
        func lin(_ c: Double) -> Double { c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4) }
        return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
    }

    func contrast(with other: WriteRGB) -> Double {
        let a = luminance, b = other.luminance
        return (max(a, b) + 0.05) / (min(a, b) + 0.05)
    }

    static let white = WriteRGB(r: 1, g: 1, b: 1)
    static let black = WriteRGB(r: 0, g: 0, b: 0)

    var hsb: (h: Double, s: Double, b: Double) {
        let mx = max(r, g, b), mn = min(r, g, b), d = mx - mn
        var h = 0.0
        if d > 0 {
            if mx == r { h = ((g - b) / d).truncatingRemainder(dividingBy: 6) }
            else if mx == g { h = (b - r) / d + 2 }
            else { h = (r - g) / d + 4 }
            h /= 6
            if h < 0 { h += 1 }
        }
        return (h, mx == 0 ? 0 : d / mx, mx)
    }

    init(r: Double, g: Double, b: Double) { self.r = r; self.g = g; self.b = b }

    init(h: Double, s: Double, b v: Double) {
        let i = Int(h * 6) % 6, f = h * 6 - Double(Int(h * 6))
        let p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s)
        switch i {
        case 0: (r, g, b) = (v, t, p)
        case 1: (r, g, b) = (q, v, p)
        case 2: (r, g, b) = (p, v, t)
        case 3: (r, g, b) = (p, q, v)
        case 4: (r, g, b) = (t, p, v)
        default: (r, g, b) = (v, p, q)
        }
    }
}

enum WriteInkDefaults {
    /// The pen ink needs AAA contrast on the white page.
    static let penContrast = 7.0
    /// Black ink under the highlighter keeps at least 12:1.
    static let highlighterLuminance = 0.55

    /// The main accent with HSB brightness dropped until it reads at 7:1 on white.
    static func pen(fromAccent accent: WriteRGB) -> WriteRGB {
        let (h, s, start) = accent.hsb
        var b = start, c = accent
        while c.contrast(with: .white) < penContrast && b > 0 {
            b = max(0, b - 0.01)
            c = WriteRGB(h: h, s: s, b: b)
        }
        return c
    }

    /// The agent accent brightened to full, then desaturated until black ink stays legible under it.
    static func highlighter(fromAccent accent: WriteRGB) -> WriteRGB {
        let (h, startS, startB) = accent.hsb
        var s = startS, b = startB, c = accent
        while c.luminance < highlighterLuminance && (b < 1 || s > 0) {
            if b < 1 { b = min(1, b + 0.04) } else { s = max(0, s - 0.02) }
            c = WriteRGB(h: h, s: s, b: b)
        }
        return c
    }
}

enum WriteAskAgentVisibility {
    /// The button shows only under the agentic pen, and only while an unsent batch is open.
    /// Another tool hides it and keeps the batch, so the agentic pen brings it back.
    static func isShown(tool: WriteTool, batchOpen: Bool) -> Bool {
        tool == .agentic && batchOpen
    }
}

// MARK: - Fast agentic-pen strokes

struct WriteInkPoint: Equatable {
    var point: CGPoint
    /// Seconds since the first sample of this stroke.
    var time: TimeInterval
}

enum WriteLiveStroke {
    /// Solid ink for one agentic-pen stroke.
    ///
    /// `pencil` is the PencilKit stroke at pen-up. A fast stroke stops short of
    /// the finger, and the gap from that end to the nearest sample is wider
    /// than 48pt. `samples` is every coalesced point, in order. Every sample
    /// is kept, and so is every pencil point. The last point is the last
    /// sample, so the tail is in the ink.
    static func solidInk(pencil: [WriteInkPoint], samples: [WriteInkPoint]) -> [WriteInkPoint] {
        guard !samples.isEmpty else { return monotonic(pencil) }
        guard samples.count > 1 else { return monotonic(unique(pencil + samples)) }

        var used = Array(repeating: false, count: pencil.count)
        var out: [WriteInkPoint] = []
        out.reserveCapacity(pencil.count + samples.count)

        func push(_ p: WriteInkPoint) {
            if let last = out.last, hypot(last.point.x - p.point.x, last.point.y - p.point.y) < 0.35 { return }
            out.append(p)
        }

        push(samples[0])
        for i in 0..<(samples.count - 1) {
            let a = samples[i].point
            let b = samples[i + 1].point
            let abx = b.x - a.x
            let aby = b.y - a.y
            let ab2 = abx * abx + aby * aby
            if ab2 > 0.01 {
                let limit = max(CGFloat(80), hypot(abx, aby))
                var hits: [(CGFloat, Int)] = []
                for (pi, p) in pencil.enumerated() where !used[pi] {
                    let t = ((p.point.x - a.x) * abx + (p.point.y - a.y) * aby) / ab2
                    let off = hypot(p.point.x - (a.x + abx * t), p.point.y - (a.y + aby * t))
                    guard t >= -0.02, t <= 1.02, off <= limit else { continue }
                    let atEnd = hypot(p.point.x - a.x, p.point.y - a.y) < 0.35
                        || hypot(p.point.x - b.x, p.point.y - b.y) < 0.35
                    if atEnd || t <= 0.002 || t >= 0.998 {
                        used[pi] = true
                        continue
                    }
                    hits.append((t, pi))
                }
                hits.sort { $0.0 < $1.0 }
                for (_, pi) in hits {
                    used[pi] = true
                    push(pencil[pi])
                }
            }
            push(samples[i + 1])
        }

        var extras: [(index: Int, point: WriteInkPoint)] = []
        for (pi, p) in pencil.enumerated() where !used[pi] {
            var best = 0
            var bestD = CGFloat.greatestFiniteMagnitude
            for (i, o) in out.enumerated() {
                let d = hypot(o.point.x - p.point.x, o.point.y - p.point.y)
                if d < bestD {
                    bestD = d
                    best = i
                }
            }
            extras.append((best, p))
        }
        for item in extras.enumerated().sorted(by: { a, b in
            if a.element.index != b.element.index { return a.element.index > b.element.index }
            return a.offset > b.offset
        }) {
            let p = item.element.point
            let index = item.element.index
            if hypot(out[index].point.x - p.point.x, out[index].point.y - p.point.y) < 0.35 { continue }
            if index == out.count - 1, let start = out.first?.point {
                let tail = out[index].point
                let past = hypot(p.point.x - start.x, p.point.y - start.y) > hypot(tail.x - start.x, tail.y - start.y) + 0.5
                if past {
                    push(p)
                    continue
                }
            }
            out.insert(p, at: index)
        }
        return monotonic(out)
    }

    private static func unique(_ points: [WriteInkPoint]) -> [WriteInkPoint] {
        var out: [WriteInkPoint] = []
        for p in points {
            if let last = out.last, hypot(last.point.x - p.point.x, last.point.y - p.point.y) < 0.35 { continue }
            out.append(p)
        }
        return out
    }

    private static func monotonic(_ points: [WriteInkPoint]) -> [WriteInkPoint] {
        guard !points.isEmpty else { return [] }
        var out: [WriteInkPoint] = []
        out.reserveCapacity(points.count)
        var t = -Double.greatestFiniteMagnitude
        for p in points {
            var q = p
            if q.time <= t { q.time = t + 0.0001 }
            t = q.time
            out.append(q)
        }
        return out
    }
}
