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

    /// While UIKit drives the zoom (pinch, zoom bounce, the recenter animation),
    /// it sets the offset every frame from the anchor and content size it took
    /// at the start. Growing any side under it moves the page a screen per
    /// frame: left and top shift the content, right and bottom change the
    /// content size. Growth waits for the zoom to end.
    static func growth(visible: CGRect, extent: CGSize, margin: CGSize, zooming: Bool) -> WriteCanvasGrowth {
        zooming ? WriteCanvasGrowth() : growth(visible: visible, extent: extent, margin: margin)
    }

    /// The offset that keeps the same page point on screen after growing left or top.
    static func offset(_ offset: CGPoint, after g: WriteCanvasGrowth, zoom: CGFloat) -> CGPoint {
        CGPoint(x: offset.x + g.left * zoom, y: offset.y + g.top * zoom)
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

// MARK: - Recenter

enum WriteViewportContent {
    /// Page rect an object covers: its bbox, else `x/y/w/h` (text, images, PDFs).
    /// Nil for deleted objects and agentic ink that has faded off.
    static func rect(of o: WriteObject) -> CGRect? {
        guard !o.isDeleted, o.faded != true else { return nil }
        if let r = WriteCanvasGeometry.rect(o.bbox), r.width >= 0, r.height >= 0 { return r }
        guard let x = o.x, let y = o.y else { return nil }
        return CGRect(x: x, y: y, width: max(o.w ?? 0, 0), height: max(o.h ?? 0, 0))
    }

    /// True when nothing in `content` reaches into `visible`. Both in page points.
    /// A zero-width line still counts when it crosses the view.
    static func isEmpty(visible: CGRect, content: [CGRect]) -> Bool {
        guard !visible.isNull, !visible.isEmpty else { return true }
        return !content.contains { r in
            r.minX <= visible.maxX && r.maxX >= visible.minX && r.minY <= visible.maxY && r.maxY >= visible.minY
        }
    }

    static func bounds(_ content: [CGRect]) -> CGRect? {
        let u = content.reduce(CGRect.null) { $0.union($1) }
        return u.isNull ? nil : u
    }

    /// Where the recenter button lands: the zoom, and the page point that goes
    /// at the middle of `usable` (the view minus chrome, in view points).
    /// All the content fits. The zoom never goes past the current one, except
    /// that a far zoom-out comes back to 100% when the content fits there.
    static func recenter(
        content: CGRect, usable: CGRect, zoom: CGFloat, minZoom: CGFloat, maxZoom: CGFloat, padding: CGFloat = 32
    ) -> (zoom: CGFloat, center: CGPoint) {
        let w = max(usable.width - padding * 2, 1), h = max(usable.height - padding * 2, 1)
        let fit = min(w / max(content.width, 1), h / max(content.height, 1))
        let target = min(fit, max(zoom, 1))
        return (min(max(target, minZoom), maxZoom), CGPoint(x: content.midX, y: content.midY))
    }

    /// Content offset that puts page point `center` at `at` (view points).
    static func offset(showing center: CGPoint, at: CGPoint, origin: CGPoint, zoom: CGFloat) -> CGPoint {
        let c = WriteCanvasGeometry.canvasPoint(page: center, origin: origin)
        return CGPoint(x: c.x * zoom - at.x, y: c.y * zoom - at.y)
    }

    /// Center of the recenter button: the top trailing corner, level with the
    /// tab pill row, or below a picker that reaches that corner. `topInset` is
    /// the status bar frame height. The 44 pt pill row starts at its bottom.
    static func buttonCenter(bounds: CGRect, topInset: CGFloat, trailingInset: CGFloat, picker: CGRect?, side: CGFloat = 46, gap: CGFloat = 20) -> CGPoint {
        let x = bounds.maxX - trailingInset - gap - side / 2
        let y = bounds.minY + topInset + 22
        guard let p = picker, !p.isNull, !p.isEmpty else { return CGPoint(x: x, y: y) }
        let column = p.minX - gap / 2 < x + side / 2 && p.maxX + gap / 2 > x - side / 2
        if column, p.minY < y + side / 2 + gap {
            return CGPoint(x: x, y: min(p.maxY + gap + side / 2, bounds.maxY - side))
        }
        return CGPoint(x: x, y: y)
    }

    /// One frame of the recenter animation: the zoom eases in log space and the
    /// page point at the middle moves in a straight line, so nothing overshoots.
    static func step(
        from: (zoom: CGFloat, center: CGPoint), to: (zoom: CGFloat, center: CGPoint), t: CGFloat
    ) -> (zoom: CGFloat, center: CGPoint) {
        let p = min(max(t, 0), 1)
        let e = p < 0.5 ? 4 * p * p * p : 1 - pow(-2 * p + 2, 3) / 2
        let z = exp(log(max(from.zoom, 0.01)) + (log(max(to.zoom, 0.01)) - log(max(from.zoom, 0.01))) * e)
        let c = CGPoint(x: from.center.x + (to.center.x - from.center.x) * e, y: from.center.y + (to.center.y - from.center.y) * e)
        return (z, c)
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
    private var boxes: [String: CGRect] = [:]

    var isOpen: Bool { batch != nil && !strokeIds.isEmpty }

    /// Union of the strokes still in the batch.
    var bounds: CGRect {
        strokeIds.reduce(CGRect.null) { $0.union(boxes[$1] ?? .null) }
    }

    /// Top-left of the earliest stroke in this batch that is still visible.
    /// `drawOrder` is the canvas ink, first stroke first, so a later stroke that
    /// reaches further left or higher does not move the corner. An erased stroke
    /// is missing from `drawOrder`. A faded stroke fails `isVisible`. The next
    /// earliest stroke that is still drawn takes the corner.
    func anchor(drawOrder: [String], isVisible: (String) -> Bool) -> CGPoint? {
        let live = Set(strokeIds)
        for id in drawOrder where live.contains(id) && isVisible(id) {
            if let corner = topLeft(id) { return corner }
        }
        // The stroke can be in the batch before the canvas lists its id.
        for id in strokeIds where isVisible(id) {
            if let corner = topLeft(id) { return corner }
        }
        return nil
    }

    private func topLeft(_ id: String) -> CGPoint? {
        guard let box = boxes[id], !box.isNull else { return nil }
        return CGPoint(x: box.minX, y: box.minY)
    }

    /// The batch id new agentic strokes join, opening one if needed.
    mutating func batchForNewStroke(makeId: () -> String) -> String {
        if let batch { return batch }
        let id = makeId()
        batch = id
        return id
    }

    /// Adds a stroke saved with this batch's id. Strokes from an older batch stay out.
    mutating func add(strokeId: String, batch strokeBatch: String?, bbox: CGRect) {
        guard let batch, strokeBatch == batch, !strokeIds.contains(strokeId) else { return }
        strokeIds.append(strokeId)
        boxes[strokeId] = bbox
    }

    /// A batch stroke moved (lasso), so its share of the Ask box moves with it.
    mutating func update(strokeId: String, bbox: CGRect) {
        guard strokeIds.contains(strokeId) else { return }
        boxes[strokeId] = bbox
    }

    mutating func remove(strokeId: String) {
        strokeIds.removeAll { $0 == strokeId }
        boxes[strokeId] = nil
    }

    /// Drops strokes the page no longer draws (erased, undone, reloaded away).
    mutating func keep(only live: Set<String>) {
        for id in strokeIds where !live.contains(id) { remove(strokeId: id) }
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

// MARK: - Agentic pen live glow

/// The glow under the agentic pen while it is down. Like perfect-freehand's
/// one input array per pointer-down, every pen-down starts an empty buffer
/// owned by that touch. Samples from any other touch, or from this touch after
/// it lifted, are dropped, so one letter's points never land in the next.
/// PencilKit owns the ink; the saved stroke, not this buffer, draws the glow
/// once the stroke is on the page.
struct WriteLiveTrail: Equatable {
    /// Closer samples than this add nothing to the glow.
    static let minStep: CGFloat = 0.3

    private(set) var touch: Int?
    private(set) var points: [CGPoint] = []

    var isActive: Bool { touch != nil }

    mutating func begin(touch: Int, points first: [CGPoint]) {
        self.touch = touch
        points = []
        append(first)
    }

    /// False when the samples belong to no open stroke.
    @discardableResult
    mutating func move(touch: Int, points more: [CGPoint]) -> Bool {
        guard self.touch == touch else { return false }
        append(more)
        return true
    }

    /// Closes the stroke. The points stay for the hand-off to the saved glow.
    @discardableResult
    mutating func end(touch: Int, points last: [CGPoint] = []) -> Bool {
        guard self.touch == touch else { return false }
        append(last)
        self.touch = nil
        return true
    }

    mutating func clear() {
        touch = nil
        points = []
    }

    mutating func shift(dx: CGFloat, dy: CGFloat) {
        points = points.map { CGPoint(x: $0.x + dx, y: $0.y + dy) }
    }

    private mutating func append(_ more: [CGPoint]) {
        for p in more {
            if let last = points.last, hypot(last.x - p.x, last.y - p.y) < Self.minStep { continue }
            points.append(p)
        }
    }
}

/// Links in a text box. `write/text-links.mjs` has the same rules for the web and the server.
///
/// `[label](https://example.com)` shows only the label. A bare https:// or www.
/// address is a link too. Anything else stays the characters that were typed.
struct WriteTextLinks: Equatable {
    struct Link: Equatable {
        var range: NSRange
        var url: URL
    }

    /// The words the page shows.
    private(set) var text = ""
    /// Ranges in `text`.
    private(set) var links: [Link] = []

    private static let labeled = try! NSRegularExpression(pattern: #"\[([^\[\]\n]+)\]\(((?:[^\s()]|\([^\s()]*\))+)\)"#)
    private static let bare = try! NSRegularExpression(pattern: #"(?i)(?:https?://|www\.)[^\s<>"'\[\]{}]+"#)

    init(_ source: String) {
        let ns = source as NSString
        var from = 0
        for match in Self.labeled.matches(in: source, range: NSRange(location: 0, length: ns.length)) {
            guard let url = Self.safeURL(ns.substring(with: match.range(at: 2))) else { continue }
            addPlain(ns.substring(with: NSRange(location: from, length: match.range.location - from)))
            let label = ns.substring(with: match.range(at: 1))
            links.append(Link(range: NSRange(location: text.utf16.count, length: label.utf16.count), url: url))
            text += label
            from = match.range.upperBound
        }
        addPlain(ns.substring(from: from))
    }

    private mutating func addPlain(_ chunk: String) {
        let ns = chunk as NSString
        let start = text.utf16.count
        for match in Self.bare.matches(in: chunk, range: NSRange(location: 0, length: ns.length)) {
            let shown = Self.trimmed(ns.substring(with: match.range))
            guard let url = Self.safeURL(shown) else { continue }
            links.append(Link(range: NSRange(location: start + match.range.location, length: shown.utf16.count), url: url))
        }
        text += chunk
    }

    /// Only http, https, and mailto open. The same check covers links printed in a PDF.
    static func safeURL(_ raw: String) -> URL? {
        let isBare = raw.range(of: "www.", options: [.anchored, .caseInsensitive]) != nil
        guard let parts = URLComponents(string: isBare ? "https://\(raw)" : raw) else { return nil }
        switch parts.scheme?.lowercased() {
        case "http", "https": return parts.host?.isEmpty == false ? parts.url : nil
        case "mailto": return parts.path.isEmpty ? nil : parts.url
        default: return nil
        }
    }

    /// A bare address without the punctuation of the sentence around it.
    private static func trimmed(_ token: String) -> String {
        var s = token
        while let last = s.last {
            let extraParen = last == ")" && s.filter { $0 == ")" }.count > s.filter { $0 == "(" }.count
            guard ",.;:!?".contains(last) || extraParen else { break }
            s.removeLast()
        }
        return s
    }
}
