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

/// A quick, still touch on a link. It fails as soon as the touch moves, rests,
/// or gains a second finger, so writing, scrolling, and pinching that start on
/// a link go on as usual.
final class WriteLinkTap: UIGestureRecognizer {
    static let fingerTravel: CGFloat = 10
    /// A Pencil that moves farther than this is writing.
    static let pencilTravel: CGFloat = 3
    static let maxDuration: TimeInterval = 0.35

    /// Set by the delegate when it accepts the touch.
    var url: URL?
    private var start: CGPoint = .zero
    private var travel: CGFloat = 0
    private var timeout: DispatchWorkItem?

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesBegan(touches, with: event)
        guard timeout == nil, touches.count == 1, let touch = touches.first else {
            state = .failed
            return
        }
        start = touch.location(in: nil)
        travel = touch.type == .pencil ? Self.pencilTravel : Self.fingerTravel
        let expire = DispatchWorkItem { [weak self] in
            guard let self, self.state == .possible else { return }
            self.state = .failed
        }
        timeout = expire
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.maxDuration, execute: expire)
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesMoved(touches, with: event)
        guard let p = touches.first?.location(in: nil) else { return }
        if hypot(p.x - start.x, p.y - start.y) > travel { state = .failed }
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesEnded(touches, with: event)
        if state == .possible { state = .recognized }
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesCancelled(touches, with: event)
        state = .cancelled
    }

    override func reset() {
        super.reset()
        timeout?.cancel()
        timeout = nil
    }
}

/// Records every coalesced point of a stroke. It does not cancel PencilKit's
/// drawing gesture, so the pen still receives the same touches.
final class WriteStrokeSampler: UIGestureRecognizer {
    enum Phase { case began, moved, ended, cancelled }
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
        finish(event, as: .ended)
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesCancelled(touches, with: event)
        onEvent?(touches, event, .cancelled)
        finish(event, as: .cancelled)
    }

    /// A finger that lifts leaves the Pencil's stroke still going, and a finished
    /// recognizer would not hear the rest of it.
    private func finish(_ event: UIEvent, as end: UIGestureRecognizer.State) {
        let down = event.touches(for: self)?.contains { $0.phase != .ended && $0.phase != .cancelled } ?? false
        if !down { state = end }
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
    /// Page the glass is showing. A reload of this page may keep a stroke the
    /// cache has not caught up with. A different page must not inherit it.
    private var inkPageId: String?
    private var topZ: String?
    private var suppress = 0
    private var gestureCall = WriteCallID.newGesture()
    private var gestureTool: WriteTool = .pen
    private var pendingAgentStrokes: [WriteObject] = []
    private var toolInUse = false

    /// Replacing the drawing while the pen is down, or before PencilKit has added
    /// every lifted stroke to it, throws those strokes away. Fast writing has the
    /// next stroke down before the last one is added, so pens in flight are
    /// counted. Everything that replaces the drawing waits for `isSettled`.
    private struct Gesture {
        var call: String
        var tool: WriteTool
        var began: Date
    }
    /// Ink gestures whose stroke is not in the drawing yet, oldest first.
    private var unlanded: [Gesture] = []
    private var penTouches: [UITouch] = []
    private var lastInk: CFTimeInterval = -.infinity
    /// The pause after the last pen-up or landing before the drawing may be replaced.
    static let settleDelay: CFTimeInterval = 0.25
    /// A touch that never inked, such as a tap, stops holding things up after this.
    static let landingLimit: CFTimeInterval = 1.5

    /// Session changes, page growth, and cleanup of erased strokes that wait for the pen.
    private var waitingChanges: [(WriteChange, String?)] = []
    private var waitingWork: [() -> Void] = []
    private var growthWaits = false
    /// The call of the erase that left masked strokes to split.
    private var splitCall: String?
    private var settleCheck: DispatchWorkItem?
    /// The agentic stroke under the pen, for its glow only. PencilKit draws and
    /// keeps the ink itself.
    private var trail = WriteLiveTrail()
    /// Bumped on every pen-down, so a stale hand-off timer leaves the next glow alone.
    private var trailGeneration = 0
    /// Start points of agentic strokes PencilKit saved while the trail was down,
    /// so pen-up can tell whether this trail's own stroke already landed.
    private var landedStarts: [CGPoint] = []
    private let sampler = WriteStrokeSampler()
    private lazy var objectPress = UILongPressGestureRecognizer(target: self, action: #selector(handleObjectPress(_:)))
    private lazy var linkTap = WriteLinkTap(target: self, action: #selector(handleLinkTap(_:)))
    /// PencilKit's drawing and tap gestures that already wait for `linkTap`.
    private let waitingForLink = NSHashTable<UIGestureRecognizer>.weakObjects()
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
        if WriteShellDebug.probe {
            addSubview(WriteCanvasProbe(canvas: canvas))
            addSubview(WriteViewportProbe(host: self))
        }
        #endif

        for v in [objectLayer, effects] as [UIView] {
            v.layer.anchorPoint = .zero
            v.isUserInteractionEnabled = false
        }
        objectLayer.isUserInteractionEnabled = true
        canvas.insertSubview(objectLayer, at: 0)
        canvas.addSubview(effects)

        hideScrollEdgeEffects()

        sampler.allowedTouchTypes = [UITouch.TouchType.pencil, .direct, .indirectPointer].map { NSNumber(value: $0.rawValue) }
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

        linkTap.delegate = self
        addGestureRecognizer(linkTap)

        tools.onChange = { [weak self] in self?.applyTool() }
        tools.onRulerChange = { [weak self] on in self?.canvas.isRulerActive = on }
        tools.onFrameChange = { [weak self] in self?.controller?.viewportChanged() }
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

    /// Ink still on the canvas, first stroke first. A partly erased stroke's visible run stays where that stroke was.
    func strokeDrawOrder() -> [String] {
        canvas.drawing.strokes.compactMap { table.id(for: $0) }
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
        guard animated else { return canvas.setContentOffset(offset, animated: false) }
        // UIKit's own scroll animation swallows a pen-down.
        glide(to: (zoom, p), at: CGPoint(x: bounds.width / 2, y: bounds.height / 2))
    }

    // MARK: Recenter

    private var contentRectCache: (page: String, version: Int, rects: [CGRect])?
    private var recenterLink: CADisplayLink?
    private var recenterMove: (start: CFTimeInterval, at: CGPoint, from: (zoom: CGFloat, center: CGPoint), to: (zoom: CGFloat, center: CGPoint))?
    private static let recenterDuration: CFTimeInterval = 0.5

    /// Page rects of everything on the page, rebuilt only when the cache changes.
    private var contentRects: [CGRect] {
        guard let session = controller?.session else { return [] }
        let version = session.cache.version
        if let c = contentRectCache, c.page == session.pageId, c.version == version { return c.rects }
        let rects = session.cache.tiles.values.flatMap(\.objects).compactMap(WriteViewportContent.rect(of:))
        contentRectCache = (session.pageId, version, rects)
        return rects
    }

    var visiblePageRect: CGRect {
        let a = pagePoint(view: .zero)
        let b = pagePoint(view: CGPoint(x: bounds.width, y: bounds.height))
        return CGRect(x: min(a.x, b.x), y: min(a.y, b.y), width: abs(b.x - a.x), height: abs(b.y - a.y))
    }

    /// The page has content and none of it is on screen.
    var isLostInBlank: Bool {
        guard laidOut, zoom > 0.01, bounds.width > 1, bounds.height > 1 else { return false }
        let rects = contentRects
        return !rects.isEmpty && WriteViewportContent.isEmpty(visible: visiblePageRect, content: rects)
    }

    private var pickerFrame: CGRect? {
        guard tools.picker.isVisible else { return nil }
        let f = tools.picker.frameObscured(in: self)
        return f.isNull || f.isEmpty ? nil : f
    }

    var recenterButtonCenter: CGPoint {
        // The top safe area includes the tab pill, so it sits too low to use.
        // The pill row starts at the bottom of the status bar frame.
        let status = window?.windowScene?.statusBarManager?.statusBarFrame.height ?? 0
        let top = status > 1 ? status : safeAreaInsets.top
        return WriteViewportContent.buttonCenter(bounds: bounds, topInset: top, trailingInset: safeAreaInsets.right, picker: pickerFrame)
    }

    /// A floating tool picker reports no obscured frame. It floats at the bottom unless moved.
    private static let floatingPickerHeight: CGFloat = 140

    /// The view minus the status bar, the tab pill row, and a bottom tool picker.
    private var usableRect: CGRect {
        var r = bounds.inset(by: UIEdgeInsets(top: safeAreaInsets.top + 56, left: safeAreaInsets.left, bottom: safeAreaInsets.bottom, right: safeAreaInsets.right))
        let pickerTop = pickerFrame.map(\.minY) ?? (tools.picker.isVisible ? bounds.maxY - Self.floatingPickerHeight : r.maxY)
        if pickerTop > r.midY { r.size.height = min(r.height, pickerTop - r.minY) }
        return r
    }

    /// Eases back to the page's content: all of it in view, centered in the free area.
    func recenterOnContent() {
        guard let content = WriteViewportContent.bounds(contentRects), zoom > 0.01 else { return }
        let usable = usableRect
        let at = CGPoint(x: usable.midX, y: usable.midY)
        let to = WriteViewportContent.recenter(
            content: content, usable: usable, zoom: zoom, minZoom: canvas.minimumZoomScale, maxZoom: canvas.maximumZoomScale
        )
        glide(to: to, at: at)
    }

    private func glide(to: (zoom: CGFloat, center: CGPoint), at: CGPoint) {
        canvas.setContentOffset(canvas.contentOffset, animated: false)
        recenterMove = (CACurrentMediaTime(), at, (zoom, pagePoint(view: at)), to)
        recenterLink?.invalidate()
        let link = CADisplayLink(target: self, selector: #selector(stepRecenter(_:)))
        link.add(to: .main, forMode: .common)
        recenterLink = link
    }

    @objc private func stepRecenter(_ link: CADisplayLink) {
        guard let move = recenterMove else { return endRecenter() }
        let t = CGFloat((CACurrentMediaTime() - move.start) / Self.recenterDuration)
        let s = WriteViewportContent.step(from: move.from, to: move.to, t: t)
        canvas.zoomScale = s.zoom
        canvas.contentOffset = WriteViewportContent.offset(showing: s.center, at: move.at, origin: contentOrigin, zoom: zoom)
        if t >= 1 { endRecenter() }
    }

    private func endRecenter() {
        guard recenterLink != nil else { return }
        recenterLink?.invalidate()
        recenterLink = nil
        recenterMove = nil
        growIfNeeded()
        controller?.viewportChanged()
    }

    func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
        endRecenter()
    }

    func scrollViewWillBeginZooming(_ scrollView: UIScrollView, with view: UIView?) {
        endRecenter()
    }

    // MARK: Loading

    /// Rebuilds the drawing and object layer from the session's cache.
    /// Strokes already on the glass stay when this is the same page and the
    /// cache has an older tile. A different page starts from its own ink.
    /// Assigning the drawing is what flickers a stroke out and back, so a
    /// reload that does not change the ink leaves the drawing alone.
    func reloadAll(scrollHome: Bool = false, keepCanvasStrokes: Bool = true) {
        guard let session = controller?.session, bounds.width > 0 else { return }
        laidOut = true
        let started = CACurrentMediaTime()
        objectLayer.pageId = session.pageId
        let samePage = inkPageId == session.pageId
        if !samePage { forgetInkInFlight() }
        if keepCanvasStrokes && samePage {
            session.retainLocalStrokes(strokesOnCanvas(missingFrom: session))
        }
        let objects = session.cache.objects
        defer {
            if WriteCanvasDemo.spikeStrokes > 0 {
                let ms = Int((CACurrentMediaTime() - started) * 1000)
                NSLog("%@", "[write-spike] strokes=\(canvas.drawing.strokes.count) load_ms=\(ms) resident_mb=\(Self.residentMB())")
            }
        }
        let relayout = scrollHome || extent == .zero
        if relayout {
            let union = objects.compactMap { WriteCanvasGeometry.rect($0.bbox) }.reduce(CGRect.null) { $0.union($1) }
            let bounds = WriteCanvasGeometry.rect(session.cache.page.bounds).map { $0.union(union) } ?? union
            let layout = WriteCanvasGeometry.initialLayout(pageBounds: bounds.isNull ? nil : bounds, viewport: self.bounds.size, fixed: fixedExtent)
            contentOrigin = layout.origin
            extent = layout.extent
        }
        let inkChanged = !samePage || relayout || !sameInk(objects)
        if inkChanged {
            let (drawing, newTable) = WriteDrawingConverter.drawing(from: objects, contentOrigin: contentOrigin)
            table = newTable
            topZ = objects.compactMap(\.z).max()
            pendingAgentStrokes = []
            setDrawing(drawing)
            refreshAgenticGlow()
        }
        inkPageId = session.pageId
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

    /// Takes the closed page off the glass when no page follows it.
    func clearPage() {
        forgetInkInFlight()
        table = WriteStrokeTable()
        pendingAgentStrokes = []
        setDrawing(PKDrawing())
        refreshAgenticGlow()
        inkPageId = nil
        objectLayer.reload([], origin: contentOrigin)
    }

    /// Canvas strokes the cache is missing, or whose cached copy is older.
    private func strokesOnCanvas(missingFrom session: WritePageSession) -> [WriteObject] {
        var kept: [WriteObject] = []
        for stroke in canvas.drawing.strokes {
            guard let id = table.id(for: stroke), let local = table.objects[id],
                  local.type == .stroke, local.faded != true else { continue }
            if let cached = session.cache.object(id) {
                if cached.isDeleted || cached.faded == true { continue }
                if !WritePageSession.strokeIsNewer(local, than: cached) { continue }
            }
            kept.append(local)
        }
        return kept
    }

    /// The ink in `objects` is what the glass is already showing.
    private func sameInk(_ objects: [WriteObject]) -> Bool {
        func live(_ list: [WriteObject]) -> [String: WriteObject] {
            var map: [String: WriteObject] = [:]
            for o in list where o.type == .stroke && o.faded != true && !o.isDeleted {
                map[o.id] = o
            }
            return map
        }
        let have = live(Array(table.objects.values))
        let next = live(objects)
        guard have.count == next.count else { return false }
        for (id, o) in have {
            guard let n = next[id], n.pts == o.pts, n.color == o.color, n.seed == o.seed, n.t0 == o.t0 else { return false }
        }
        return true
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

    func scrollViewDidEndZooming(_ scrollView: UIScrollView, with view: UIView?, atScale scale: CGFloat) {
        growIfNeeded()
        controller?.viewportChanged()
    }

    private var isZooming: Bool {
        if recenterLink != nil || canvas.isZooming || canvas.isZoomBouncing { return true }
        let pinch = canvas.pinchGestureRecognizer?.state
        return pinch == .began || pinch == .changed
    }

    /// Setting the content size can clamp the offset, and UIKit then calls
    /// `scrollViewDidScroll` while the content is shifted but the offset is
    /// not yet fixed. Growing again there shifts the page twice and fixes it once.
    private var growing = false

    private func growIfNeeded() {
        guard !growing, !fixedExtent, extent != .zero, bounds.width > 0 else { return }
        growing = true
        defer { growing = false }
        let margin = WriteCanvasGeometry.margin(viewport: bounds.size, zoom: zoom)
        let g = WriteCanvasGeometry.growth(visible: visibleCanvasRect, extent: extent, margin: margin, zooming: isZooming)
        guard !g.isEmpty else { return }
        // Growing left or top shifts the drawing, so it waits for the pen.
        if g.left > 0 || g.top > 0, !isSettled {
            growthWaits = true
            waitToSettle()
            return
        }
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
            trail.shift(dx: g.left, dy: g.top)
            let offset = canvas.contentOffset
            applyExtent()
            canvas.contentOffset = WriteCanvasGeometry.offset(offset, after: g, zoom: zoom)
        } else {
            applyExtent()
        }
    }

    // MARK: Tools

    private func applyTool() {
        if let ink = tools.inkTool { canvas.tool = ink }
        refreshPen()
        controller?.toolChanged(tools.tool)
    }

    /// With no page open there is nowhere to keep a stroke, so the pen does not ink.
    func refreshPen() {
        canvas.drawingGestureRecognizer.isEnabled = controller?.session != nil
    }

    // MARK: Settling

    private var penIsDown: Bool {
        toolInUse || penTouches.contains { $0.phase != .ended && $0.phase != .cancelled }
    }

    /// True when replacing the drawing cannot cost a stroke.
    private var isSettled: Bool { settleTime <= 0 }

    /// Seconds until the drawing may be replaced, if the pen stays up.
    private var settleTime: CFTimeInterval {
        if penIsDown { return Self.settleDelay }
        return lastInk + (unlanded.isEmpty ? Self.settleDelay : Self.landingLimit) - CACurrentMediaTime()
    }

    private var hasWaitingWork: Bool {
        !waitingChanges.isEmpty || !waitingWork.isEmpty || growthWaits || splitCall != nil
    }

    /// Runs what waits for the pen now, or checks again once it can.
    private func waitToSettle() {
        settleCheck?.cancel()
        settleCheck = nil
        guard hasWaitingWork else { return }
        let check = DispatchWorkItem { [weak self] in self?.settle() }
        settleCheck = check
        DispatchQueue.main.asyncAfter(deadline: .now() + max(settleTime, 0), execute: check)
    }

    private func settle() {
        guard isSettled else { return waitToSettle() }
        unlanded = []
        diffAndCommit()
        let changes = waitingChanges
        waitingChanges = []
        for (change, author) in changes { apply(upToDate(change), author: author) }
        let work = waitingWork
        waitingWork = []
        work.forEach { $0() }
        if growthWaits {
            growthWaits = false
            growIfNeeded()
        }
        waitToSettle()
    }

    /// Another page's ink, changes, and erases do not belong to this one.
    private func forgetInkInFlight() {
        unlanded = []
        waitingChanges = []
        waitingWork = []
        growthWaits = false
        splitCall = nil
    }

    // MARK: Drawing changes

    func canvasViewDidBeginUsingTool(_ canvasView: PKCanvasView) {
        toolInUse = true
        lastInk = CACurrentMediaTime()
        gestureCall = WriteCallID.newGesture()
        gestureTool = tools.tool
        if tools.inkTool is PKInkingTool {
            unlanded.append(Gesture(call: gestureCall, tool: gestureTool, began: Date()))
        }
    }

    /// PencilKit adds the finished stroke a few ms after this returns, and in fast
    /// writing after the next pen-down. `canvasViewDrawingDidChange` saves it then.
    func canvasViewDidEndUsingTool(_ canvasView: PKCanvasView) {
        toolInUse = false
        lastInk = CACurrentMediaTime()
        diffAndCommit()
        waitToSettle()
    }

    func canvasViewDrawingDidChange(_ canvasView: PKCanvasView) {
        guard suppress == 0 else { return }
        lastInk = CACurrentMediaTime()
        diffAndCommit()
        waitToSettle()
    }

    /// Saves ink that is on the glass but not yet in the open page. Page
    /// changes call this before the session closes, so the stroke stays on
    /// the page that was showing and is not copied onto the next one. Undo
    /// calls it so that an erase still being split is the thing it undoes.
    func commitOpenInk(closing: Bool = false) {
        diffAndCommit(split: closing || (!penIsDown && unlanded.isEmpty))
    }

    /// The gesture that drew a stroke PencilKit just added. The stroke's date is its pen-down.
    private func takeGesture(for stroke: PKStroke) -> Gesture? {
        guard !unlanded.isEmpty else { return nil }
        let date = stroke.path.creationDate
        return unlanded.remove(at: unlanded.firstIndex { abs($0.began.timeIntervalSince(date)) < 0.05 } ?? 0)
    }

    /// Saves what changed on the glass. It only reads the drawing, so it is safe
    /// under a moving pen. Splitting erased strokes replaces the drawing, so that
    /// part waits until the canvas is settled, or for `split`.
    private func diffAndCommit(split: Bool = false) {
        guard let session = controller?.session else { return }
        var (drawing, rewrite, parents) = normalized(canvas.drawing)
        var held = Set<WriteStrokeKey>()
        var editCall = splitCall ?? gestureCall
        if rewrite {
            if split || isSettled {
                setDrawing(drawing)
                splitCall = nil
            } else {
                splitCall = editCall
                editCall = gestureCall
                (drawing, held) = withoutUnsplit(canvas.drawing)
                parents = [:]
            }
        } else {
            splitCall = nil
            editCall = gestureCall
        }
        // What is left of a partly erased agentic stroke stays in its batch.
        let inherited = parents.compactMapValues { table.ids[$0].flatMap { table.objects[$0]?.agentic } }
        var drawnBy: [WriteStrokeKey: String] = [:]
        let diff = WriteDrawingConverter.diff(drawing, table: &table, contentOrigin: contentOrigin, topZ: topZ, keeping: held) { [weak self] s in
            let key = WriteStrokeKey(s)
            if parents[key] != nil { return inherited[key] }
            guard let self else { return nil }
            let gesture = self.takeGesture(for: s)
            drawnBy[key] = gesture?.call
            guard (gesture?.tool ?? self.gestureTool) == .agentic, let controller = self.controller else { return nil }
            return controller.agentic.batchForNewStroke { WriteULID.make() }
        }
        if !toolInUse { canvas.routedUndo.removeAllActions() }
        guard !diff.isEmpty else { return }
        if let z = diff.added.compactMap(\.z).max(), z > (topZ ?? "") { topZ = z }
        for id in diff.removed { controller?.agentic.remove(strokeId: id) }
        if trail.isActive {
            for o in diff.added where o.agentic != nil {
                guard let p = o.pts?.first, p.count >= 2 else { continue }
                landedStarts.append(WriteCanvasGeometry.canvasPoint(page: CGPoint(x: p[0], y: p[1]), origin: contentOrigin))
            }
        }
        for o in diff.added + diff.changed {
            guard let r = WriteCanvasGeometry.rect(o.bbox) else { continue }
            controller?.agentic.update(strokeId: o.id, bbox: r)
            controller?.agentic.add(strokeId: o.id, batch: o.agentic, bbox: r)
        }
        // One gesture is one call, also when two strokes land together.
        var edits: [WriteOp] = []
        for o in diff.added {
            if let call = table.key(for: o.id).flatMap({ drawnBy[$0] }) {
                session.commit([.put(o)], call: call)
            } else {
                edits.append(.put(o))
            }
        }
        edits += diff.changed.map { .put($0) } + diff.removed.map { .del($0) }
        session.commit(edits, call: editCall)
        refreshAgenticGlow()
        controller?.didCommitLocal()
    }

    /// The strokes a diff can read as they are, and the keys of the partly erased
    /// or pasted ones that still have to be split.
    private func withoutUnsplit(_ drawing: PKDrawing) -> (PKDrawing, Set<WriteStrokeKey>) {
        var held = Set<WriteStrokeKey>()
        var seen = Set<WriteStrokeKey>()
        let whole = drawing.strokes.filter { s in
            let key = WriteStrokeKey(s)
            guard s.mask == nil else {
                held.insert(key)
                return false
            }
            return seen.insert(key).inserted
        }
        return (PKDrawing(strokes: whole), held)
    }

    /// Splits partly erased strokes into their visible runs and gives pasted
    /// copies (same seed and date as the original) a key of their own.
    /// `parents` maps each split run's key to the erased stroke's key.
    private func normalized(_ drawing: PKDrawing) -> (PKDrawing, Bool, [WriteStrokeKey: WriteStrokeKey]) {
        var out: [PKStroke] = []
        out.reserveCapacity(drawing.strokes.count)
        var seen = Set<WriteStrokeKey>()
        var rewrite = false
        let now = Date()
        var bump = 0
        var parents: [WriteStrokeKey: WriteStrokeKey] = [:]
        func fresh(_ s: PKStroke) -> PKStroke {
            bump += 1
            let path = PKStrokePath(controlPoints: Array(s.path), creationDate: now.addingTimeInterval(Double(bump) / 1000))
            return PKStroke(ink: s.ink, path: path, transform: s.transform, mask: nil, randomSeed: UInt32.random(in: 1...UInt32.max))
        }
        for original in drawing.strokes {
            var pieces = [original]
            if original.mask != nil {
                pieces = split(original).map(fresh)
                for piece in pieces { parents[WriteStrokeKey(piece)] = WriteStrokeKey(original) }
                rewrite = true
            }
            for var piece in pieces {
                if seen.contains(WriteStrokeKey(piece)) {
                    let parent = parents[WriteStrokeKey(piece)]
                    piece = fresh(piece)
                    parents[WriteStrokeKey(piece)] = parent
                    rewrite = true
                }
                seen.insert(WriteStrokeKey(piece))
                out.append(piece)
            }
        }
        return rewrite ? (PKDrawing(strokes: out), true, parents) : (drawing, false, parents)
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
        let change = withoutShownInk(change)
        guard change.reloaded || !change.upserted.isEmpty || !change.removed.isEmpty else { return }
        guard isSettled else {
            waitingChanges.append((change, author))
            waitToSettle()
            return
        }
        if change.reloaded {
            reloadAll(keepCanvasStrokes: !change.authoritative)
            return
        }
        var strokes = canvas.drawing.strokes
        var inkChanged = false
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
                guard let s = WriteDrawingConverter.stroke(from: o, contentOrigin: contentOrigin, apartFrom: table) else {
                    if o.faded == true {
                        drop.insert(i)
                        table.remove(key)
                    }
                    continue
                }
                inkChanged = true
                strokes[i] = s
                table.remove(key)
                let k = WriteStrokeKey(s)
                index[k] = i
                track(o, stroke: s)
            } else if isAgent {
                newAgent.append(o)
            } else if let s = WriteDrawingConverter.stroke(from: o, contentOrigin: contentOrigin, apartFrom: table) {
                inkChanged = true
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
        if inkChanged || !drop.isEmpty { setDrawing(PKDrawing(strokes: strokes)) }
        syncAgenticBatch(after: change)
        if !newAgent.isEmpty { drawOn(newAgent) }
        if let p = lastAgentPoint {
            // The off-screen arrow uses this point. A circle drawn here sat on the words and ignored taps.
            controller?.agentEdited(at: p)
        }
    }

    /// A change that waited for the pen, with its strokes as the page has them now.
    private func upToDate(_ change: WriteChange) -> WriteChange {
        guard !change.reloaded, let cache = controller?.session?.cache else { return change }
        var change = change
        func live(_ id: String) -> WriteObject? { cache.object(id).flatMap { $0.isDeleted ? nil : $0 } }
        change.upserted = change.upserted.compactMap { $0.type == .stroke ? live($0.id) : $0 }
        change.removed.removeAll { live($0) != nil }
        return change
    }

    /// Drops the strokes the glass already shows as they are, which is what every
    /// save of Yan's own ink sends back.
    private func withoutShownInk(_ change: WriteChange) -> WriteChange {
        guard !change.reloaded else { return change }
        var change = change
        change.upserted.removeAll { o in
            guard o.type == .stroke, let shown = table.objects[o.id], WriteUndoEntry.sameContent(shown, o) else { return false }
            table.refresh(o)
            return true
        }
        return change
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
        guard isSettled else {
            waitingWork.append { [weak self] in self?.landPendingAgentStrokes() }
            waitToSettle()
            return
        }
        let landing = pendingAgentStrokes
        pendingAgentStrokes = []
        var strokes = canvas.drawing.strokes
        for o in landing {
            guard let live = session.cache.object(o.id), !live.isDeleted, table.key(for: live.id) == nil,
                  let s = WriteDrawingConverter.stroke(from: live, contentOrigin: contentOrigin, apartFrom: table) else { continue }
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

    /// The batch glow is drawn from the saved strokes still in the batch, so
    /// ink and glow are one unit: whatever erases, undoes, or fades the ink
    /// takes the glow too. A finished stroke's live glow hands over here.
    private func refreshAgenticGlow() {
        guard let controller else { return }
        controller.agentic.keep(only: Set(table.objects.keys))
        let ids = Set(controller.agentic.strokeIds)
        if ids.isEmpty {
            effects.clearBatchGlow()
        } else {
            let strokes = canvas.drawing.strokes.filter { table.id(for: $0).map(ids.contains) ?? false }
            effects.setBatchGlow(strokes: strokes, color: controller.agentUIColor)
        }
        if !trail.isActive {
            trail.clear()
            effects.clearLiveGlow()
        }
    }

    /// Undo, redo, and other clients change batch strokes too. A stroke that
    /// comes back with the open batch's id rejoins it.
    private func syncAgenticBatch(after change: WriteChange) {
        guard let controller else { return }
        for id in change.removed { controller.agentic.remove(strokeId: id) }
        for o in change.upserted where o.type == .stroke && table.key(for: o.id) != nil {
            guard let r = WriteCanvasGeometry.rect(o.bbox) else { continue }
            controller.agentic.update(strokeId: o.id, bbox: r)
            controller.agentic.add(strokeId: o.id, batch: o.agentic, bbox: r)
        }
        refreshAgenticGlow()
        controller.viewportChanged()
    }

    /// The strokes stay on the page as objects. A snapshot of the sent ink and
    /// the glow that was held for it fade out together, then the drawing drops
    /// the ink and the object is saved with `faded`.
    func fadeAgenticInk(pageId: String, strokeIds: [String], glow: CAShapeLayer? = nil) {
        guard let session = controller?.session, session.pageId == pageId else {
            effects.dropHeldGlow(glow)
            return
        }
        guard isSettled else {
            waitingWork.append { [weak self] in self?.fadeAgenticInk(pageId: pageId, strokeIds: strokeIds, glow: glow) }
            waitToSettle()
            return
        }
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
        let duration = 0.48
        guard !puts.isEmpty else {
            effects.fadeHeldGlow(glow, duration: duration)
            return
        }
        strokes = strokes.enumerated().filter { !drop.contains($0.offset) }.map(\.element)
        setDrawing(PKDrawing(strokes: strokes))
        session.commit(puts.map { .put($0) })
        refreshAgenticGlow()
        controller?.didCommitLocal()
        effects.fadeHeldGlow(glow, duration: duration)
        UIView.animate(withDuration: duration, delay: 0, options: .curveEaseOut) {
            ghosts.forEach { $0.alpha = 0 }
        } completion: { _ in
            ghosts.forEach { $0.removeFromSuperview() }
        }
    }

    /// Whether PencilKit inks with this touch under the canvas's drawing policy.
    private func inks(_ touch: UITouch) -> Bool {
        switch touch.type {
        case .pencil:
            return true
        case .direct, .indirectPointer:
            switch canvas.drawingPolicy {
            case .anyInput: return true
            case .pencilOnly: return false
            default: return !UIPencilInteraction.prefersPencilOnlyDrawing
            }
        default:
            return false
        }
    }

    private func absorb(_ touches: Set<UITouch>, event: UIEvent, phase: WriteStrokeSampler.Phase) {
        for touch in touches where inks(touch) {
            if phase == .began {
                penTouches.removeAll { $0.phase == .ended || $0.phase == .cancelled }
                penTouches.append(touch)
                // PencilKit drops a stroke when code moves the page under it.
                endRecenter()
            }
            lastInk = CACurrentMediaTime()
            let points = (event.coalescedTouches(for: touch) ?? [touch]).map { $0.location(in: effects) }
            penSamples(touch: ObjectIdentifier(touch).hashValue, points: points, phase: phase)
        }
    }

    /// One touch's coalesced samples, in canvas points. Only a pen-down with
    /// the agentic pen opens a trail; each pen-down starts a new one.
    func penSamples(touch: Int, points: [CGPoint], phase: WriteStrokeSampler.Phase) {
        switch phase {
        case .began:
            guard tools.tool == .agentic else { return }
            trailGeneration += 1
            landedStarts = []
            trail.begin(touch: touch, points: points)
        case .moved:
            guard trail.move(touch: touch, points: points) else { return }
        case .ended:
            guard trail.end(touch: touch, points: points) else { return }
            if let start = trail.points.first, landedStarts.contains(where: { hypot($0.x - start.x, $0.y - start.y) < 2 }) {
                trail.clear()
                effects.clearLiveGlow()
                return
            }
            // The saved stroke takes over the glow when PencilKit commits it.
            // A touch PencilKit never inked (a tap, a scroll) lets go here.
            let generation = trailGeneration
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
                guard let self, self.trailGeneration == generation, !self.trail.isActive else { return }
                self.trail.clear()
                self.effects.clearLiveGlow()
            }
        case .cancelled:
            guard trail.touch == touch else { return }
            trail.clear()
            effects.clearLiveGlow()
            return
        }
        effects.setLiveGlow(points: trail.points, width: tools.agenticWidth, color: controller?.agentUIColor ?? .orange)
    }

    var liveTrailPoints: [CGPoint] { trail.points }

    func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
        g !== linkTap
    }

    // MARK: Links

    func gestureRecognizer(_ g: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        guard g === linkTap else { return true }
        // A second finger goes in too, so a pinch fails the tap.
        if linkTap.numberOfTouches > 0 { return true }
        linkTap.url = linkURL(at: touch.location(in: self), pencil: touch.type == .pencil)
        guard linkTap.url != nil else { return false }
        holdDrawing(in: canvas)
        return true
    }

    /// The link a tap at `point` opens. A finger may land a little off it. The
    /// Pencil has to be on it, and its eraser and lasso keep working there.
    func linkURL(at point: CGPoint, pencil: Bool) -> URL? {
        if pencil, !(canvas.tool is PKInkingTool) { return nil }
        return objectLayer.linkURL(near: objectLayer.convert(point, from: self), slop: pencil ? 0 : 8 / max(zoom, 0.01))
    }

    /// PencilKit waits until a touch on a link turns out not to be a tap, so the
    /// tap leaves no dot and no Select All menu. It keeps the points it saw, so
    /// a stroke starts where the pen did.
    private func holdDrawing(in view: UIView) {
        for g in view.gestureRecognizers ?? [] where !waitingForLink.contains(g)
            && (g is UITapGestureRecognizer || WriteDrawerPanInstaller.Coordinator.isDrawing(g)) {
            g.require(toFail: linkTap)
            waitingForLink.add(g)
        }
        view.subviews.forEach(holdDrawing)
    }

    @objc private func handleLinkTap(_ tap: WriteLinkTap) {
        guard tap.state == .ended, let url = tap.url else { return }
        objectLayer.openURL(url)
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

/// `-YLWriteProbe YES`: the page point at the middle of the canvas, the zoom,
/// and whether the view shows no content, so UI tests can catch a jump.
private final class WriteViewportProbe: UIView {
    private weak var host: WriteCanvasHostView?

    init(host: WriteCanvasHostView) {
        self.host = host
        super.init(frame: CGRect(x: 1, y: 0, width: 1, height: 1))
        isUserInteractionEnabled = false
        isAccessibilityElement = true
        accessibilityIdentifier = "write-viewport-probe"
    }

    required init?(coder: NSCoder) { nil }

    override var accessibilityValue: String? {
        get {
            guard let host else { return nil }
            let c = host.pagePoint(view: CGPoint(x: host.bounds.midX, y: host.bounds.midY))
            return String(format: "x=%.0f y=%.0f zoom=%.3f lost=%d", c.x, c.y, host.zoom, host.isLostInBlank ? 1 : 0)
        }
        set {}
    }
}
#endif
