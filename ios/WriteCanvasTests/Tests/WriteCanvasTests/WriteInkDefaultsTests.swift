import XCTest
@testable import WriteCanvas

final class WriteInkDefaultsTests: XCTestCase {
    private func rgb(_ hex: UInt32) -> WriteRGB {
        WriteRGB(r: Double((hex >> 16) & 0xff) / 255, g: Double((hex >> 8) & 0xff) / 255, b: Double(hex & 0xff) / 255)
    }

    func testHSBRoundTrip() {
        for hex: UInt32 in [0xD9620B, 0x32245C, 0x0F766E, 0x808080, 0xFFFFFF] {
            let c = rgb(hex), hsb = c.hsb
            let back = WriteRGB(h: hsb.h, s: hsb.s, b: hsb.b)
            XCTAssertEqual(back.r, c.r, accuracy: 0.001)
            XCTAssertEqual(back.g, c.g, accuracy: 0.001)
            XCTAssertEqual(back.b, c.b, accuracy: 0.001)
        }
    }

    func testPenDarkensTheMainAccentToAAAOnWhite() {
        let accent = rgb(0xD9620B)
        let pen = WriteInkDefaults.pen(fromAccent: accent)
        XCTAssertGreaterThanOrEqual(pen.contrast(with: .white), 7)
        XCTAssertLessThan(pen.contrast(with: .white), 7.3, "stops as soon as it passes")
        XCTAssertEqual(pen.hsb.h, accent.hsb.h, accuracy: 0.005)
        XCTAssertEqual(pen.hsb.s, accent.hsb.s, accuracy: 0.005)
        XCTAssertLessThan(pen.hsb.b, accent.hsb.b)
    }

    func testPenKeepsAnAccentThatIsAlreadyDarkEnough() {
        let navy = rgb(0x1B2A4A)
        XCTAssertEqual(WriteInkDefaults.pen(fromAccent: navy), navy)
    }

    func testHighlighterLightensTheAgentAccentToASoftTint() {
        let accent = rgb(0x32245C)
        let hl = WriteInkDefaults.highlighter(fromAccent: accent)
        XCTAssertGreaterThanOrEqual(hl.luminance, 0.55)
        XCTAssertGreaterThanOrEqual(WriteRGB.black.contrast(with: hl), 12, "black ink stays legible underneath")
        XCTAssertEqual(hl.hsb.h, accent.hsb.h, accuracy: 0.005)
        XCTAssertEqual(hl.hsb.b, 1, accuracy: 0.001)
        XCTAssertGreaterThan(hl.hsb.s, 0.15, "still a tint, not gray")
        XCTAssertLessThan(hl.hsb.s, accent.hsb.s)
    }

    func testHighlighterWorksForOtherThemes() {
        for hex: UInt32 in [0xD9620B, 0x0F766E, 0xCBB6F0, 0x6B5B95] {
            let hl = WriteInkDefaults.highlighter(fromAccent: rgb(hex))
            XCTAssertGreaterThanOrEqual(hl.luminance, 0.55, String(hex, radix: 16))
        }
    }
}
