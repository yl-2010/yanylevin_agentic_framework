import XCTest

/// Pinch zoom and the recenter button on the iPad Write canvas. The viewport
/// probe (`-YLWriteProbe YES`) reports the page point at the middle of the
/// canvas, the zoom, and whether no content is on screen.
final class WriteZoomUITests: XCTestCase {
    private var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "Write is an iPad layout")
        XCUIDevice.shared.orientation = .landscapeLeft
    }

    private func launch(env: [String: String] = [:]) {
        app = XCUIApplication()
        app.launchArguments = ["-YLSimTab", "write", "-YLWritePlaceholders", "YES", "-YLWriteProbe", "YES"]
        app.launchEnvironment = ["WRITE_CANVAS_DEMO": "1", "WRITE_CANVAS_PENCIL_ONLY": "1"].merging(env) { $1 }
        app.launch()
        XCTAssertTrue(probe.waitForExistence(timeout: 20))
        settle()
    }

    private var probe: XCUIElement { app.descendants(matching: .any)["write-viewport-probe"] }
    private var recenter: XCUIElement { app.buttons["write-recenter"] }

    private func viewport() -> (x: Double, y: Double, zoom: Double, lost: Bool) {
        var v: [String: Double] = [:]
        for part in (probe.value as? String ?? "").split(separator: " ") {
            let kv = part.split(separator: "=")
            if kv.count == 2 { v[String(kv[0])] = Double(kv[1]) }
        }
        return (v["x"] ?? .nan, v["y"] ?? .nan, v["zoom"] ?? .nan, v["lost"] == 1)
    }

    private func settle(_ seconds: TimeInterval = 1) {
        RunLoop.current.run(until: Date().addingTimeInterval(seconds))
    }

    private func at(_ x: CGFloat, _ y: CGFloat) -> XCUICoordinate {
        app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: y))
    }

    /// The page point under the pinch moves by less than this, in screen points.
    private func assertNoJump(from a: (x: Double, y: Double, zoom: Double, lost: Bool), to b: (x: Double, y: Double, zoom: Double, lost: Bool),
                              file: StaticString = #filePath, line: UInt = #line) {
        let moved = hypot(b.x - a.x, b.y - a.y) * min(a.zoom, b.zoom)
        XCTAssertLessThan(moved, 120, "page center went from (\(a.x), \(a.y)) to (\(b.x), \(b.y))", file: file, line: line)
    }

    func testPinchOutAndBackInKeepsThePageUnderTheFingers() {
        launch()
        let start = viewport()
        app.windows.firstMatch.pinch(withScale: 0.3, velocity: -1)
        settle()
        let out = viewport()
        XCTAssertLessThan(out.zoom, start.zoom * 0.7, "the pinch zoomed out")
        assertNoJump(from: start, to: out)
        XCTAssertFalse(out.lost)

        app.windows.firstMatch.pinch(withScale: 3, velocity: 1.5)
        settle()
        let back = viewport()
        XCTAssertGreaterThan(back.zoom, out.zoom * 1.2, "the pinch zoomed in")
        assertNoJump(from: out, to: back)
        XCTAssertFalse(back.lost)
    }

    func testRepeatedPinchesNeverLoseThePage() {
        launch()
        let start = viewport()
        for _ in 0..<3 {
            app.windows.firstMatch.pinch(withScale: 0.4, velocity: -2)
            app.windows.firstMatch.pinch(withScale: 2.2, velocity: 2)
        }
        settle()
        let end = viewport()
        assertNoJump(from: start, to: end)
        XCTAssertFalse(end.lost)
        XCTAssertFalse(recenter.exists)
    }

    func testRecenterShowsOnBlankCanvasAndBringsTheContentBack() {
        launch()
        XCTAssertFalse(recenter.exists, "content is on screen")
        let w = app.frame.width
        for _ in 0..<3 {
            at(w * 0.85, 820).press(forDuration: 0.05, thenDragTo: at(w * 0.15, 160), withVelocity: 900, thenHoldForDuration: 0.1)
        }
        settle()
        XCTAssertTrue(viewport().lost, "panned past all the content")
        XCTAssertTrue(recenter.waitForExistence(timeout: 3))

        recenter.tap()
        settle(1.2)
        let back = viewport()
        XCTAssertFalse(back.lost)
        XCTAssertEqual(back.x, 480, accuracy: 200, "the content's middle is near the view's middle")
        XCTAssertEqual(back.y, 340, accuracy: 200)
        let gone = expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: recenter)
        wait(for: [gone], timeout: 3)
    }
}
