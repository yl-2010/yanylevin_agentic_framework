import SwiftUI
import UIKit
import XCTest
@testable import YanLevin

/// A touch with a chosen type and location, for driving gesture delegates.
private final class FakeTouch: UITouch {
    let fakeType: UITouch.TouchType
    let point: CGPoint

    init(_ type: UITouch.TouchType, at point: CGPoint) {
        fakeType = type
        self.point = point
        super.init()
    }

    override var type: UITouch.TouchType { fakeType }
    override func location(in view: UIView?) -> CGPoint { point }
}

@MainActor
final class WriteDrawerRouteTests: XCTestCase {
    private func route(panel: Bool = false, history: Bool = false, navigator: Bool = false) -> WriteDrawerRoute {
        WriteDrawerRoute(width: 1376, panelWidth: 440, panelOpen: panel, historyOpen: history, navigatorOpen: navigator)
    }

    func testClosedShellTakesOnlyTheEdges() {
        let r = route()
        XCTAssertTrue(r.receives(x: 40))
        XCTAssertTrue(r.receives(x: 1340))
        XCTAssertFalse(r.receives(x: 688), "the middle of the canvas belongs to the pen")
        XCTAssertEqual(r.target(startX: 40, dx: 20, dy: 2), .navigator)
        XCTAssertEqual(r.target(startX: 1340, dx: -20, dy: 2), .panel)
        XCTAssertNil(r.target(startX: 40, dx: -20, dy: 2))
        XCTAssertNil(r.target(startX: 40, dx: 3, dy: 20), "a vertical start is not a drawer swipe")
    }

    func testRightEdgeOpensHistoryOverAnOpenPanel() {
        let r = route(panel: true)
        XCTAssertEqual(r.target(startX: 1340, dx: -20, dy: 0), .history)
        XCTAssertEqual(r.target(startX: 1100, dx: 20, dy: 0), .panel)
        XCTAssertEqual(r.target(startX: 40, dx: 20, dy: 0), .navigator, "the left edge opens the navigator with the panel open")
        XCTAssertTrue(r.receives(x: 40))
        XCTAssertFalse(r.receives(x: 600), "the middle of the canvas still belongs to the pen")
        XCTAssertNil(r.target(startX: 40, dx: -20, dy: 0))
        XCTAssertNil(r.target(startX: 600, dx: 20, dy: 0))
    }

    func testLeftEdgeOpensNavigatorOverHistoryToo() {
        let r = route(panel: true, history: true)
        XCTAssertEqual(r.target(startX: 40, dx: 20, dy: 0), .navigator)
        XCTAssertTrue(r.receives(x: 40))
        XCTAssertFalse(r.receives(x: 600))
        XCTAssertEqual(r.target(startX: 1100, dx: 20, dy: 0), .history)
    }

    func testNavigatorAndPanelOpenTogether() {
        let r = route(panel: true, navigator: true)
        XCTAssertEqual(r.target(startX: 250, dx: -20, dy: 0), .navigator, "a left swipe closes the navigator")
        XCTAssertEqual(r.target(startX: 1340, dx: -20, dy: 0), .navigator, "even from the right edge")
        XCTAssertNil(r.target(startX: 250, dx: 20, dy: 0))
        XCTAssertEqual(r.target(startX: 1100, dx: 20, dy: 0), .panel, "a right swipe on the panel still closes it")
        let h = route(panel: true, history: true, navigator: true)
        XCTAssertEqual(h.target(startX: 1100, dx: 20, dy: 0), .history)
    }

    func testReverseSwipeClosesHistoryBeforeThePanel() {
        let r = route(panel: true, history: true)
        XCTAssertEqual(r.target(startX: 1100, dx: 20, dy: 0), .history)
        XCTAssertNil(r.target(startX: 1340, dx: -20, dy: 0))
    }

    func testOpenNavigatorOnlyCloses() {
        let r = route(navigator: true)
        XCTAssertTrue(r.receives(x: 250), "a swipe over the list can close it")
        XCTAssertEqual(r.target(startX: 250, dx: -20, dy: 0), .navigator)
        XCTAssertNil(r.target(startX: 250, dx: 20, dy: 0))
        XCTAssertEqual(
            r.target(startX: 1340, dx: -20, dy: 0), .navigator,
            "like Chat's open history, a leftward swipe anywhere closes it before the panel can open"
        )
    }
}

@MainActor
final class WriteDrawerPencilTests: XCTestCase {
    func testPanAllowsOnlyDirectTouches() {
        let pan = WriteDrawerPan()
        XCTAssertEqual(pan.allowedTouchTypes, [NSNumber(value: UITouch.TouchType.direct.rawValue)])
        XCTAssertEqual(pan.maximumNumberOfTouches, 1)
    }

    func testDelegateRejectsPencilAtTheEdge() {
        let model = WriteShellModel(notebooks: WriteNavNotebook.placeholders, loadsFromAPI: false)
        let coordinator = WriteDrawerPanInstaller.Coordinator(model: model, gap: 6)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 1376, height: 1032))
        let host = UIView(frame: window.bounds)
        let anchor = UIView()
        window.addSubview(host)
        host.addSubview(anchor)
        coordinator.install(from: anchor)
        XCTAssertTrue(coordinator.pan.view === host)
        let edge = CGPoint(x: 30, y: 500)
        XCTAssertFalse(coordinator.gestureRecognizer(coordinator.pan, shouldReceive: FakeTouch(.pencil, at: edge)))
        XCTAssertTrue(coordinator.gestureRecognizer(coordinator.pan, shouldReceive: FakeTouch(.direct, at: edge)))
        XCTAssertFalse(coordinator.gestureRecognizer(coordinator.pan, shouldReceive: FakeTouch(.direct, at: CGPoint(x: 688, y: 500))))
        anchor.removeFromSuperview()
        XCTAssertFalse(
            coordinator.gestureRecognizer(coordinator.pan, shouldReceive: FakeTouch(.direct, at: edge)),
            "with Write off screen, other tabs keep their edge swipes"
        )
    }
}

final class YLEdgeDrawerSettleTests: XCTestCase {
    func testRevealVelocityIsSignedTowardOpen() {
        XCTAssertEqual(YLEdgeDrawer.revealVelocity(.leading, vx: 800, travel: 400), 2, accuracy: 1e-9)
        XCTAssertEqual(YLEdgeDrawer.revealVelocity(.trailing, vx: -800, travel: 400), 2, accuracy: 1e-9)
        XCTAssertEqual(YLEdgeDrawer.revealVelocity(.trailing, vx: 800, travel: 400), -2, accuracy: 1e-9)
    }

    func testSpringVelocityIsInUnitsOfTheRemainingDistance() {
        // Half open, flicked open at 2 reveals per second: 2 / 0.5 = 4 distances per second.
        XCTAssertEqual(YLEdgeDrawer.springVelocity(from: 0.5, to: 1, revealVelocity: 2), 4, accuracy: 1e-9)
        // Closing from 0.8 while still moving open is a negative start velocity.
        XCTAssertEqual(YLEdgeDrawer.springVelocity(from: 0.8, to: 0, revealVelocity: 1.6), -2, accuracy: 1e-9)
        XCTAssertEqual(YLEdgeDrawer.springVelocity(from: 1, to: 1, revealVelocity: 5), 0)
        XCTAssertEqual(
            YLEdgeDrawer.springVelocity(from: 0.999, to: 1, revealVelocity: 50),
            Double(YLEdgeDrawer.maxSpringVelocity),
            "a flick near the end is capped so the spring does not overshoot wildly"
        )
    }

    func testFlickOverridesPositionAndSlowReleaseSettlesToNearest() {
        let commit = YLEdgeDrawer.velocityCommit
        XCTAssertTrue(YLEdgeDrawer.settlesOpen(.leading, reveal: 0.2, velocity: commit + 1))
        XCTAssertFalse(YLEdgeDrawer.settlesOpen(.leading, reveal: 0.8, velocity: -(commit + 1)))
        XCTAssertTrue(YLEdgeDrawer.settlesOpen(.leading, reveal: 0.6, velocity: 0))
        XCTAssertFalse(YLEdgeDrawer.settlesOpen(.leading, reveal: 0.4, velocity: 0))
        XCTAssertTrue(YLEdgeDrawer.settlesOpen(.trailing, reveal: 0.2, velocity: -(commit + 1)))
    }
}

/// Stand-ins for the canvas and panel, so a hit test can name what it found.
private final class StubSlotView: UIView {}

private struct StubSlot: UIViewRepresentable {
    let view: StubSlotView
    func makeUIView(context: Context) -> StubSlotView { view }
    func updateUIView(_ uiView: StubSlotView, context: Context) {}
}

@MainActor
final class WriteShellHitTests: XCTestCase {
    private var window: UIWindow!

    override func tearDown() {
        window?.isHidden = true
        window = nil
        super.tearDown()
    }

    private func host(model: WriteShellModel, canvas: StubSlotView, panel: StubSlotView) {
        let root = UIHostingController(rootView: WriteView(model: model) { _ in
            StubSlot(view: canvas)
        } panel: { _ in
            StubSlot(view: panel)
        })
        window = UIWindow(frame: CGRect(x: 0, y: 0, width: 1376, height: 1032))
        window.rootViewController = root
        window.makeKeyAndVisible()
        for _ in 0..<5 {
            root.view.setNeedsLayout()
            root.view.layoutIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        }
    }

    private func hit(_ point: CGPoint) -> UIView? {
        var view = window.hitTest(point, with: nil)
        while let v = view, !(v is StubSlotView) { view = v.superview }
        return view
    }

    func testCanvasGetsTouchesWithPanelsClosed() {
        let model = WriteShellModel(notebooks: WriteNavNotebook.placeholders, loadsFromAPI: false)
        let canvas = StubSlotView(), panel = StubSlotView()
        host(model: model, canvas: canvas, panel: panel)
        for point in [CGPoint(x: 40, y: 500), CGPoint(x: 688, y: 516), CGPoint(x: 1340, y: 700)] {
            XCTAssertTrue(hit(point) === canvas, "\(point) should reach the canvas")
        }
    }

    func testCanvasAndPanelBothGetTouchesWithPanelOpen() {
        let model = WriteShellModel(notebooks: WriteNavNotebook.placeholders, loadsFromAPI: false)
        model.follow(.panel, to: 1)
        let canvas = StubSlotView(), panel = StubSlotView()
        host(model: model, canvas: canvas, panel: panel)
        XCTAssertTrue(hit(CGPoint(x: 500, y: 516)) === canvas)
        XCTAssertTrue(hit(CGPoint(x: 1200, y: 516)) === panel)
    }

    func testCanvasBesideAnOpenNavigatorStillGetsTouches() {
        let model = WriteShellModel(notebooks: WriteNavNotebook.placeholders, loadsFromAPI: false)
        model.follow(.navigator, to: 1)
        let canvas = StubSlotView(), panel = StubSlotView()
        host(model: model, canvas: canvas, panel: panel)
        XCTAssertTrue(hit(CGPoint(x: 900, y: 516)) === canvas)
        XCTAssertFalse(hit(CGPoint(x: 150, y: 400)) === canvas, "the list sits over the canvas there")
    }
}

final class WriteAskTargetTests: XCTestCase {
    func testOpenPanelContinuesItsChat() {
        XCTAssertEqual(WriteAskTarget.continueSession(panelOpen: true, sessionId: " chat-1 "), "chat-1")
    }

    func testHiddenPanelStartsANewChat() {
        XCTAssertNil(WriteAskTarget.continueSession(panelOpen: false, sessionId: "chat-1"))
        XCTAssertNil(WriteAskTarget.continueSession(panelOpen: true, sessionId: " "))
        XCTAssertNil(WriteAskTarget.continueSession(panelOpen: true, sessionId: nil))
    }
}
