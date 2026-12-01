import PencilKit
import UIKit
import UniformTypeIdentifiers

/// PKCanvasView whose undo manager routes to `WritePageSession`, so buttons,
/// ⌘Z, and the system two- and three-finger gestures share one stack.
final class WriteInkCanvasView: PKCanvasView {
    let routedUndo = WriteRoutedUndoManager()

    override var undoManager: UndoManager? { routedUndo }
    override var canBecomeFirstResponder: Bool { true }
}

/// Records every coalesced point of a stroke. It does not cancel PencilKit's
/// drawing gesture, so the pen still receives the same touches.
final class WriteStrokeSampler: UIGestureRecognizer {
    enum Phase { case began, moved, ended }
    var onEvent: ((Set<UITouch>, UIEvent, Phase) -> Void)?

    override init(target: Any?, action: Selector?) {
        super.init(target: target, action: action)
        cancelsTouchesInView = false
        delaysTouchesBegan = false
        delaysTouchesEnded = false
    }

    override func canPrevent(_ preventedGestureRecognizer: UIGestureRecognizer) -> Bool { false }
    override func canBePrevented(by preventingGestureRecognizer: UIGestureRecognizer) -> Bool { false }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesBegan(touches, with: event)
        if state == .possible { state = .began }
        onEvent?(touches, event, .began)
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesMoved(touches, with: event)
        state = .changed
        onEvent?(touches, event, .moved)
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesEnded(touches, with: event)
        onEvent?(touches, event, .ended)
        state = .ended
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesCancelled(touches, with: event)
        onEvent?(touches, event, .ended)
        state = .cancelled
    }
}

/// PencilKit still registers its own actions here; the canvas clears them after
/// each diff. `undo()` and `redo()` never run them.
final class WriteRoutedUndoManager: UndoManager {
    var onUndo: (() -> Void)?
    var onRedo: (() -> Void)?
    var undoable: () -> Bool = { false }
    var redoable: () -> Bool = { false }

    override var canUndo: Bool { undoable() }
    override var canRedo: Bool { redoable() }
    override func undo() { onUndo?() }
    override func redo() { onRedo?() }

    /// Tells the system undo controls (tool picker, Edit menu) to re-read `canUndo` and `canRedo`.
    func stateChanged() {
        NotificationCenter.default.post(name: .NSUndoManagerCheckpoint, object: self)
    }
}

/// The canvas: object layer, ink, and agent effects in one zoom transform.
/// Page point = canvas point + `contentOrigin`.
@MainActor
final class WriteCanvasHostView: UIView, PKCanvasViewDelegate, UIGestureRecognizerDelegate, @preconcurrency UIEditMenuInteractionDelegate {
    let canvas = WriteInkCanvasView()
    let objectLayer = WriteObjectLayerView()
    let effects = WriteAgentEffectsView()
    let tools = WriteSystemToolPicker()

    weak var controller: WriteCanvasController?

    private(set) var contentOrigin: CGPoint = .zero
    private(set) var extent: CGSize = .zero
    private var laidOut = false
    private var fixedExtent = WriteCanvasDemo.fixedExtent

    private var table = WriteStrokeTable()
    private var topZ: String?
    private var suppress = 0
    private var gestureCall = WriteCallID.newGesture()
    private var gestureTool: WriteTool = .pen
    private var pendingAgentStrokes: [WriteObject] = []
    private var toolInUse = false
    /// Coalesced points of the stroke under the pen. Kept until the next stroke
    /// starts, so a late PencilKit update can still grow the tail.
    private struct PenSample {
        var overlay: CGPoint
        var content: CGPoint
        var time: TimeInterval
    }
    private var live: [PenSample] = []
    private var strokeT0: TimeInterval?
    /// The sampler saw this stroke, so the gesture's single location is not added on top.
    private var samplerSawStroke = false
    private let sampler = WriteStrokeSampler()

    private let inkTrail = CAShapeLayer()
    private let glowTrail = CAShapeLayer()
    private let glowPath = UIBezierPath()
    private lazy var objectPress = UILongPressGestureRecognizer(target: self, action: #selector(handleObjectPress(_:)))
    private lazy var objectMenu = UIEditMenuInteraction(delegate: self)
    private var menuObject: (object: WriteObject, frame: CGRect)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        overrideUserInterfaceStyle = .light
        tools.setPageStyle(.light)

        canvas.delegate = self
        canvas.backgroundColor = .clear
        canvas.isOpaque = false
        canvas.drawingPolicy = WriteCanvasDemo.anyInput ? .anyInput : WriteCanvasDemo.pencilOnly ? .pencilOnly : .default
        canvas.minimumZoomScale = 0.25
        canvas.maximumZoomScale = 6
        canvas.showsVerticalScrollIndicator = false
        canvas.showsHorizontalScrollIndicator = false
        canvas.contentInsetAdjustmentBehavior = .never
        canvas.bouncesZoom = true
        addSubview(canvas)
        #if DEBUG
        if WriteShellDebug.probe { addSubview(WriteCanvasProbe(canvas: canvas)) }
        #endif

        for v in [objectLayer, effects] as [UIView] {
            v.layer.anchorPoint = .zero
            v.isUserInteractionEnabled = false
        }
        objectLayer.isUserInteractionEnabled = true
        canvas.insertSubview(objectLayer, at: 0)
        canvas.addSubview(effects)

        for trail in [inkTrail, glowTrail] {
            trail.fillColor = nil
            trail.lineCap = .round
            trail.lineJoin = .round
        }
        effects.layer.addSublayer(inkTrail)
        effects.layer.addSublayer(glowTrail)
        hideScrollEdgeEffects()

        canvas.drawingGestureRecognizer.addTarget(self, action: #selector(trackDrawing(_:)))
        var sampleTypes = [NSNumber(value: UITouch.TouchType.pencil.rawValue)]
        if WriteCanvasDemo.anyInput {
            sampleTypes.append(NSNumber(value: UITouch.TouchType.direct.rawValue))
            sampleTypes.append(NSNumber(value: UITouch.TouchType.indirectPointer.rawValue))
        }
        sampler.allowedTouchTypes = sampleTypes
        sampler.delegate = self
        sampler.onEvent = { [weak self] touches, event, phase in
            self?.absorb(touches, event: event, phase: phase)
        }
        canvas.addGestureRecognizer(sampler)

        // Fingers only, so a resting Pencil keeps drawing.
        objectPress.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
        objectPress.delegate = self
        addGestureRecognizer(objectPress)
        addInteraction(objectMenu)

        tools.onChange = { [weak self] in self?.applyTool() }
        tools.onRulerChange = { [weak self] on in self?.canvas.isRulerActive = on }
        applyTool()

        canvas.routedUndo.onUndo = { [weak self] in self?.controller?.undo() }
        canvas.routedUndo.onRedo = { [weak self] in self?.controller?.redo() }

        objectLayer.onCommitText = { [weak self] object in self?.commitText(object) }
        objectLayer.onEditingChanged = { [weak self] editing in
            if !editing { self?.canvas.becomeFirstResponder() }
        }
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
        guard window != nil else { return }
        hideScrollEdgeEffects()
        tools.picker.setVisible(true, forFirstResponder: canvas)
        canvas.becomeFirstResponder()
    }

    /// iOS 26 draws a soft edge shadow on the scroll view. With the chat panel
    /// open it shows at the canvas's top-right. The tool picker covers the bottom.
    private func hideScrollEdgeEffects() {
        guard #available(iOS 26.0, *) else { return }
        canvas.topEdgeEffect.isHidden = true
        canvas.leftEdgeEffect.isHidden = true
        canvas.bottomEdgeEffect.isHidden = true
        canvas.rightEdgeEffect.isHidden = true
    }

    /// The page, not the system appearance, sets how ink renders. Left to dark mode,
    /// PencilKit turns black ink white on the white page.
    func setPageIsLight(_ light: Bool) {
        let style: UIUserInterfaceStyle = light ? .light : .dark
        guard overrideUserInterfaceStyle != style else { return }
        overrideUserInterfaceStyle = style
        tools.setPageStyle(style)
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

    /// Visible page rect as `[x, y, w, h]` for `POST /agent/start`.
    func pageViewport() -> [Double]? {
        guard zoom > 0.01, bounds.width > 1, bounds.height > 1 else { return nil }
        let origin = pagePoint(view: .zero)
        let far = pagePoint(view: CGPoint(x: bounds.width, y: bounds.height))
        return [
            Double(min(origin.x, far.x)),
            Double(min(origin.y, far.y)),
            Double(abs(far.x - origin.x)),
            Double(abs(far.y - origin.y)),
        ]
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
            table.reprint(moved)
            setDrawing(moved)
            objectLayer.shift(origin: contentOrigin)
            effects.shift(dx: g.left, dy: g.top)
            live = live.map {
                var s = $0
                s.overlay = s.overlay.applying(shift)
                s.content = s.content.applying(shift)
                return s
            }
            rebuildLivePath()
            let offset = canvas.contentOffset
            applyExtent()
            canvas.contentOffset = CGPoint(x: offset.x + g.left * zoom, y: offset.y + g.top * zoom)
        } else {
            applyExtent()
        }
    }

    // MARK: Tools

    private func applyTool() {
        if let ink = tools.inkTool { canvas.tool = ink }
        canvas.drawingGestureRecognizer.isEnabled = true
        let agent = controller?.agentUIColor ?? UIColor(YLTheme.chatOrange)
        inkTrail.strokeColor = agent.cgColor
        glowTrail.strokeColor = agent.withAlphaComponent(0.35).cgColor
        controller?.toolChanged(tools.tool)
    }

    // MARK: Drawing changes

    func canvasViewDidBeginUsingTool(_ canvasView: PKCanvasView) {
        toolInUse = true
        // The sampler may already be recording this stroke. Clearing here
        // would drop the start, and on a fast stroke that start is already
        // far from the first point PencilKit kept.
        if !samplerSawStroke {
            live.removeAll()
            strokeT0 = nil
            glowPath.removeAllPoints()
            inkTrail.path = nil
            glowTrail.path = nil
        }
        gestureCall = WriteCallID.newGesture()
        gestureTool = tools.tool
    }

    func canvasViewDidEndUsingTool(_ canvasView: PKCanvasView) {
        toolInUse = false
        finishLiveStroke()
        diffAndCommit()
        clearLiveLayers()
        samplerSawStroke = false
    }

    func canvasViewDrawingDidChange(_ canvasView: PKCanvasView) {
        guard suppress == 0 else { return }
        // Diffing and replacing the drawing mid-stroke drops the tail of a fast pen.
        if toolInUse { return }
        finishLiveStroke()
        diffAndCommit()
    }

    private func diffAndCommit() {
        guard let session = controller?.session else { return }
        let (drawing, rewrite) = normalized(canvas.drawing)
        if rewrite { setDrawing(drawing) }
        let isAgentic = gestureTool == .agentic
        let diff = WriteDrawingConverter.diff(drawing, table: &table, contentOrigin: contentOrigin, topZ: topZ) { [weak controller] _ in
            guard isAgentic, let controller else { return nil }
            return controller.agentic.batchForNewStroke { WriteULID.make() }
        }
        canvas.routedUndo.removeAllActions()
        guard !diff.isEmpty else { return }
        if let z = diff.added.compactMap(\.z).max(), z > (topZ ?? "") { topZ = z }
        for o in diff.added where o.agentic != nil {
            if let r = WriteCanvasGeometry.rect(o.bbox) { controller?.agentic.add(strokeId: o.id, bbox: r) }
        }
        for id in diff.removed { controller?.agentic.remove(strokeId: id) }
        session.commit(diff.ops, call: gestureCall)
        controller?.didCommitLocal()
        if isAgentic { effects.setBatchGlow(ids: controller?.agentic.strokeIds ?? [], objects: table.objects, origin: contentOrigin, color: controller?.agentUIColor ?? .orange) }
    }

    /// Splits partly erased strokes into their visible runs and gives pasted
    /// copies (same seed and date as the original) a key of their own.
    private func normalized(_ drawing: PKDrawing) -> (PKDrawing, Bool) {
        var out: [PKStroke] = []
        out.reserveCapacity(drawing.strokes.count)
        var seen = Set<WriteStrokeKey>()
        var rewrite = false
        let now = Date()
        var bump = 0
        func fresh(_ s: PKStroke) -> PKStroke {
            bump += 1
            let path = PKStrokePath(controlPoints: Array(s.path), creationDate: now.addingTimeInterval(Double(bump) / 1000))
            return PKStroke(ink: s.ink, path: path, transform: s.transform, mask: nil, randomSeed: UInt32.random(in: 1...UInt32.max))
        }
        for original in drawing.strokes {
            var pieces = [original]
            if original.mask != nil {
                pieces = split(original).map(fresh)
                rewrite = true
            }
            for var piece in pieces {
                if seen.contains(WriteStrokeKey(piece)) {
                    piece = fresh(piece)
                    rewrite = true
                }
                seen.insert(WriteStrokeKey(piece))
                out.append(piece)
            }
        }
        return rewrite ? (PKDrawing(strokes: out), true) : (drawing, false)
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
            let origin = change.origins[o.id]
            let by = origin?.by ?? o.by ?? author
            let isAgent = WriteAgentEditCheck.isAgent(by)
            if o.type != .stroke {
                objectLayer.upsert(o, origin: contentOrigin, animated: isAgent, glow: isAgent ? controller?.agentUIColor : nil)
                if isAgent, let c = WriteCanvasGeometry.rect(o.bbox).map({ CGPoint(x: $0.midX, y: $0.midY) }) { lastAgentPoint = c }
                continue
            }
            let old = table.objects[o.id]
            if WriteAgentEditCheck.needsGhost(old: old, new: o, author: by), let old {
                showGhost(of: old, author: by, call: origin?.call)
            }
            if let key = table.key(for: o.id), let i = index[key] {
                guard let s = WriteDrawingConverter.stroke(from: o, contentOrigin: contentOrigin) else {
                    if o.faded == true {
                        drop.insert(i)
                        table.remove(key)
                    }
                    continue
                }
                strokes[i] = s
                table.remove(key)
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
            if let key = table.key(for: id) {
                let old = table.objects[id]
                let origin = change.origins[id]
                let by = origin?.by ?? author
                if WriteAgentEditCheck.needsGhost(old: old, new: nil, author: by), let old {
                    showGhost(of: old, author: by, call: origin?.call)
                    if let r = WriteCanvasGeometry.rect(old.bbox) { lastAgentPoint = CGPoint(x: r.midX, y: r.midY) }
                }
                if let i = index[key] { drop.insert(i) }
                table.remove(key)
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
        table.set(key, o, stroke: s)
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
            guard let live = session.cache.object(o.id), !live.isDeleted, table.key(for: live.id) == nil,
                  let s = WriteDrawingConverter.stroke(from: live, contentOrigin: contentOrigin) else { continue }
            strokes.append(s)
            track(live, stroke: s)
        }
        setDrawing(PKDrawing(strokes: strokes))
    }

    private func showGhost(of old: WriteObject, author: String?, call: String?) {
        effects.ghost(old, origin: contentOrigin, seconds: 3)
        guard let r = WriteCanvasGeometry.rect(old.bbox) else { return }
        controller?.showUndoChip(at: CGPoint(x: r.midX, y: r.minY), author: author, call: call)
    }

    // MARK: Text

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

    // MARK: Object edit menu

    @objc private func handleObjectPress(_ g: UILongPressGestureRecognizer) {
        guard g.state == .began else { return }
        let point = g.location(in: self)
        guard let hit = objectLayer.object(atPage: pagePoint(view: point)) else { return }
        menuObject = (hit.object, objectLayer.convert(hit.frame, to: self))
        objectMenu.presentEditMenu(with: UIEditMenuConfiguration(identifier: nil, sourcePoint: point))
    }

    func editMenuInteraction(
        _ interaction: UIEditMenuInteraction,
        menuFor configuration: UIEditMenuConfiguration,
        suggestedActions: [UIMenuElement]
    ) -> UIMenu? {
        guard let object = menuObject?.object else { return nil }
        return UIMenu(children: [
            UIAction(title: "Copy", image: UIImage(systemName: "doc.on.doc")) { [weak self] _ in
                self?.copyObject(object)
            },
            UIAction(title: "Duplicate", image: UIImage(systemName: "plus.square.on.square")) { [weak self] _ in
                self?.duplicateObject(object)
            },
            UIAction(title: "Delete", image: UIImage(systemName: "trash"), attributes: .destructive) { [weak self] _ in
                self?.deleteObject(object)
            },
        ])
    }

    func editMenuInteraction(_ interaction: UIEditMenuInteraction, targetRectFor configuration: UIEditMenuConfiguration) -> CGRect {
        menuObject?.frame ?? .null
    }

    func editMenuInteraction(
        _ interaction: UIEditMenuInteraction,
        willDismissMenuFor configuration: UIEditMenuConfiguration,
        animator: any UIEditMenuInteractionAnimating
    ) {
        animator.addCompletion { [weak self] in self?.menuObject = nil }
    }

    static let objectPasteboardType = "com.yanylevin.write.object"

    private func copyObject(_ object: WriteObject) {
        var item: [String: Any] = [:]
        if let json = try? JSONEncoder().encode(object) { item[Self.objectPasteboardType] = json }
        if let text = object.text, !text.isEmpty { item[UTType.utf8PlainText.identifier] = text }
        UIPasteboard.general.items = [item]
        guard object.type == .image || object.type == .pdf,
              let asset = object.asset, let pageId = objectLayer.pageId, let source = objectLayer.assets
        else { return }
        Task { @MainActor in
            guard let data = await source.assetData(pageId: pageId, assetId: asset) else { return }
            let type = object.type == .pdf ? UTType.pdf : (UIImage(data: data) != nil ? UTType.image : UTType.data)
            UIPasteboard.general.addItems([[type.identifier: data]])
        }
    }

    private func duplicateObject(_ object: WriteObject) {
        guard let session = controller?.session else { return }
        let step = 24.0
        var o = object
        o.id = WriteULID.make()
        o.rev = nil
        o.by = WriteAuthor.iPad
        o.updated = WriteDrawingConverter.isoString(Date())
        o.locked = nil
        if let x = o.x, let y = o.y { o.x = x + step; o.y = y + step }
        o.points = o.points?.map { p in p.enumerated().map { $0.offset < 2 ? $0.element + step : $0.element } }
        o.bbox = o.bbox.map { b in b.map { $0 + step } }
        topZ = WriteZIndex.after(topZ)
        o.z = topZ
        session.commit([.put(o)])
        objectLayer.upsert(o, origin: contentOrigin, animated: true, glow: nil)
        controller?.didCommitLocal()
    }

    private func deleteObject(_ object: WriteObject) {
        guard let session = controller?.session else { return }
        session.commit([.del(object.id)])
        objectLayer.remove(object.id)
        controller?.didCommitLocal()
    }

    // MARK: Agentic glow

    /// PencilKit's pen-up stroke on a fast move stops short of the finger. The
    /// old graft bailed when that end was more than 48pt from the nearest
    /// sample, so the tail never landed in the ink. The solid stroke is every
    /// coalesced sample, with PencilKit's own points kept where they still sit
    /// on that path. A stroke PencilKit already covered is left alone.
    private func finishLiveStroke() {
        guard gestureTool == .agentic, live.count >= 2 else { return }
        var strokes = Array(canvas.drawing.strokes)
        guard let index = strokes.indices.last else { return }
        let stroke = strokes[index]
        let existing = Array(stroke.path)
        guard let pkStart = existing.first?.location else { return }
        let overlayD = hypot(pkStart.x - live[0].overlay.x, pkStart.y - live[0].overlay.y)
        let contentD = hypot(pkStart.x - live[0].content.x, pkStart.y - live[0].content.y)
        guard min(overlayD, contentD) < 80 else { return }
        let useContent = contentD < overlayD
        let samples = live.map { WriteInkPoint(point: useContent ? $0.content : $0.overlay, time: $0.time) }
        let pathPoints = existing.map(\.location)
        if samples.allSatisfy({ covered($0.point, by: pathPoints) }) { return }
        let pencil = existing.map { WriteInkPoint(point: $0.location, time: $0.timeOffset) }
        let solid = WriteLiveStroke.solidInk(pencil: pencil, samples: samples)
        guard solid.count >= 2 else { return }
        let width = max(tools.agenticWidth, 1)
        var built: [PKStrokePoint] = []
        built.reserveCapacity(solid.count)
        for p in solid {
            let kept = nearest(existing, to: p.point, within: 0.75)
            let src = kept ?? existing[existing.count - 1]
            let size = kept == nil
                ? CGSize(width: width, height: width)
                : src.size
            built.append(PKStrokePoint(
                location: p.point,
                timeOffset: p.time,
                size: size,
                opacity: kept == nil ? 1 : src.opacity,
                force: kept == nil ? max(src.force, 0.5) : src.force,
                azimuth: src.azimuth,
                altitude: src.altitude,
                secondaryScale: src.secondaryScale
            ))
        }
        let path = PKStrokePath(controlPoints: built, creationDate: stroke.path.creationDate)
        strokes[index] = PKStroke(ink: stroke.ink, path: path, transform: stroke.transform, mask: stroke.mask, randomSeed: stroke.randomSeed)
        setDrawing(PKDrawing(strokes: strokes))
    }

    private func covered(_ point: CGPoint, by path: [CGPoint], slack: CGFloat = 8) -> Bool {
        guard let first = path.first else { return false }
        if hypot(point.x - first.x, point.y - first.y) <= slack { return true }
        for i in 1..<path.count where distanceToSegment(point, path[i - 1], path[i]) <= slack { return true }
        return false
    }

    private func distanceToSegment(_ p: CGPoint, _ a: CGPoint, _ b: CGPoint) -> CGFloat {
        let abx = b.x - a.x, aby = b.y - a.y
        let ab2 = abx * abx + aby * aby
        if ab2 < 0.01 { return hypot(p.x - a.x, p.y - a.y) }
        let t = min(1, max(0, ((p.x - a.x) * abx + (p.y - a.y) * aby) / ab2))
        return hypot(p.x - (a.x + abx * t), p.y - (a.y + aby * t))
    }

    private func nearest(_ points: [PKStrokePoint], to p: CGPoint, within: CGFloat) -> PKStrokePoint? {
        var best: PKStrokePoint?
        var bestD = within
        for q in points {
            let d = hypot(q.location.x - p.x, q.location.y - p.y)
            if d <= bestD {
                bestD = d
                best = q
            }
        }
        return best
    }

    private func clearLiveLayers() {
        inkTrail.path = nil
        glowTrail.path = nil
    }

    /// The strokes stay on the page. A snapshot of the ink fades out, then the
    /// drawing drops it and the object is saved with `faded`.
    func fadeAgenticInk(pageId: String, strokeIds: [String]) {
        guard let session = controller?.session, session.pageId == pageId else { return }
        let wanted = Set(strokeIds)
        var strokes = Array(canvas.drawing.strokes)
        var drop = Set<Int>()
        var ghosts: [UIImageView] = []
        var puts: [WriteObject] = []
        for (i, stroke) in strokes.enumerated() {
            guard let id = table.id(for: stroke), wanted.contains(id), var object = table.objects[id] else { continue }
            let bounds = stroke.renderBounds.insetBy(dx: -1, dy: -1)
            if bounds.width > 0.5, bounds.height > 0.5 {
                let image = PKDrawing(strokes: [stroke]).image(from: bounds, scale: max(zoom, 1) * traitCollection.displayScale)
                let view = UIImageView(image: image)
                view.frame = bounds
                view.isUserInteractionEnabled = false
                effects.addSubview(view)
                ghosts.append(view)
            }
            object.faded = true
            object.updated = WriteDrawingConverter.isoString(Date())
            puts.append(object)
            table.remove(id: id)
            drop.insert(i)
        }
        guard !puts.isEmpty else { return }
        strokes = strokes.enumerated().filter { !drop.contains($0.offset) }.map(\.element)
        setDrawing(PKDrawing(strokes: strokes))
        session.commit(puts.map { .put($0) })
        controller?.didCommitLocal()
        UIView.animate(withDuration: 0.48, delay: 0, options: .curveEaseOut) {
            ghosts.forEach { $0.alpha = 0 }
        } completion: { _ in
            ghosts.forEach { $0.removeFromSuperview() }
        }
    }

    private func absorb(_ touches: Set<UITouch>, event: UIEvent, phase: WriteStrokeSampler.Phase) {
        let drawing = touches.filter { touch in
            if touch.type == .pencil { return true }
            return WriteCanvasDemo.anyInput && (touch.type == .direct || touch.type == .indirectPointer)
        }
        guard !drawing.isEmpty else { return }
        guard gestureTool == .agentic || tools.tool == .agentic else { return }
        if tools.tool == .agentic { gestureTool = .agentic }
        var batch: [PenSample] = []
        for touch in drawing {
            for sample in event.coalescedTouches(for: touch) ?? [touch] {
                let view = sample.location(in: canvas)
                batch.append(PenSample(
                    overlay: sample.location(in: effects),
                    content: CGPoint(
                        x: (view.x + canvas.contentOffset.x) / max(zoom, 0.01),
                        y: (view.y + canvas.contentOffset.y) / max(zoom, 0.01)
                    ),
                    time: sample.timestamp
                ))
            }
        }
        if phase == .began { samplerSawStroke = true }
        take(batch, reset: phase == .began && !toolInUse)
        if phase == .ended, !toolInUse {
            finishLiveStroke()
            diffAndCommit()
        }
    }

    /// One gesture location, used only when the sampler got nothing. A fast
    /// stroke's coalesced points are the real list. This is the fallback.
    @objc private func trackDrawing(_ g: UIGestureRecognizer) {
        guard !samplerSawStroke else { return }
        guard gestureTool == .agentic || tools.tool == .agentic else { return }
        let view = g.location(in: canvas)
        let sample = PenSample(
            overlay: g.location(in: effects),
            content: CGPoint(
                x: (view.x + canvas.contentOffset.x) / max(zoom, 0.01),
                y: (view.y + canvas.contentOffset.y) / max(zoom, 0.01)
            ),
            time: CACurrentMediaTime()
        )
        switch g.state {
        case .began:
            take([sample], reset: true)
        case .changed:
            take([sample], reset: false)
        default:
            break
        }
    }

    private func take(_ batch: [PenSample], reset: Bool) {
        guard gestureTool == .agentic || tools.tool == .agentic else { return }
        if reset {
            live.removeAll()
            strokeT0 = nil
        }
        guard !batch.isEmpty else {
            rebuildLivePath()
            return
        }
        if strokeT0 == nil { strokeT0 = batch.map(\.time).min() }
        let t0 = strokeT0 ?? 0
        for var s in batch {
            s.time -= t0
            if s.time < 0 { s.time = 0 }
            if let last = live.last, hypot(last.overlay.x - s.overlay.x, last.overlay.y - s.overlay.y) < 0.3 { continue }
            live.append(s)
        }
        rebuildLivePath()
    }

    private func rebuildLivePath() {
        glowPath.removeAllPoints()
        guard let first = live.first else {
            inkTrail.path = nil
            glowTrail.path = nil
            return
        }
        glowPath.move(to: first.overlay)
        for s in live.dropFirst() { glowPath.addLine(to: s.overlay) }
        let width = tools.agenticWidth
        inkTrail.lineWidth = width
        glowTrail.lineWidth = width + 6
        inkTrail.path = glowPath.cgPath
        glowTrail.path = glowPath.cgPath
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
        tools.select(WriteSystemToolPicker.agenticID)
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

#if DEBUG
/// `-YLWriteProbe YES`: the canvas zoom, scroll offset, and stroke count as an
/// accessibility value, so UI tests can tell a pinch, a scroll, and ink apart.
private final class WriteCanvasProbe: UIView {
    private weak var canvas: PKCanvasView?

    init(canvas: PKCanvasView) {
        self.canvas = canvas
        super.init(frame: CGRect(x: 0, y: 0, width: 1, height: 1))
        isUserInteractionEnabled = false
        isAccessibilityElement = true
        accessibilityIdentifier = "write-canvas-probe"
    }

    required init?(coder: NSCoder) { nil }

    override var accessibilityValue: String? {
        get {
            guard let canvas else { return nil }
            return String(
                format: "zoom=%.3f x=%.0f y=%.0f strokes=%d",
                canvas.zoomScale, canvas.contentOffset.x, canvas.contentOffset.y, canvas.drawing.strokes.count
            )
        }
        set {}
    }
}
#endif
