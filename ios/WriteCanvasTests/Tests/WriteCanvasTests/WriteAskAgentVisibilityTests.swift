import XCTest
@testable import WriteCanvas

final class WriteAskAgentVisibilityTests: XCTestCase {
    func testAskAgentHidesOnlyWhenLeavingTheAgenticPenForAnInk() {
        XCTAssertTrue(WriteAskAgentVisibility.hides(from: .agentic, to: .pen))
        XCTAssertTrue(WriteAskAgentVisibility.hides(from: .agentic, to: .highlighter))
        XCTAssertFalse(WriteAskAgentVisibility.hides(from: .agentic, to: .eraser))
        XCTAssertFalse(WriteAskAgentVisibility.hides(from: .agentic, to: .lasso))
        XCTAssertFalse(WriteAskAgentVisibility.hides(from: .agentic, to: .text))
        XCTAssertFalse(WriteAskAgentVisibility.hides(from: .pen, to: .highlighter))
    }
}
