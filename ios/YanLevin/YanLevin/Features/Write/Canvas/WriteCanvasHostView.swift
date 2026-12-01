import PencilKit
import UIKit

/// PKCanvasView whose undo manager routes to `WritePageSession`, so buttons,
/// ⌘Z, and the system two- and three-finger gestures share one stack.
final class WriteInkCanvasView: PKCanvasView {
    let routedUndo = WriteRoutedUndoManager()

    override var undoManager: UndoManager? { routedUndo }
    override var canBecomeFirstResponder: Bool { true }
}

/// PencilKit still registers its own actions here; the canvas clears them after
/// each diff. `undo()` and `redo()` never run them.
final class WriteRoutedUndoManager: UndoManager {
    var onUndo: (() -> Void)?
    var onRedo: (() -> Void)?

    override var canUndo: Bool { onUndo != nil }
    override var canRedo: Bool { onRedo != nil }
    override func undo() { onUndo?() }
    override func redo() { onRedo?() }
}

/// Cheap per-stroke check so a diff converts only strokes that really changed.
private struct WriteStrokePrint: Equatable {
    var transform: CGAffineTransform
    var count: Int
    var ink: PKInk.InkType
    var color: UIColor
    var first: CGPoint

    init(_ s: PKStroke) {
        transform = s.transform
        count = s.path.count
        ink = s.ink.inkType
        color = s.ink.color
        first = s.path.first?.location ?? .zero
    }
}

/// The canvas: object layer, ink, and agent effects in one zoom transform.
/// Page point = canvas point + `contentOrigin`.
@MainActor
final class WriteCanvasHostView: UIView, PKCanvasViewDelegate, UIPencilInteractionDelegate, UIGestureRecognizerDelegate {
    let canvas = WriteInkCanvasView()
    let objectLayer = WriteObjectLayerView()
    let effects = WriteAgentEffectsView()

    weak var controller: WriteCanvasController?

    private(set) var contentOrigin: CGPoint = .zero
    private(set) var extent: CGSize = .zero
    private var laidOut = false
    private var fixedExtent = WriteCanvasDemo.fixedExtent

    private var table = WriteStrokeTable()
    private var keyFor: [String: WriteStrokeKey] = [:]
    private var prints: [WriteStrokeKey: WriteStrokePrint] = [:]
    private var topZ: String?
    private var suppress = 0
    private var gestureCall = WriteCallID.newGesture()
    private var gestureTool: WriteTool = .pen
    private var pendingAgentStrokes: [WriteObject] = []

    private(set) var lastPencilPoint: CGPoint?
    private let glowTrail = CAShapeLayer()
    private let glowPath = UIBezierPath()
    private lazy var textTap = UITapGestureRecognizer(target: self, action: #selector(handleTextTap(_:)))
    private lazy var paletteHold = UILongPressGestureRecognizer(target: self, action: #selector(handlePaletteHold(_:)))

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear

        canvas.delegate = self
        canvas.backgroundColor = .clear
        canvas.isOpaque = false
        canvas.drawingPolicy = WriteCanvasDemo.anyInput ? .anyInput : .pencilOnly
        canvas.minimumZoomScale = 0.25
        canvas.maximumZoomScale = 6
        canvas.showsVerticalScrollIndicator = false
        canvas.showsHorizontalScrollIndicator = false
        canvas.contentInsetAdjustmentBehavior = .never
        canvas.bouncesZoom = true
        addSubview(canvas)

        for v in [objectLayer, effects] as [UIView] {
            v.layer.anchorPoint = .zero
            v.isUserInteractionEnabled = false
        }
        objectLayer.isUserInteractionEnabled = true
        canvas.insertSubview(objectLayer, at: 0)
        canvas.addSubview(effects)

        glowTrail.fillColor = nil
        glowTrail.lineCap = .round
        glowTrail.lineJoin = .round
        glowTrail.shadowOpacity = 0.9
        glowTrail.shadowRadius = 6
        glowTrail.shadowOffset = .zero
        effects.layer.addSublayer(glowTrail)

        canvas.drawingGestureRecognizer.addTarget(self, action: #selector(trackDrawing(_:)))

        textTap.isEnabled = false
        textTap.delegate = self
        addGestureRecognizer(textTap)

        paletteHold.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
        paletteHold.minimumPressDuration = 0.5
        paletteHold.delegate = self
        addGestureRecognizer(paletteHold)

        addInteraction(UIPencilInteraction(delegate: self))
        let hover = UIHoverGestureRecognizer(target: self, action: #selector(trackHover(_:)))
        addGestureRecognizer(hover)

        canvas.routedUndo.onUndo = { [weak self] in self?.controller?.undo() }
        canvas.routedUndo.onRedo = { [weak self] in self?.controller?.redo() }

        objectLayer.onCommitText = { [weak self] object in self?.commitText(object) }
        objectLayer.onEditingChanged = { [weak self] editing in self?.controller?.isEditingText = editing }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override func layoutSubviews() {
        super.layoutSubviews()
        canvas.frame = bounds
        if !laidOut, bounds.width > 0, controller?.session != nil {
            reloadAll(scrollHome: true)
        }
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil { canvas.becomeFirstResponder() }
    }

    var zoom: CGFloat { canvas.zoomScale }

    // MARK: Coordinates

    func viewPoint(page p: CGPoint) -> CGPoint {
        WriteCanvasGeometry.viewPoint(page: p, origin: contentOrigin, zoom: zoom, contentOffset: canvas.contentOffset)
    }

    func pagePoint(view p: CGPoint) -> CGPoint {
        let c = CGPoint(x: (p.x + canvas.contentOffset.x) / zoom, y: (p.y + canvas.contentOffset.y) / zoom)
        return WriteCanvasGeometry.pagePoint(canvas: c, origin: contentOrigin)
    }

    func viewRect(page r: CGRect) -> CGRect {
        let a = viewPoint(page: r.origin)
        return CGRect(x: a.x, y: a.y, width: r.width * zoom, height: r.height * zoom)
    }

    /// Visible area in canvas points.
    private var visibleCanvasRect: CGRect {
        CGRect(x: canvas.contentOffset.x / zoom, y: canvas.contentOffset.y / zoom, width: bounds.width / zoom, height: bounds.height / zoom)
    }

    func scrollTo(page p: CGPoint, animated: Bool) {
        let c = WriteCanvasGeometry.canvasPoint(page: p, origin: contentOrigin)
        let offset = CGPoint(x: c.x * zoom - bounds.width / 2, y: c.y * zoom - bounds.height / 2)
        canvas.setContentOffset(offset, animated: animated)
    }

    // MARK: Loading

    /// Rebuilds the drawing and object layer from the session's cache.
    func reloadAll(scrollHome: Bool = false) {
        guard let session = controller?.session, bounds.width > 0 else { return }
        laidOut = true
        let started = CACurrentMediaTime()
        objectLayer.pageId = session.pageId
        let objects = session.cache.objects
        defer {
            if WriteCanvasDemo.spikeStrokes > 0 {
                let ms = Int((CACurrentMediaTime() - started) * 1000)
                NSLog("%@", "[write-spike] strokes=\(canvas.drawing.strokes.count) load_ms=\(ms) resident_mb=\(Self.residentMB())")
            }
        }
        if scrollHome || extent == .zero {
            let union = objects.compactMap { WriteCanvasGeometry.rect($0.bbox) }.reduce(CGRect.null) { $0.union($1) }
            let bounds = WriteCanvasGeometry.rect(session.cache.page.bounds).map { $0.union(union) } ?? union
            let layout = WriteCanvasGeometry.initialLayout(pageBounds: bounds.isNull ? nil : bounds, viewport: self.bounds.size, fixed: fixedExtent)
            contentOrigin = layout.origin
            extent = layout.extent
        }
        let (drawing, newTable) = WriteDrawingConverter.drawing(from: objects, contentOrigin: contentOrigin)
        table = newTable
        keyFor = Dictionary(newTable.ids.map { ($0.value, $0.key) }, uniquingKeysWith: { a, _ in a })
        prints = [:]
        for s in drawing.strokes { prints[WriteStrokeKey(s)] = WriteStrokePrint(s) }
        topZ = objects.compactMap(\.z).max()
        pendingAgentStrokes = []
        setDrawing(drawing)
        objectLayer.reload(objects.filter { $0.type != .stroke }, origin: contentOrigin)
        applyExtent()
        if scrollHome {
            let home = session.cache.page.home
            let zoomHome = home.flatMap { $0.count > 2 ? CGFloat($0[2]) : nil } ?? 1
            canvas.zoomScale = min(max(zoomHome, canvas.minimumZoomScale), canvas.maximumZoomScale)
            applyExtent()
            let topLeft = home.flatMap { $0.count > 1 ? CGPoint(x: $0[0], y: $0[1]) : nil } ?? .zero
            let c = WriteCanvasGeometry.canvasPoint(page: topLeft, origin: contentOrigin)
            canvas.contentOffset = CGPoint(x: c.x * zoom, y: c.y * zoom)
        }
    }

    private func setDrawing(_ drawing: PKDrawing) {
        suppress += 1
        canvas.drawing = drawing
        suppress -= 1
    }

    private func applyExtent() {
        canvas.contentSize = CGSize(width: extent.width * zoom, height: extent.height * zoom)
        let t = CGAffineTransform(scaleX: zoom, y: zoom)
        for v in [objectLayer, effects] as [UIView] {
            v.transform = .identity
            v.bounds = CGRect(origin: .zero, size: extent)
            v.center = .zero
            v.transform = t
        }
        canvas.bringSubviewToFront(effects)
    }

    // MARK: Infinite content

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        growIfNeeded()
        controller?.viewportChanged()
    }

    func scrollViewDidZoom(_ scrollView: UIScrollView) {
        applyExtent()
        controller?.viewportChanged()
    }

    private func growIfNeeded() {
        guard !fixedExtent, extent != .zero, bounds.width > 0 else { return }
        let margin = WriteCanvasGeometry.margin(viewport: bounds.size, zoom: zoom)
        let g = WriteCanvasGeometry.growth(visible: visibleCanvasRect, extent: extent, margin: margin)
        guard !g.isEmpty else { return }
        extent.width += g.left + g.right
        extent.height += g.top + g.bottom
        if g.left > 0 || g.top > 0 {
            // Growing left or top moves the origin; shift everything so page points stay put.
            contentOrigin.x -= g.left
            contentOrigin.y -= g.top
            let shift = CGAffineTransform(translationX: g.left, y: g.top)
            let moved = canvas.drawing.transformed(using: shift)
            prints = [:]
            for s in moved.strokes { prints[WriteStrokeKey(s)] = WriteStrokePrint(s) }
            setDrawing(moved)
            objectLayer.shift(origin: contentOrigin)
            effects.shift(dx: g.left, dy: g.top)
            let offset = canvas.contentOffset
            applyExtent()
            canvas.contentOffset = CGPoint(x: offset.x + g.left * zoom, y: offset.y + g.top * zoom)
        } else {
            applyExtent()
        }
    }

    // MARK: Tools

    func apply(tools: WriteToolState, agentColor: UIColor) {
        let tool: PKTool
        switch tools.tool {
        case .pen:
            let p = tools.currentPen
            tool = PKInkingTool(.pen, color: WriteDrawingConverter.color(p.colorHex), width: p.width)
        case .highlighter:
            let p = tools.currentHighlighter
            tool = PKInkingTool(.marker, color: WriteDrawingConverter.color(p.colorHex).withAlphaComponent(WriteToolState.highlighterAlpha), width: p.width)
        case .agentic:
            tool = PKInkingTool(.pen, color: agentColor, width: tools.agenticWidth)
        case .eraser:
            tool = PKEraserTool(tools.eraserMode == .stroke ? .vector : .bitmap)
        case .lasso:
            tool = PKLassoTool()
        case .text:
            tool = PKLassoTool()
        }
        canvas.tool = tool
        let texting = tools.tool == .text
        canvas.drawingGestureRecognizer.isEnabled = !texting
        textTap.isEnabled = texting
        glowTrail.strokeColor = agentColor.withAlphaComponent(0.35).cgColor
        glowTrail.shadowColor = agentColor.cgColor
    }

    // MARK: Drawing changes

    func canvasViewDidBeginUsingTool(_ canvasView: PKCanvasView) {
        gestureCall = WriteCallID.newGesture()
        gestureTool = controller?.tools.tool ?? .pen
    }

    func canvasViewDrawingDidChange(_ canvasView: PKCanvasView) {
        guard suppress == 0 else { return }
        diffAndCommit()
    }

    private func diffAndCommit() {
        guard let session = controller?.session else { return }
        let strokes = canvas.drawing.strokes
        var out: [PKStroke] = []
        out.reserveCapacity(strokes.count)
        var rewrite = false
        var seen = Set<WriteStrokeKey>()
        var added: [WriteObject] = []
        var changed: [WriteObject] = []
        let now = Date()
        var bump = 0

        func fresh(_ s: PKStroke) -> PKStroke {
            bump += 1
            let path = PKStrokePath(controlPoints: Array(s.path), creationDate: now.addingTimeInterval(Double(bump) / 1000))
            return PKStroke(ink: s.ink, path: path, transform: s.transform, mask: nil, randomSeed: UInt32.random(in: 1...UInt32.max))
        }

        for original in strokes {
            var pieces = [original]
            if original.mask != nil {
                pieces = split(original).map(fresh)
                rewrite = true
            }
            for var s in pieces {
                var key = WriteStrokeKey(s)
                if seen.contains(key) {
                    // A lasso paste copies seed and date; a paste is a new stroke.
                    s = fresh(s)
                    key = WriteStrokeKey(s)
                    rewrite = true
                }
                seen.insert(key)
                out.append(s)
                let print = WriteStrokePrint(s)
                if let id = table.ids[key], let old = table.objects[id] {
                    guard prints[key] != print else { continue }
                    prints[key] = print
                    var o = WriteDrawingConverter.object(from: s, base: old, contentOrigin: contentOrigin, now: now)
                    guard o.pts != old.pts || o.color != old.color || o.ink != old.ink else { continue }
                    o.by = WriteAuthor.iPad
                    table.set(key, o)
                    changed.append(o)
                } else {
                    prints[key] = print
                    topZ = WriteZIndex.after(topZ)
                    var base = WriteObject(id: WriteULID.make(date: now), type: .stroke)
                    base.z = topZ
                    if gestureTool == .agentic, let controller {
                        base.agentic = controller.agentic.batchForNewStroke { WriteULID.make() }
                    }
                    let o = WriteDrawingConverter.object(from: s, base: base, contentOrigin: contentOrigin, now: now)
                    table.set(key, o)
                    keyFor[o.id] = key
                    added.append(o)
                    if o.agentic != nil, let r = WriteCanvasGeometry.rect(o.bbox) {
                        controller?.agentic.add(strokeId: o.id, bbox: r)
                    }
                }
            }
        }
        var removed: [String] = []
        for (key, id) in table.ids where !seen.contains(key) {
            removed.append(id)
        }
        for id in removed {
            if let key = keyFor.removeValue(forKey: id) {
                table.remove(key)
                prints[key] = nil
            }
            controller?.agentic.remove(strokeId: id)
        }
        if rewrite { setDrawing(PKDrawing(strokes: out)) }
        let ops: [WriteOp] = added.map { .put($0) } + changed.map { .put($0) } + removed.sorted().map { .del($0) }
        canvas.routedUndo.removeAllActions()
        guard !ops.isEmpty else { return }
        session.commit(ops, call: gestureCall)
        controller?.didCommitLocal()
        if gestureTool == .agentic { effects.setBatchGlow(ids: controller?.agentic.strokeIds ?? [], objects: table.objects, origin: contentOrigin, color: controller?.agentUIColor ?? .orange) }
    }

    /// Point runs of a masked (partly erased) stroke that are still visible.
    private func split(_ s: PKStroke) -> [PKStroke] {
        guard let mask = s.mask else { return [s] }
        let points = Array(s.path)
        let runs = WriteStrokeSplit.keptRuns(count: points.count) { mask.contains(points[$0].location) }
        return runs.map { r in
            PKStroke(ink: s.ink, path: PKStrokePath(controlPoints: Array(points[r]), creationDate: s.path.creationDate), transform: s.transform, mask: nil, randomSeed: s.randomSeed)
        }
    }

    // MARK: Remote changes

    /// Applies edits that came from the session: agent tools, other clients, undo, redo.
    func apply(_ change: WriteChange, author: String?) {
        if change.reloaded {
            reloadAll()
            return
        }
        var strokes = canvas.drawing.strokes
        var index: [WriteStrokeKey: Int] = [:]
        for (i, s) in strokes.enumerated() { index[WriteStrokeKey(s)] = i }
        var drop = Set<Int>()
        var newAgent: [WriteObject] = []
        var lastAgentPoint: CGPoint?

        for o in change.upserted {
            let by = o.by ?? author
            let isAgent = WriteAgentEditCheck.isAgent(by)
            if o.type != .stroke {
                objectLayer.upsert(o, origin: contentOrigin, animated: isAgent, glow: isAgent ? controller?.agentUIColor : nil)
                if isAgent, let c = WriteCanvasGeometry.rect(o.bbox).map({ CGPoint(x: $0.midX, y: $0.midY) }) { lastAgentPoint = c }
                continue
            }
            let old = table.objects[o.id]
            if WriteAgentEditCheck.needsGhost(old: old, new: o, author: by), let old {
                showGhost(of: old, author: by)
            }
            if let key = keyFor[o.id], let i = index[key] {
                guard let s = WriteDrawingConverter.stroke(from: o, contentOrigin: contentOrigin) else { continue }
                strokes[i] = s
                table.remove(key)
                prints[key] = nil
                let k = WriteStrokeKey(s)
                index[k] = i
                track(o, stroke: s)
            } else if isAgent {
                newAgent.append(o)
            } else if let s = WriteDrawingConverter.stroke(from: o, contentOrigin: contentOrigin) {
                strokes.append(s)
                index[WriteStrokeKey(s)] = strokes.count - 1
                track(o, stroke: s)
            }
            if isAgent, let r = WriteCanvasGeometry.rect(o.bbox) { lastAgentPoint = CGPoint(x: r.midX, y: r.midY) }
            if let z = o.z, z > (topZ ?? "") { topZ = z }
        }
        for id in change.removed {
            if let key = keyFor[id] {
                let old = table.objects[id]
                if WriteAgentEditCheck.needsGhost(old: old, new: nil, author: author), let old {
                    showGhost(of: old, author: author)
                    if let r = WriteCanvasGeometry.rect(old.bbox) { lastAgentPoint = CGPoint(x: r.midX, y: r.midY) }
                }
                if let i = index[key] { drop.insert(i) }
                table.remove(key)
                prints[key] = nil
                keyFor[id] = nil
            } else {
                objectLayer.remove(id)
            }
        }
        if !drop.isEmpty {
            strokes = strokes.enumerated().filter { !drop.contains($0.offset) }.map(\.element)
        }
        setDrawing(PKDrawing(strokes: strokes))
        if !newAgent.isEmpty { drawOn(newAgent) }
        if let p = lastAgentPoint {
            effects.markAgentEdit(at: WriteCanvasGeometry.canvasPoint(page: p, origin: contentOrigin), color: controller?.agentUIColor ?? .orange, zoom: zoom)
            controller?.agentEdited(at: p)
        }
    }

    private func track(_ o: WriteObject, stroke s: PKStroke) {
        let key = WriteStrokeKey(s)
        table.set(key, o)
        keyFor[o.id] = key
        prints[key] = WriteStrokePrint(s)
    }

    /// Agent strokes draw on along their points over 300 ms with a glow, then join the drawing.
    private func drawOn(_ objects: [WriteObject]) {
        let color = controller?.agentUIColor ?? .orange
        let duration: TimeInterval = 0.3
        for o in objects { effects.drawOn(o, origin: contentOrigin, duration: duration, glow: color) }
        pendingAgentStrokes.append(contentsOf: objects)
        DispatchQueue.main.asyncAfter(deadline: .now() + duration) { [weak self] in
            self?.landPendingAgentStrokes()
        }
    }

    private func landPendingAgentStrokes() {
        guard !pendingAgentStrokes.isEmpty, let session = controller?.session else { return }
        let landing = pendingAgentStrokes
        pendingAgentStrokes = []
        var strokes = canvas.drawing.strokes
        for o in landing {
            guard let live = session.cache.object(o.id), !live.isDeleted, keyFor[live.id] == nil,
                  let s = WriteDrawingConverter.stroke(from: live, contentOrigin: contentOrigin) else { continue }
            strokes.append(s)
            track(live, stroke: s)
        }
        setDrawing(PKDrawing(strokes: strokes))
    }

    private func showGhost(of old: WriteObject, author: String?) {
        effects.ghost(old, origin: contentOrigin, seconds: 3)
        guard let r = WriteCanvasGeometry.rect(old.bbox) else { return }
        controller?.showUndoChip(at: CGPoint(x: r.midX, y: r.minY), author: author)
    }

    // MARK: Text

    @objc private func handleTextTap(_ g: UITapGestureRecognizer) {
        let page = pagePoint(view: g.location(in: self))
        if let hit = objectLayer.textObject(atPage: page) {
            objectLayer.beginEditing(hit, origin: contentOrigin)
            return
        }
        var o = WriteObject(id: WriteULID.make(), type: .text)
        o.x = Double(page.x)
        o.y = Double(page.y - 12)
        o.w = 320
        o.h = 28
        o.text = ""
        o.font = "SF Pro"
        o.size = 18
        o.color = "#1c1c1e"
        o.by = WriteAuthor.iPad
        topZ = WriteZIndex.after(topZ)
        o.z = topZ
        objectLayer.beginEditing(o, origin: contentOrigin, isNew: true)
    }

    private func commitText(_ object: WriteObject?) {
        guard let object, let session = controller?.session else { return }
        let existing = session.cache.object(object.id)
        let empty = (object.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if empty {
            if existing != nil { session.commit([.del(object.id)]) }
            objectLayer.remove(object.id)
        } else {
            var o = object
            o.updated = WriteDrawingConverter.isoString(Date())
            if let x = o.x, let y = o.y, let w = o.w, let h = o.h { o.bbox = [x, y, x + w, y + h] }
            guard o != existing else { return }
            session.commit([.put(o)])
            objectLayer.upsert(o, origin: contentOrigin, animated: false, glow: nil)
        }
        controller?.didCommitLocal()
    }

    // MARK: Pencil

    @objc private func trackDrawing(_ g: UIGestureRecognizer) {
        let p = g.location(in: self)
        lastPencilPoint = p
        guard gestureTool == .agentic || controller?.tools.tool == .agentic else { return }
        let c = g.location(in: effects)
        switch g.state {
        case .began:
            glowPath.removeAllPoints()
            glowPath.move(to: c)
        case .changed:
            glowPath.addLine(to: c)
            glowTrail.lineWidth = CGFloat(controller?.tools.agenticWidth ?? 2.5) + 4
            glowTrail.path = glowPath.cgPath
        default:
            glowPath.removeAllPoints()
            CATransaction.begin()
            CATransaction.setAnimationDuration(0.4)
            glowTrail.path = nil
            CATransaction.commit()
        }
    }

    @objc private func trackHover(_ g: UIHoverGestureRecognizer) {
        guard g.zOffset > 0 else { return }
        lastPencilPoint = g.location(in: self)
    }

    @objc private func handlePaletteHold(_ g: UILongPressGestureRecognizer) {
        guard g.state == .began else { return }
        controller?.showPalette(.all, at: g.location(in: self))
    }

    func pencilInteraction(_ interaction: UIPencilInteraction, didReceiveTap tap: UIPencilInteraction.Tap) {
        let at = tap.hoverPose.map { interaction.view?.convert($0.location, to: self) ?? $0.location }
        controller?.handlePencilTap(WritePencilAction(UIPencilInteraction.preferredTapAction), hover: at)
    }

    func pencilInteraction(_ interaction: UIPencilInteraction, didReceiveSqueeze squeeze: UIPencilInteraction.Squeeze) {
        let at = squeeze.hoverPose.map { interaction.view?.convert($0.location, to: self) ?? $0.location }
        controller?.handlePencilSqueeze(WritePencilAction(UIPencilInteraction.preferredSqueezeAction), ended: squeeze.phase == .ended, hover: at)
    }

    func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
        true
    }

    // MARK: Simulator checks

    static func residentMB() -> Int {
        var info = mach_task_basic_info()
        var count = mach_msg_type_number_t(MemoryLayout<mach_task_basic_info>.size / MemoryLayout<natural_t>.size)
        let kr = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(MACH_TASK_BASIC_INFO), $0, &count) }
        }
        return kr == KERN_SUCCESS ? Int(info.resident_size / 1_048_576) : -1
    }

    /// Pans 6 screens up-left in steps, then back to the page home, logging growth.
    func debugScrollAround() {
        let startOrigin = contentOrigin
        var step = 0
        Timer.scheduledTimer(withTimeInterval: 1.0 / 30, repeats: true) { [weak self] timer in
            MainActor.assumeIsolated {
                guard let self else { return timer.invalidate() }
                step += 1
                let o = self.canvas.contentOffset
                self.canvas.contentOffset = CGPoint(x: o.x - 120, y: o.y - 90)
                if step == 60 {
                    timer.invalidate()
                    NSLog("%@", "[write-grow] origin \(startOrigin) -> \(self.contentOrigin) extent=\(self.extent) strokes=\(self.canvas.drawing.strokes.count)")
                    let c = WriteCanvasGeometry.canvasPoint(page: CGPoint(x: -40, y: -60), origin: self.contentOrigin)
                    self.canvas.contentOffset = CGPoint(x: c.x * self.zoom, y: c.y * self.zoom)
                }
            }
        }
    }

    /// Writes "τ?" with the agentic pen as if Yan had, for the simulator.
    func debugDrawAgentic() {
        guard let controller else { return }
        controller.tools.select(.agentic)
        gestureTool = .agentic
        gestureCall = WriteCallID.newGesture()
        let hex = WriteDrawingConverter.hex(controller.agentUIColor)
        let shapes: [(Double) -> CGPoint] = [
            { t in CGPoint(x: 640 + t * 40, y: 120) },
            { t in CGPoint(x: 660 + sin(t * 2) * 2, y: 120 + t * 46) },
            { t in
                let a = -Double.pi + t * Double.pi * 1.6
                return t < 0.75 ? CGPoint(x: 714 + cos(a) * 14, y: 122 + sin(a) * 14 + t * 18) : CGPoint(x: 714, y: 136 + (t - 0.75) * 40)
            },
            { t in CGPoint(x: 714 + t * 1.5, y: 166 + t * 3) },
        ]
        var strokes = canvas.drawing.strokes
        for (i, f) in shapes.enumerated() {
            var o = WriteCanvasDemo.stroke("01DEMO00ASK00000000000000\(i)", color: hex, width: 2.5, steps: 24, f)
            o.t0 = WriteDrawingConverter.isoString(Date().addingTimeInterval(Double(i)))
            if let s = WriteDrawingConverter.stroke(from: o, contentOrigin: contentOrigin) { strokes.append(s) }
        }
        canvas.drawing = PKDrawing(strokes: strokes)
    }
}
