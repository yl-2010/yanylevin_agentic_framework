import XCTest

/// Real finger gestures on the iPad Write tab. Needs an iPad simulator; the
/// shell and canvas probes (`-YLWriteProbe YES`) report what each gesture did.
final class WritePanelsUITests: XCTestCase {
    private var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "Write panels are an iPad layout")
        XCUIDevice.shared.orientation = .landscapeLeft
    }

    private func launch(env: [String: String] = [:], args: [String] = []) {
        app = XCUIApplication()
        app.launchArguments = ["-YLSimFullAccess", "YES", "-YLSimTab", "write", "-YLWritePlaceholders", "YES", "-YLWriteProbe", "YES"] + args
        app.launchEnvironment = ["WRITE_CANVAS_DEMO": "1"].merging(env) { $1 }
        app.launch()
        XCTAssertTrue(shellProbe.waitForExistence(timeout: 20))
        XCTAssertTrue(canvasProbe.waitForExistence(timeout: 10))
    }

    private var shellProbe: XCUIElement { app.descendants(matching: .any)["write-shell-probe"] }
    private var canvasProbe: XCUIElement { app.descendants(matching: .any)["write-canvas-probe"] }

    private func shell(panel: Double = 0, history: Double = 0, navigator: Double = 0) -> String {
        String(format: "panel=%.2f history=%.2f navigator=%.2f", panel, history, navigator)
    }

    private func waitForShell(_ expected: String, file: StaticString = #filePath, line: UInt = #line) {
        let done = expectation(for: NSPredicate(format: "value == %@", expected), evaluatedWith: shellProbe)
        if XCTWaiter.wait(for: [done], timeout: 4) != .completed {
            XCTFail("shell is \(shellProbe.value ?? "nil"), expected \(expected)", file: file, line: line)
        }
    }

    private func canvas() -> (zoom: Double, x: Double, y: Double, strokes: Int) {
        let parts = (canvasProbe.value as? String ?? "").split(separator: " ").map { $0.split(separator: "=").last.map(String.init) ?? "" }
        guard parts.count == 4 else { return (0, 0, 0, -1) }
        return (Double(parts[0]) ?? 0, Double(parts[1]) ?? 0, Double(parts[2]) ?? 0, Int(parts[3]) ?? -1)
    }

    private func at(_ x: CGFloat, _ y: CGFloat) -> XCUICoordinate {
        app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: y))
    }

    private var width: CGFloat { app.frame.width }

    /// A slow drag that holds still before lifting, so the drawer settles to
    /// the nearest side, or a fast one that lifts while moving.
    private func drag(_ from: (CGFloat, CGFloat), _ to: (CGFloat, CGFloat), flick: Bool = false) {
        at(from.0, from.1).press(
            forDuration: 0.05,
            thenDragTo: at(to.0, to.1),
            withVelocity: XCUIGestureVelocity(rawValue: flick ? 2600 : 500),
            thenHoldForDuration: flick ? 0 : 0.3
        )
    }

    func testFingerInkLandsOnTheCanvasWithPanelsClosed() {
        launch(env: ["WRITE_CANVAS_ANY_INPUT": "1"])
        let before = canvas().strokes
        drag((width * 0.4, 420), (width * 0.55, 520))
        let done = expectation(for: NSPredicate(format: "value CONTAINS %@", "strokes=\(before + 1)"), evaluatedWith: canvasProbe)
        wait(for: [done], timeout: 4)
        waitForShell(shell())
    }

    func testFingerScrollsTheCanvasWhenOnlyThePencilDraws() {
        launch(env: ["WRITE_CANVAS_PENCIL_ONLY": "1"])
        let before = canvas()
        drag((width * 0.45, 600), (width * 0.45, 300))
        RunLoop.current.run(until: Date().addingTimeInterval(1))
        let after = canvas()
        XCTAssertGreaterThan(abs(after.y - before.y), 50, "a vertical finger drag scrolls")
        XCTAssertEqual(after.strokes, before.strokes, "and does not ink")
        waitForShell(shell())
    }

    func testPinchZoomsTheCanvasWithPanelsClosed() {
        launch()
        let before = canvas().zoom
        app.windows.firstMatch.pinch(withScale: 2.2, velocity: 2)
        RunLoop.current.run(until: Date().addingTimeInterval(1))
        XCTAssertGreaterThan(canvas().zoom, before * 1.3)
    }

    func testPinchZoomsTheCanvasWithThePanelOpen() {
        launch(args: ["-YLWritePanel", "YES"])
        waitForShell(shell(panel: 1))
        let before = canvas().zoom
        app.windows.firstMatch.pinch(withScale: 2.2, velocity: 2)
        RunLoop.current.run(until: Date().addingTimeInterval(1))
        XCTAssertGreaterThan(canvas().zoom, before * 1.3)
        waitForShell(shell(panel: 1))
    }

    func testLeftEdgeOpensTheNavigatorAndALeftSwipeOverTheListClosesIt() {
        launch()
        drag((30, 500), (420, 505))
        waitForShell(shell(navigator: 1))
        drag((300, 600), (120, 600), flick: true)
        waitForShell(shell())
    }

    func testMiddleOfTheCanvasDoesNotOpenTheNavigator() {
        launch(env: ["WRITE_CANVAS_ANY_INPUT": "1"])
        drag((width * 0.3, 500), (width * 0.6, 505))
        waitForShell(shell())
    }

    func testRightEdgeOpensPanelThenHistoryAndReverseClosesThemInOrder() {
        launch()
        drag((width - 30, 500), (width - 470, 505))
        waitForShell(shell(panel: 1))
        drag((width - 30, 600), (width - 470, 605))
        waitForShell(shell(panel: 1, history: 1))
        drag((width - 400, 600), (width - 20, 605))
        waitForShell(shell(panel: 1))
        drag((width - 400, 600), (width - 20, 605))
        waitForShell(shell())
    }

    func testLeftEdgeDoesNothingWhileThePanelIsOpen() {
        launch(args: ["-YLWritePanel", "YES"])
        waitForShell(shell(panel: 1))
        drag((30, 500), (420, 505))
        waitForShell(shell(panel: 1))
    }

    func testSlowHalfDragSettlesBackAndAFlickFinishes() {
        launch()
        // Less than half the navigator's travel, released still: it closes again.
        drag((30, 500), (150, 505))
        waitForShell(shell())
        // The same distance as a flick: it opens.
        drag((30, 500), (150, 505), flick: true)
        waitForShell(shell(navigator: 1))
    }

    func testNotebookSwitcherWorksInsideTheOpenNavigator() {
        launch(args: ["-YLWriteNavigator", "YES"])
        waitForShell(shell(navigator: 1))
        let switcher = app.buttons["Notebook"]
        XCTAssertTrue(switcher.waitForExistence(timeout: 5))
        switcher.tap()
        let calc = app.buttons["Calc BC"]
        XCTAssertTrue(calc.waitForExistence(timeout: 5), "the notebook menu opened")
        waitForShell(shell(navigator: 1))
        calc.tap()
        XCTAssertTrue(app.staticTexts["Series"].waitForExistence(timeout: 5), "Calc BC's sections show")
        waitForShell(shell(navigator: 1))
    }

    func testThePortraitKeyboardLeavesTheComposerFree() throws {
        XCUIDevice.shared.orientation = .portrait
        launch(args: ["-YLWritePanel", "YES"])
        waitForShell(shell(panel: 1))
        try openKeyboard()
        checkComposerRestsOnTheKeys()
    }

    func testTurningTwiceWithTheKeysUpKeepsTheComposerOnThem() throws {
        XCUIDevice.shared.orientation = .landscapeLeft
        launch(args: ["-YLWritePanel", "YES"])
        waitForShell(shell(panel: 1))
        for turn in [UIDeviceOrientation.portrait, .landscapeLeft, .portrait] {
            try openKeyboard()
            checkComposerRestsOnTheKeys()
            XCUIDevice.shared.orientation = turn
            XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5))
        }
    }

    private func openKeyboard() throws {
        let attach = app.buttons["Attach file"]
        XCTAssertTrue(attach.waitForExistence(timeout: 5))
        // The drawing tools can lie over the left part of the field.
        attach.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).withOffset(CGVector(dx: 240, dy: 0)).tap()
        let keys = app.keyboards.firstMatch
        try XCTSkipUnless(keys.waitForExistence(timeout: 5) && keys.frame.height > 200, "The simulator uses a hardware keyboard")
    }

    private func checkComposerRestsOnTheKeys(line: UInt = #line) {
        let keys = app.keyboards.firstMatch.frame, attach = app.buttons["Attach file"]
        XCTAssertLessThanOrEqual(attach.frame.maxY, keys.minY, line: line)
        XCTAssertGreaterThan(attach.frame.maxY, keys.minY - 100, line: line)
        XCTAssertTrue(attach.isHittable, line: line)
    }
}
