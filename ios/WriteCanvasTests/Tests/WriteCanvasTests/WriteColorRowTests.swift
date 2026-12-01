import XCTest
@testable import WriteCanvas

final class WriteColorRowTests: XCTestCase {
    func testRowStartsWithBlackAndWhiteThenTheSpectrum() {
        XCTAssertEqual(Array(WriteColorRow.colors.prefix(2)), ["#000000", "#ffffff"])
        XCTAssertEqual(WriteColorRow.colors.count, 12)
        XCTAssertEqual(Set(WriteColorRow.colors).count, WriteColorRow.colors.count)
    }

    func testSameIgnoresCaseAndAlpha() {
        XCTAssertTrue(WriteColorRow.same("#FF3B30", "#ff3b30"))
        XCTAssertTrue(WriteColorRow.same("#ffcc0059", "#FFCC00"))
        XCTAssertFalse(WriteColorRow.same("#ff3b30", "#ff3b31"))
    }

    func testCustomOnlyForColorsWithoutADot() {
        XCTAssertNil(WriteColorRow.custom("#007AFF"))
        XCTAssertEqual(WriteColorRow.custom("#1c1c1e"), "#1c1c1e")
        XCTAssertNil(WriteColorRow.custom(WriteToolState().colorHex(for: .pen)))
    }

    func testColorHexFollowsThePresetTool() {
        var t = WriteToolState()
        t.setColor("#34c759", for: .pen)
        t.setColor("#ff9500", for: .highlighter)
        XCTAssertEqual(t.colorHex(for: .pen), "#34c759")
        XCTAssertEqual(t.colorHex(for: .highlighter), "#ff9500")
    }

    func testAskAgentHidesOnlyWhenLeavingTheAgenticPenForAnInk() {
        XCTAssertTrue(WriteAskAgentVisibility.hides(from: .agentic, to: .pen))
        XCTAssertTrue(WriteAskAgentVisibility.hides(from: .agentic, to: .highlighter))
        XCTAssertFalse(WriteAskAgentVisibility.hides(from: .agentic, to: .eraser))
        XCTAssertFalse(WriteAskAgentVisibility.hides(from: .agentic, to: .lasso))
        XCTAssertFalse(WriteAskAgentVisibility.hides(from: .pen, to: .highlighter))
    }
}
