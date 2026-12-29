import SwiftUI
import XCTest
@testable import YanLevin

@MainActor
final class KeyboardTests: XCTestCase {
    /// After a turn to portrait, the keyboard's end frame is where the landscape screen
    /// ended. SwiftUI keeps the room below it free, and the chat has to ignore that.
    func testAHideThatEndsAboveTheBottomLeavesTheInset() throws {
        let screen = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first).screen
        let up = CGRect(x: 0, y: screen.bounds.maxY - 344, width: screen.bounds.width, height: 344)
        let down = up.offsetBy(dx: 0, dy: 344)
        let turned = CGRect(x: 0, y: up.minY, width: screen.bounds.height, height: 0)
        func post(_ name: Notification.Name, _ end: CGRect) {
            NotificationCenter.default.post(name: name, object: screen, userInfo: [UIResponder.keyboardFrameEndUserInfoKey: end])
        }
        let leftover = YLLeftoverKeyboard.shared
        post(UIResponder.keyboardWillHideNotification, down)
        XCTAssertFalse(leftover.isLeft, "a normal hide")
        post(UIResponder.keyboardWillHideNotification, turned)
        post(UIResponder.keyboardDidHideNotification, turned)
        XCTAssertTrue(leftover.isLeft, "the hide after a rotation")
        post(UIResponder.keyboardWillShowNotification, up)
        XCTAssertFalse(leftover.isLeft, "the keys are back")
        post(UIResponder.keyboardWillHideNotification, up)
        post(UIResponder.keyboardDidHideNotification, down)
        XCTAssertFalse(leftover.isLeft, "it ended off the screen after all")
    }
}
