import PencilKit
import SwiftUI
import UIKit

/// Which Write drawer a finger swipe drives. Pure, so the routing is testable.
/// - Closed, swipe in from the right edge: the panel opens.
/// - Panel open, swipe in from the right edge: history slides over the panel.
/// - History open, swipe right on the panel: history closes. Again: the panel closes.
/// - Swipe in from the left edge: the navigator opens, even with the panel or history open.
/// - Navigator open, swipe left anywhere: the navigator closes.
/// - Navigator and panel both open, swipe right on the panel: history, then the panel, close.
struct WriteDrawerRoute {
    enum Target: Equatable { case panel, history, navigator }

    /// Width of the swipe zone at each screen edge, about an inch on the iPad.
    static let edgeZone: CGFloat = 130

    var width: CGFloat
    /// The panel body plus its flare, measured from the right screen edge.
    var panelWidth: CGFloat
    var panelOpen: Bool
    var historyOpen: Bool
    var navigatorOpen: Bool
    var edgeZone: CGFloat = Self.edgeZone

    private var rightOpen: Bool { panelOpen || historyOpen }

    /// Where a finger may start a drawer swipe. Everywhere else the finger
    /// belongs to the canvas, the chat, or the navigator list.
    func receives(x: CGFloat) -> Bool {
        if navigatorOpen { return true }
        if rightOpen { return x <= edgeZone || x >= width - panelWidth }
        return x <= edgeZone || x >= width - edgeZone
    }

    /// The drawer a horizontal swipe that started at `startX` moves, or nil
    /// when the swipe is not a drawer swipe.
    func target(startX: CGFloat, dx: CGFloat, dy: CGFloat) -> Target? {
        guard YLEdgeDrawer.isHorizontalStart(dx: dx, dy: dy, minimum: 0) else { return nil }
        let leftward = dx < 0
        let fromRightEdge = startX >= width - edgeZone
        let onPanel = startX >= width - panelWidth
        if navigatorOpen {
            if leftward { return .navigator }
            guard rightOpen, onPanel else { return nil }
            return historyOpen ? .history : .panel
        }
        if !leftward, startX <= edgeZone { return .navigator }
        if historyOpen { return !leftward && onPanel ? .history : nil }
        if panelOpen {
            if leftward { return fromRightEdge ? .history : nil }
            return onPanel ? .panel : nil
        }
        return leftward && fromRightEdge ? .panel : nil
    }
}

/// Finger-only pan for the Write drawers. Pencil touches never reach it.
final class WriteDrawerPan: UIPanGestureRecognizer {
    /// Where the finger went down, in `view`. The drawer is measured from here
    /// so it sits under the finger, not 10 pt behind it.
    private(set) var startPoint: CGPoint?

    override init(target: Any?, action: Selector?) {
        super.init(target: target, action: action)
        allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
        maximumNumberOfTouches = 1
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        // A second finger is a pinch or a two-finger scroll, and a Pencil on
        // the glass means the hand is resting. Either way the canvas has it.
        if numberOfTouches + touches.count > 1 || Self.hasPencil(event) {
            if state == .possible { state = .failed }
            return
        }
        if startPoint == nil, let touch = touches.first { startPoint = touch.location(in: view) }
        super.touchesBegan(touches, with: event)
    }

    override func shouldReceive(_ event: UIEvent) -> Bool {
        if Self.hasPencil(event), state == .possible { state = .failed }
        return super.shouldReceive(event)
    }

    override func reset() {
        super.reset()
        startPoint = nil
    }

    func translation() -> CGPoint {
        guard let view, let startPoint else { return .zero }
        let p = location(in: view)
        return CGPoint(x: p.x - startPoint.x, y: p.y - startPoint.y)
    }

    private static func hasPencil(_ event: UIEvent) -> Bool {
        event.allTouches?.contains { $0.type == .pencil } == true
    }
}

/// Puts one `WriteDrawerPan` on a full-screen ancestor of the Write tab. A
/// gesture on an ancestor sees every finger without taking part in hit
/// testing, so the canvas, the chat, and the navigator keep their own touches.
struct WriteDrawerPanInstaller: UIViewRepresentable {
    let model: WriteShellModel
    var gap: CGFloat

    func makeCoordinator() -> Coordinator { Coordinator(model: model, gap: gap) }

    func makeUIView(context: Context) -> Anchor {
        let view = Anchor()
        view.isUserInteractionEnabled = false
        view.onWindow = { [weak coordinator = context.coordinator, weak view] in
            guard let coordinator, let view else { return }
            coordinator.install(from: view)
        }
        return view
    }

    func updateUIView(_ uiView: Anchor, context: Context) {
        context.coordinator.gap = gap
    }

    static func dismantleUIView(_ uiView: Anchor, coordinator: Coordinator) {
        coordinator.remove()
    }

    final class Anchor: UIView {
        var onWindow: (() -> Void)?
        override func didMoveToWindow() {
            super.didMoveToWindow()
            if window != nil { onWindow?() }
        }
    }

    @MainActor
    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        let model: WriteShellModel
        var gap: CGFloat
        let pan = WriteDrawerPan()
        private var target: WriteDrawerRoute.Target = .panel
        private var origin: CGFloat = 0
        private weak var anchor: UIView?

        init(model: WriteShellModel, gap: CGFloat) {
            self.model = model
            self.gap = gap
            super.init()
            pan.addTarget(self, action: #selector(handle(_:)))
            pan.delegate = self
        }

        func install(from anchor: UIView) {
            self.anchor = anchor
            let host = Self.tabRoot(of: anchor)
            guard pan.view !== host else { return }
            pan.view?.removeGestureRecognizer(pan)
            host.addGestureRecognizer(pan)
        }

        func remove() {
            pan.view?.removeGestureRecognizer(pan)
        }

        /// The Write tab controller's view: the ancestor whose controller sits
        /// directly under the tab bar controller. Its edges are the screen's.
        /// Without one, the topmost view, which other tabs share.
        static func tabRoot(of view: UIView) -> UIView {
            var responder: UIResponder? = view
            var top = view
            while let next = responder?.next {
                if let vc = next as? UIViewController, vc.parent is UITabBarController, let root = vc.view {
                    return root
                }
                if let v = next as? UIView, !(v is UIWindow) { top = v }
                responder = next
            }
            return top
        }

        var route: WriteDrawerRoute {
            let width = pan.view?.bounds.width ?? 0
            return WriteDrawerRoute(
                width: width,
                panelWidth: WriteLayout.panelWidth(screenWidth: width) + YLDisplayCorner.radius,
                panelOpen: model.isPanelOpen,
                historyOpen: model.isHistoryOpen,
                navigatorOpen: model.isNavigatorOpen
            )
        }

        func gestureRecognizer(_ g: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            // The host can outlive the Write tab on screen. Other tabs keep their edges.
            guard touch.type == .direct, anchor?.window != nil, let view = g.view else { return false }
            guard route.receives(x: touch.location(in: view).x) else { return false }
            holdDrawing(under: touch.view)
            return true
        }

        private let waiting = NSHashTable<UIGestureRecognizer>.weakObjects()

        /// The delegate's failure requirement below is set up lazily and
        /// sometimes too late for PencilKit, so the canvas's drawing gestures
        /// are told to wait before the touch reaches them.
        private func holdDrawing(under view: UIView?) {
            var current = view
            while let v = current, !(v is PKCanvasView) { current = v.superview }
            guard let canvas = current else { return }
            var stack: [UIView] = [canvas]
            while let v = stack.popLast() {
                for g in v.gestureRecognizers ?? [] where Self.isDrawing(g) && !waiting.contains(g) {
                    g.require(toFail: pan)
                    waiting.add(g)
                }
                stack.append(contentsOf: v.subviews)
            }
        }

        func gestureRecognizerShouldBegin(_ g: UIGestureRecognizer) -> Bool {
            guard let start = pan.startPoint else { return false }
            let t = pan.translation()
            let next = route.target(startX: start.x, dx: t.x, dy: t.y)
            guard let next else { return false }
            target = next
            return true
        }

        /// Scroll views and PencilKit wait for a swipe that started in a drawer
        /// zone to be ruled out. Vertical moves rule it out at once.
        func gestureRecognizer(_ g: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
            other is UIPanGestureRecognizer || Self.isDrawing(other)
        }

        /// PencilKit draws through two gesture recognizers on a view inside the
        /// canvas, `drawingGestureRecognizer` and a private twin. Both wait.
        /// SwiftUI's recognizers in there wait on this pan in turn, so making
        /// every recognizer in the canvas wait leaves both stuck.
        static func isDrawing(_ g: UIGestureRecognizer) -> Bool {
            guard String(describing: type(of: g)).contains("Drawing") else { return false }
            var current = g.view
            while let v = current {
                if v is PKCanvasView { return true }
                current = v.superview
            }
            return false
        }

        func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            false
        }

        private var drawer: WriteShellModel.Drawer {
            switch target {
            case .panel: .panel
            case .history: .history
            case .navigator: .navigator
            }
        }

        private var edge: YLEdgeDrawer.Edge { target == .navigator ? .leading : .trailing }

        @objc private func handle(_ g: WriteDrawerPan) {
            guard let view = g.view else { return }
            let travel = model.travel(drawer, screen: view.bounds.size, safeLeading: view.safeAreaInsets.left, gap: gap)
            let gate = model.hapticGate(drawer)
            switch g.state {
            case .began:
                origin = YLEdgeDrawer.clamp(model.presented(drawer))
                YLEdgeDrawer.began(origin: origin, gate: gate)
                model.follow(drawer, to: origin)
                fallthrough
            case .changed:
                let value = YLEdgeDrawer.reveal(edge, origin: origin, dx: g.translation().x, width: travel, gate: gate)
                model.follow(drawer, to: value)
            case .ended, .cancelled:
                let vx = g.velocity(in: view).x
                let open = YLEdgeDrawer.settlesOpen(edge, reveal: model.reveal(drawer), velocity: vx)
                model.settle(drawer, open: open, revealVelocity: YLEdgeDrawer.revealVelocity(edge, vx: vx, travel: travel))
            default:
                break
            }
        }
    }
}
