import XCTest
@testable import WriteCanvas

final class WriteAskAgentVisibilityTests: XCTestCase {
    func testAskAgentShowsOnlyUnderTheAgenticPenWithAnOpenBatch() {
        XCTAssertTrue(WriteAskAgentVisibility.isShown(tool: .agentic, batchOpen: true))
        XCTAssertFalse(WriteAskAgentVisibility.isShown(tool: .agentic, batchOpen: false))
        for tool in WriteTool.allCases where tool != .agentic {
            XCTAssertFalse(WriteAskAgentVisibility.isShown(tool: tool, batchOpen: true))
        }
    }
}
