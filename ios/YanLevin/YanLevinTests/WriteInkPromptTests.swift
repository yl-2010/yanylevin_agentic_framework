import XCTest
@testable import YanLevin

final class WriteInkPromptTests: XCTestCase {
    private func askPrompt() -> String {
        """
        Page "Tuesday" in section "Calc", notebook "School".
        Agentic strokes (2): stroke-a, stroke-b
        Batch bbox: [10, 20, 30, 40]
        Viewport: [0, 0, 800, 600]
        You can read the whole page with your write tools. The strokes are what he is asking.
        """
    }

    func testFirstAskHidesThePromptAndShowsOnlyTheCrop() {
        let msg = ChatMessage(
            role: "user",
            content: askPrompt(),
            files: [
                ChatMessageFile(name: "batch.png", mimeType: "image/png"),
                ChatMessageFile(name: "viewport.png", mimeType: "image/png"),
            ]
        )
        XCTAssertTrue(msg.isWriteInkPrompt)
        XCTAssertEqual(msg.bubbleText, "")
        XCTAssertEqual(msg.displayFiles.map(\.name), ["batch.png"])
    }

    func testFollowUpAskHidesTheSameWay() {
        let msg = ChatMessage(
            role: "user",
            content: askPrompt(),
            files: [
                ChatMessageFile(name: "batch-2.png", mimeType: "image/png"),
                ChatMessageFile(name: "viewport-2.png", mimeType: "image/png"),
            ]
        )
        XCTAssertTrue(msg.isWriteInkPrompt)
        XCTAssertEqual(msg.bubbleText, "")
        XCTAssertEqual(msg.displayFiles.map(\.name), ["batch-2.png"])
    }

    func testFollowUpHiddenWhenTheCropIsOnlyInTheFileFence() {
        let msg = ChatMessage(
            role: "user",
            content: """
            \(askPrompt())
            ```chat-files
            [{"name":"batch-3.png","mimeType":"image/png"},{"name":"viewport-3.png","mimeType":"image/png"}]
            ```
            """
        )
        XCTAssertTrue(msg.isWriteInkPrompt)
        XCTAssertEqual(msg.bubbleText, "")
        XCTAssertEqual(msg.displayFiles.map(\.name), ["batch-3.png"])
    }

    func testBatchNames() {
        XCTAssertTrue(ChatMessage.isWriteBatchImage("batch.png"))
        XCTAssertTrue(ChatMessage.isWriteBatchImage("Batch.PNG"))
        XCTAssertTrue(ChatMessage.isWriteBatchImage("batch-12.png"))
        XCTAssertFalse(ChatMessage.isWriteBatchImage("viewport-2.png"))
        XCTAssertFalse(ChatMessage.isWriteBatchImage("batch-.png"))
        XCTAssertFalse(ChatMessage.isWriteBatchImage("batch-2.jpg"))
        XCTAssertFalse(ChatMessage.isWriteBatchImage("my-batch.png"))
    }

    func testANormalMessageThatMentionsStrokesStaysVisible() {
        let msg = ChatMessage(role: "user", content: "What are Agentic strokes?")
        XCTAssertFalse(msg.isWriteInkPrompt)
        XCTAssertEqual(msg.bubbleText, "What are Agentic strokes?")
    }
}
