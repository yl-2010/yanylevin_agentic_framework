import CoreGraphics
import Foundation

// Canvas rules with no UIKit or PencilKit, so ios/WriteCanvasTests can run them on macOS.

enum WriteTool: String, CaseIterable, Codable {
    case pen, highlighter, eraser, agentic, lasso, text

    var isInking: Bool { self == .pen || self == .highlighter || self == .agentic }
}

enum WriteEraserMode: String, Codable {
    /// `PKEraserTool(.vector)`: removes whole strokes.
    case stroke
    /// `PKEraserTool(.bitmap)`: cuts strokes; the canvas splits them into new strokes.
    case partial
}

/// `UIPencilInteraction.preferredTapAction` / `preferredSqueezeAction`, mirrored.
enum WritePencilAction: Equatable {
    case ignore, switchEraser, switchPrevious, showColorPalette, showInkAttributes, showContextualPalette, runSystemShortcut
}

#if canImport(UIKit)
import UIKit

extension WritePencilAction {
    init(_ preferred: UIPencilPreferredAction) {
        switch preferred {
        case .ignore: self = .ignore
        case .switchEraser: self = .switchEraser
        case .switchPrevious: self = .switchPrevious
        case .showColorPalette: self = .showColorPalette
        case .showInkAttributes: self = .showInkAttributes
        case .showContextualPalette: self = .showContextualPalette
        case .runSystemShortcut: self = .runSystemShortcut
        @unknown default: self = .ignore
        }
    }
}
#endif

enum WritePaletteRow: Equatable {
    case all, colors, widths
}

enum WritePencilOutcome: Equatable {
    case none
    case toolChanged
    case showPalette(WritePaletteRow)
}

struct WritePenPreset: Equatable, Codable {
    var colorHex: String
    var width: Double
}

struct WriteToolState: Equatable {
    static let highlighterAlpha = 0.35

    private(set) var tool: WriteTool = .pen
    /// The last tool that was not the current one, for `.switchPrevious`.
    private(set) var previous: WriteTool = .pen
    /// Where `.switchEraser` returns to from the eraser.
    private(set) var beforeEraser: WriteTool = .pen
    var eraserMode: WriteEraserMode = .stroke

    var penPresets: [WritePenPreset] = [
        .init(colorHex: "#000000", width: 2.5),
        .init(colorHex: "#1f5fbf", width: 2.5),
        .init(colorHex: "#c62828", width: 4),
    ]
    var penPreset = 0
    var highlighterPresets: [WritePenPreset] = [
        .init(colorHex: "#ffd60a", width: 18),
        .init(colorHex: "#34c759", width: 18),
        .init(colorHex: "#ff6fb5", width: 18),
    ]
    var highlighterPreset = 0
    var agenticWidth = 2.5

    /// The inking tool the color and width rows edit. The agentic pen's color is fixed.
    var activePresetTool: WriteTool {
        switch tool {
        case .highlighter, .agentic: return tool
        case .eraser: return beforeEraser.isInking ? beforeEraser : .pen
        case .pen, .lasso, .text: return .pen
        }
    }

    var currentPen: WritePenPreset { penPresets[min(penPreset, penPresets.count - 1)] }
    var currentHighlighter: WritePenPreset { highlighterPresets[min(highlighterPreset, highlighterPresets.count - 1)] }

    mutating func select(_ next: WriteTool) {
        guard next != tool else { return }
        previous = tool
        if next == .eraser { beforeEraser = tool }
        tool = next
    }

    /// A capsule or palette tap. Tapping the eraser again flips stroke and partial.
    mutating func tap(_ next: WriteTool) {
        if next == .eraser, tool == .eraser {
            eraserMode = eraserMode == .stroke ? .partial : .stroke
            return
        }
        select(next)
    }

    mutating func choosePreset(_ index: Int, for presetTool: WriteTool) {
        switch presetTool {
        case .highlighter:
            highlighterPreset = max(0, min(index, highlighterPresets.count - 1))
        default:
            penPreset = max(0, min(index, penPresets.count - 1))
        }
        if tool != presetTool { select(presetTool) }
    }

    func colorHex(for presetTool: WriteTool) -> String {
        presetTool == .highlighter ? currentHighlighter.colorHex : currentPen.colorHex
    }

    mutating func setColor(_ hex: String, for presetTool: WriteTool) {
        if presetTool == .highlighter { highlighterPresets[highlighterPreset].colorHex = hex } else { penPresets[penPreset].colorHex = hex }
    }

    mutating func setWidth(_ width: Double, for presetTool: WriteTool) {
        switch presetTool {
        case .highlighter: highlighterPresets[highlighterPreset].width = width
        case .agentic: agenticWidth = width
        default: penPresets[penPreset].width = width
        }
    }

    /// Double tap. Runs on every tap.
    mutating func handleTap(_ action: WritePencilAction) -> WritePencilOutcome {
        perform(action)
    }

    /// Squeeze. Acts only when the squeeze ends, so squeeze-and-hold does not flicker.
    mutating func handleSqueeze(_ action: WritePencilAction, ended: Bool) -> WritePencilOutcome {
        guard ended else { return .none }
        return perform(action)
    }

    private mutating func perform(_ action: WritePencilAction) -> WritePencilOutcome {
        switch action {
        case .ignore, .runSystemShortcut:
            return .none
        case .switchEraser:
            select(tool == .eraser ? beforeEraser : .eraser)
            return .toolChanged
        case .switchPrevious:
            select(previous)
            return .toolChanged
        case .showColorPalette:
            return .showPalette(.colors)
        case .showInkAttributes:
            return .showPalette(.widths)
        case .showContextualPalette:
            return .showPalette(.all)
        }
    }
}

// MARK: - Palette placement

enum WritePalettePlacement {
    /// Frame for a palette of `size` in `bounds`. Prefers the hover point, then the
    /// last Pencil point, then just above the tool capsule. Always kept on screen.
    static func frame(
        size: CGSize,
        hover: CGPoint?,
        lastPencil: CGPoint?,
        capsuleTop: CGPoint,
        in bounds: CGRect,
        margin: CGFloat = 12,
        gap: CGFloat = 16
    ) -> CGRect {
        let anchor: CGPoint
        let preferAbove: Bool
        if let p = hover ?? lastPencil {
            anchor = p
            preferAbove = true
        } else {
            anchor = CGPoint(x: capsuleTop.x, y: capsuleTop.y)
            preferAbove = true
        }
        var x = anchor.x - size.width / 2
        var y = preferAbove ? anchor.y - gap - size.height : anchor.y + gap
        let safe = bounds.insetBy(dx: margin, dy: margin)
        if y < safe.minY { y = anchor.y + gap }
        x = min(max(x, safe.minX), max(safe.minX, safe.maxX - size.width))
        y = min(max(y, safe.minY), max(safe.minY, safe.maxY - size.height))
        return CGRect(origin: CGPoint(x: x, y: y), size: size)
    }
}

// MARK: - Infinite content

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


/// The Freeform-style color row: black, white, then the spectrum.
enum WriteColorRow {
    static let colors = ["#000000", "#ffffff", "#ff3b30", "#ff9500", "#ffcc00", "#34c759",
                         "#00c7be", "#32ade6", "#007aff", "#5856d6", "#af52de", "#ff2d55"]

    /// Compares `#rrggbb`, ignoring case and any alpha suffix.
    static func same(_ a: String, _ b: String) -> Bool {
        a.lowercased().prefix(7) == b.lowercased().prefix(7)
    }

    /// A color the row has no dot for, shown as one extra selected dot.
    static func custom(_ current: String) -> String? {
        colors.contains { same($0, current) } ? nil : current
    }
}

enum WriteAskAgentVisibility {
    /// Picking the pen or highlighter after the agentic pen drops the open batch and its button.
    static func hides(from old: WriteTool, to new: WriteTool) -> Bool {
        old == .agentic && (new == .pen || new == .highlighter)
    }
}
