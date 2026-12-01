import CoreGraphics
import XCTest
@testable import WriteCanvas

#if canImport(UIKit)
import UIKit
#endif

final class WriteCanvasLogicTests: XCTestCase {
    // MARK: Pencil double tap

    func testSwitchEraserFromPenTogglesBackToPen() {
        var state = WriteToolState()
        XCTAssertEqual(state.handleTap(.switchEraser), .toolChanged)
        XCTAssertEqual(state.tool, .eraser)
        XCTAssertEqual(state.handleTap(.switchEraser), .toolChanged)
        XCTAssertEqual(state.tool, .pen)
    }

    func testSwitchEraserFromHighlighterAndAgenticReturnsToThatTool() {
        for tool: WriteTool in [.highlighter, .agentic] {
            var state = WriteToolState()
            state.select(tool)
            XCTAssertEqual(state.handleTap(.switchEraser), .toolChanged)
            XCTAssertEqual(state.tool, .eraser)
            XCTAssertEqual(state.handleTap(.switchEraser), .toolChanged)
            XCTAssertEqual(state.tool, tool)
        }
    }

    func testSwitchPreviousSwapsPenAndLassoBothWays() {
        var state = WriteToolState()
        state.select(.lasso)
        XCTAssertEqual(state.tool, .lasso)
        XCTAssertEqual(state.handleTap(.switchPrevious), .toolChanged)
        XCTAssertEqual(state.tool, .pen)
        XCTAssertEqual(state.handleTap(.switchPrevious), .toolChanged)
        XCTAssertEqual(state.tool, .lasso)
    }

    func testIgnoreAndRunSystemShortcutChangeNothing() {
        var state = WriteToolState()
        state.select(.lasso)
        let before = state
        XCTAssertEqual(state.handleTap(.ignore), .none)
        XCTAssertEqual(state.handleTap(.runSystemShortcut), .none)
        XCTAssertEqual(state, before)
    }

    func testShowPaletteActions() {
        var state = WriteToolState()
        state.select(.highlighter)
        let before = state
        XCTAssertEqual(state.handleTap(.showColorPalette), .showPalette(.colors))
        XCTAssertEqual(state.handleTap(.showInkAttributes), .showPalette(.widths))
        XCTAssertEqual(state.handleTap(.showContextualPalette), .showPalette(.all))
        XCTAssertEqual(state, before)
    }

    // MARK: Squeeze

    func testSqueezeBeforeEndChangesNothing() {
        var state = WriteToolState()
        state.select(.highlighter)
        let before = state
        XCTAssertEqual(state.handleSqueeze(.switchEraser, ended: false), .none)
        XCTAssertEqual(state.handleSqueeze(.switchPrevious, ended: false), .none)
        XCTAssertEqual(state.handleSqueeze(.showColorPalette, ended: false), .none)
        XCTAssertEqual(state, before)
    }

    func testSqueezeEndMatchesTap() {
        var highlighter = WriteToolState()
        highlighter.select(.highlighter)
        var lasso = WriteToolState()
        lasso.select(.lasso)
        var agentic = WriteToolState()
        agentic.select(.agentic)
        let starts = [WriteToolState(), highlighter, lasso, agentic]
        let actions: [WritePencilAction] = [
            .ignore, .switchEraser, .switchPrevious, .showColorPalette,
            .showInkAttributes, .showContextualPalette, .runSystemShortcut,
        ]
        for start in starts {
            for action in actions {
                var tapped = start
                var squeezed = start
                let tap = tapped.handleTap(action)
                let squeeze = squeezed.handleSqueeze(action, ended: true)
                XCTAssertEqual(squeeze, tap)
                XCTAssertEqual(squeezed, tapped)
            }
        }
    }

    // MARK: Eraser tap

    func testTapEraserFlipsModeAndSelectDoesNot() {
        var tapped = WriteToolState()
        XCTAssertEqual(tapped.eraserMode, .stroke)
        tapped.tap(.eraser)
        XCTAssertEqual(tapped.tool, .eraser)
        XCTAssertEqual(tapped.eraserMode, .stroke)
        tapped.tap(.eraser)
        XCTAssertEqual(tapped.eraserMode, .partial)
        XCTAssertEqual(tapped.tool, .eraser)
        tapped.tap(.eraser)
        XCTAssertEqual(tapped.eraserMode, .stroke)

        var selected = WriteToolState()
        selected.select(.eraser)
        XCTAssertEqual(selected.eraserMode, .stroke)
        selected.select(.eraser)
        XCTAssertEqual(selected.tool, .eraser)
        XCTAssertEqual(selected.eraserMode, .stroke)
        selected.tap(.eraser)
        XCTAssertEqual(selected.eraserMode, .partial)
        selected.select(.eraser)
        XCTAssertEqual(selected.eraserMode, .partial)
    }

    // MARK: Active preset

    func testActivePresetToolForEachTool() {
        var state = WriteToolState()
        XCTAssertEqual(state.activePresetTool, .pen)

        state.select(.highlighter)
        XCTAssertEqual(state.activePresetTool, .highlighter)
        state.select(.agentic)
        XCTAssertEqual(state.activePresetTool, .agentic)
        state.select(.lasso)
        XCTAssertEqual(state.activePresetTool, .pen)
        state.select(.text)
        XCTAssertEqual(state.activePresetTool, .pen)
        state.select(.pen)
        XCTAssertEqual(state.activePresetTool, .pen)

        var fromPen = WriteToolState()
        fromPen.select(.eraser)
        XCTAssertEqual(fromPen.activePresetTool, .pen)

        var fromHighlighter = WriteToolState()
        fromHighlighter.select(.highlighter)
        fromHighlighter.select(.eraser)
        XCTAssertEqual(fromHighlighter.tool, .eraser)
        XCTAssertEqual(fromHighlighter.activePresetTool, .highlighter)

        var fromAgentic = WriteToolState()
        fromAgentic.select(.agentic)
        fromAgentic.select(.eraser)
        XCTAssertEqual(fromAgentic.activePresetTool, .agentic)

        var fromLasso = WriteToolState()
        fromLasso.select(.lasso)
        fromLasso.select(.eraser)
        XCTAssertEqual(fromLasso.activePresetTool, .pen)

        var fromText = WriteToolState()
        fromText.select(.text)
        fromText.select(.eraser)
        XCTAssertEqual(fromText.activePresetTool, .pen)
    }

    // MARK: UIKit mapping

    #if canImport(UIKit)
    func testUIPencilPreferredActionMapping() {
        XCTAssertEqual(WritePencilAction(UIPencilPreferredAction.ignore), .ignore)
        XCTAssertEqual(WritePencilAction(UIPencilPreferredAction.switchEraser), .switchEraser)
        XCTAssertEqual(WritePencilAction(UIPencilPreferredAction.switchPrevious), .switchPrevious)
        XCTAssertEqual(WritePencilAction(UIPencilPreferredAction.showColorPalette), .showColorPalette)
        XCTAssertEqual(WritePencilAction(UIPencilPreferredAction.showInkAttributes), .showInkAttributes)
        XCTAssertEqual(WritePencilAction(UIPencilPreferredAction.showContextualPalette), .showContextualPalette)
        XCTAssertEqual(WritePencilAction(UIPencilPreferredAction.runSystemShortcut), .runSystemShortcut)
    }
    #endif

    // MARK: Palette placement

    func testPaletteFrameCentersAboveHoverAndFlipsNearTop() {
        let bounds = CGRect(x: 0, y: 0, width: 400, height: 800)
        let size = CGSize(width: 100, height: 80)
        let margin: CGFloat = 12
        let gap: CGFloat = 16

        let above = WritePalettePlacement.frame(
            size: size, hover: CGPoint(x: 200, y: 400), lastPencil: CGPoint(x: 10, y: 10),
            capsuleTop: CGPoint(x: 1, y: 1), in: bounds, margin: margin, gap: gap)
        XCTAssertEqual(above, CGRect(x: 150, y: 304, width: 100, height: 80))
        XCTAssertEqual(above.midX, 200)
        XCTAssertEqual(above.maxY, 400 - gap)
        assertInside(above, bounds: bounds, margin: margin)

        let flipped = WritePalettePlacement.frame(
            size: size, hover: CGPoint(x: 200, y: 20), lastPencil: nil,
            capsuleTop: CGPoint(x: 1, y: 1), in: bounds, margin: margin, gap: gap)
        XCTAssertEqual(flipped, CGRect(x: 150, y: 36, width: 100, height: 80))
        XCTAssertEqual(flipped.minY, 20 + gap)
        assertInside(flipped, bounds: bounds, margin: margin)
    }

    func testPaletteFrameClampsNearLeftRightAndBottom() {
        let bounds = CGRect(x: 0, y: 0, width: 400, height: 800)
        let size = CGSize(width: 100, height: 80)
        let margin: CGFloat = 12
        let gap: CGFloat = 16
        let safe = bounds.insetBy(dx: margin, dy: margin)

        let left = WritePalettePlacement.frame(
            size: size, hover: CGPoint(x: 5, y: 400), lastPencil: nil,
            capsuleTop: .zero, in: bounds, margin: margin, gap: gap)
        XCTAssertEqual(left.minX, safe.minX)
        XCTAssertEqual(left, CGRect(x: 12, y: 304, width: 100, height: 80))
        assertInside(left, bounds: bounds, margin: margin)

        let right = WritePalettePlacement.frame(
            size: size, hover: CGPoint(x: 395, y: 400), lastPencil: nil,
            capsuleTop: .zero, in: bounds, margin: margin, gap: gap)
        XCTAssertEqual(right.maxX, safe.maxX)
        XCTAssertEqual(right, CGRect(x: 288, y: 304, width: 100, height: 80))
        assertInside(right, bounds: bounds, margin: margin)

        // Gap is smaller than this margin, so a point near the bottom would
        // place the palette past the inset. It is pulled back inside.
        let bottomMargin: CGFloat = 40
        let bottom = WritePalettePlacement.frame(
            size: size, hover: CGPoint(x: 200, y: 790), lastPencil: nil,
            capsuleTop: .zero, in: bounds, margin: bottomMargin, gap: gap)
        let bottomSafe = bounds.insetBy(dx: bottomMargin, dy: bottomMargin)
        XCTAssertEqual(bottom.maxY, bottomSafe.maxY)
        XCTAssertEqual(bottom, CGRect(x: 150, y: 680, width: 100, height: 80))
        assertInside(bottom, bounds: bounds, margin: bottomMargin)
    }

    func testPaletteFrameUsesLastPencilThenCapsuleTop() {
        let bounds = CGRect(x: 0, y: 0, width: 400, height: 800)
        let size = CGSize(width: 100, height: 80)
        let margin: CGFloat = 12
        let gap: CGFloat = 16

        let fromPencil = WritePalettePlacement.frame(
            size: size, hover: nil, lastPencil: CGPoint(x: 200, y: 400),
            capsuleTop: CGPoint(x: 20, y: 700), in: bounds, margin: margin, gap: gap)
        XCTAssertEqual(fromPencil, CGRect(x: 150, y: 304, width: 100, height: 80))
        XCTAssertEqual(fromPencil.midX, 200)
        XCTAssertEqual(fromPencil.maxY, 400 - gap)
        assertInside(fromPencil, bounds: bounds, margin: margin)

        let fromCapsule = WritePalettePlacement.frame(
            size: size, hover: nil, lastPencil: nil,
            capsuleTop: CGPoint(x: 200, y: 500), in: bounds, margin: margin, gap: gap)
        XCTAssertEqual(fromCapsule, CGRect(x: 150, y: 404, width: 100, height: 80))
        XCTAssertEqual(fromCapsule.midX, 200)
        XCTAssertEqual(fromCapsule.maxY, 500 - gap)
        assertInside(fromCapsule, bounds: bounds, margin: margin)
    }

    // MARK: Canvas geometry

    func testInitialLayout() {
        let open = WriteCanvasGeometry.initialLayout(pageBounds: nil, viewport: CGSize(width: 1000, height: 800))
        XCTAssertEqual(open.origin, CGPoint(x: -1000, y: -800))
        XCTAssertEqual(open.extent, CGSize(width: 3000, height: 2400))

        let page = CGRect(x: 100, y: 200, width: 500, height: 700)
        let laid = WriteCanvasGeometry.initialLayout(pageBounds: page, viewport: CGSize(width: 1000, height: 800))
        XCTAssertEqual(laid.origin, CGPoint(x: -900, y: -600))
        XCTAssertEqual(laid.extent, CGSize(width: 3000, height: 2400))

        let fixed = WriteCanvasGeometry.initialLayout(
            pageBounds: page, viewport: CGSize(width: 1000, height: 800), fixed: true)
        XCTAssertEqual(fixed.origin, CGPoint(x: -50_000, y: -50_000))
        XCTAssertEqual(fixed.extent, CGSize(width: 100_000, height: 100_000))
        XCTAssertEqual(fixed.origin.x + fixed.extent.width / 2, 0)
        XCTAssertEqual(fixed.origin.y + fixed.extent.height / 2, 0)
    }

    func testGrowthOnlyAtTheNearEdge() {
        let extent = CGSize(width: 3000, height: 2400)
        let margin = CGSize(width: 256, height: 256)
        let middle = WriteCanvasGeometry.growth(
            visible: CGRect(x: 1000, y: 800, width: 400, height: 300), extent: extent, margin: margin)
        XCTAssertTrue(middle.isEmpty)
        XCTAssertEqual(middle, WriteCanvasGrowth())

        let left = WriteCanvasGeometry.growth(
            visible: CGRect(x: 0, y: 800, width: 400, height: 300), extent: extent, margin: margin)
        XCTAssertEqual(left, WriteCanvasGrowth(left: 256))

        let top = WriteCanvasGeometry.growth(
            visible: CGRect(x: 1000, y: 0, width: 400, height: 300), extent: extent, margin: margin)
        XCTAssertEqual(top, WriteCanvasGrowth(top: 256))

        let right = WriteCanvasGeometry.growth(
            visible: CGRect(x: 2700, y: 800, width: 200, height: 300), extent: extent, margin: margin)
        XCTAssertEqual(right, WriteCanvasGrowth(right: 256))

        let bottom = WriteCanvasGeometry.growth(
            visible: CGRect(x: 1000, y: 2200, width: 400, height: 150), extent: extent, margin: margin)
        XCTAssertEqual(bottom, WriteCanvasGrowth(bottom: 256))
    }

    func testMarginRoundsUpTo256AndGrowsAtLowZoom() {
        let viewport = CGSize(width: 1000, height: 800)
        let normal = WriteCanvasGeometry.margin(viewport: viewport, zoom: 1)
        XCTAssertEqual(normal, CGSize(width: 1024, height: 1024))
        let low = WriteCanvasGeometry.margin(viewport: viewport, zoom: 0.5)
        XCTAssertEqual(low, CGSize(width: 2048, height: 1792))
        XCTAssertGreaterThan(low.width, normal.width)
        XCTAssertGreaterThan(low.height, normal.height)
        for side in [normal.width, normal.height, low.width, low.height] {
            XCTAssertEqual(side.truncatingRemainder(dividingBy: 256), 0)
        }
        XCTAssertEqual(
            WriteCanvasGeometry.margin(viewport: CGSize(width: 256, height: 257), zoom: 1),
            CGSize(width: 256, height: 512))
    }

    func testPointConversionsRoundTrip() {
        let origin = CGPoint(x: -1000, y: -800)
        let canvas = CGPoint(x: 50, y: 60)
        let page = WriteCanvasGeometry.pagePoint(canvas: canvas, origin: origin)
        XCTAssertEqual(page, CGPoint(x: -950, y: -740))
        XCTAssertEqual(WriteCanvasGeometry.canvasPoint(page: page, origin: origin), canvas)

        let other = CGPoint(x: 25, y: -10)
        XCTAssertEqual(
            WriteCanvasGeometry.pagePoint(canvas: WriteCanvasGeometry.canvasPoint(page: other, origin: origin), origin: origin),
            other)

        let zoom: CGFloat = 2
        let offset = CGPoint(x: 10, y: 20)
        let view = WriteCanvasGeometry.viewPoint(page: page, origin: origin, zoom: zoom, contentOffset: offset)
        XCTAssertEqual(view, CGPoint(x: 90, y: 100))
        let backCanvas = CGPoint(x: (view.x + offset.x) / zoom, y: (view.y + offset.y) / zoom)
        XCTAssertEqual(backCanvas, canvas)
        XCTAssertEqual(WriteCanvasGeometry.pagePoint(canvas: backCanvas, origin: origin), page)
    }

    func testBBoxRectRoundTrip() throws {
        let bbox: [Double] = [10, 20, 40, 70]
        let rect = WriteCanvasGeometry.rect(bbox)
        XCTAssertEqual(rect, CGRect(x: 10, y: 20, width: 30, height: 50))
        XCTAssertEqual(WriteCanvasGeometry.bbox(try XCTUnwrap(rect)), bbox)

        let original = CGRect(x: -5, y: 3, width: 8, height: 2)
        XCTAssertEqual(WriteCanvasGeometry.rect(WriteCanvasGeometry.bbox(original)), original)
        XCTAssertNil(WriteCanvasGeometry.rect(nil))
    }

    // MARK: Edge chip

    func testEdgeChipNilOnScreenAndOneEdgeOffScreen() throws {
        let bounds = CGRect(x: 0, y: 0, width: 400, height: 800)
        let inset: CGFloat = 36
        XCTAssertNil(WriteEdgeChipPlacement.place(target: CGPoint(x: 200, y: 400), in: bounds, inset: inset))

        let inner = bounds.insetBy(dx: inset, dy: inset)
        let cases: [(CGPoint, WriteEdge, CGPoint)] = [
            (CGPoint(x: -40, y: 400), .leading, CGPoint(x: 36, y: 400)),
            (CGPoint(x: 500, y: 300), .trailing, CGPoint(x: 364, y: 300)),
            (CGPoint(x: 200, y: -20), .top, CGPoint(x: 200, y: 36)),
            (CGPoint(x: 180, y: 900), .bottom, CGPoint(x: 180, y: 764)),
        ]
        for (target, edge, center) in cases {
            let placed = try XCTUnwrap(WriteEdgeChipPlacement.place(target: target, in: bounds, inset: inset))
            XCTAssertEqual(placed.edge, edge)
            XCTAssertEqual(placed.center, center)
            XCTAssertGreaterThanOrEqual(placed.center.x, inner.minX)
            XCTAssertLessThanOrEqual(placed.center.x, inner.maxX)
            XCTAssertGreaterThanOrEqual(placed.center.y, inner.minY)
            XCTAssertLessThanOrEqual(placed.center.y, inner.maxY)
        }
    }

    // MARK: Agentic tracker

    func testAgenticTrackerBatchAddRemoveAndClose() throws {
        var tracker = WriteAgenticTracker()
        XCTAssertFalse(tracker.isOpen)

        var made = 0
        let first = tracker.batchForNewStroke { made += 1; return "batch-1" }
        let again = tracker.batchForNewStroke { made += 1; return "batch-2" }
        XCTAssertEqual(first, "batch-1")
        XCTAssertEqual(again, "batch-1")
        XCTAssertEqual(made, 1)
        XCTAssertEqual(tracker.batch, "batch-1")
        XCTAssertFalse(tracker.isOpen)

        let firstBox = CGRect(x: 0, y: 0, width: 10, height: 10)
        let secondBox = CGRect(x: 8, y: 20, width: 5, height: 6)
        tracker.add(strokeId: "s1", bbox: firstBox)
        XCTAssertTrue(tracker.isOpen)
        XCTAssertEqual(tracker.bounds, firstBox)
        tracker.add(strokeId: "s2", bbox: secondBox)
        tracker.add(strokeId: "s1", bbox: CGRect(x: -100, y: -100, width: 400, height: 400))
        XCTAssertEqual(tracker.strokeIds, ["s1", "s2"])
        XCTAssertEqual(tracker.bounds, firstBox.union(secondBox))

        tracker.remove(strokeId: "s1")
        XCTAssertEqual(tracker.strokeIds, ["s2"])
        XCTAssertTrue(tracker.isOpen)
        tracker.remove(strokeId: "s2")
        XCTAssertEqual(tracker.strokeIds, [])
        XCTAssertFalse(tracker.isOpen)
        XCTAssertEqual(tracker.batch, "batch-1")

        XCTAssertNil(tracker.close())
        XCTAssertNil(tracker.batch)
        XCTAssertEqual(tracker.strokeIds, [])
        XCTAssertFalse(tracker.isOpen)

        var open = WriteAgenticTracker()
        XCTAssertEqual(open.batchForNewStroke { "batch-9" }, "batch-9")
        open.add(strokeId: "a", bbox: firstBox)
        open.add(strokeId: "b", bbox: secondBox)
        let closed = try XCTUnwrap(open.close())
        XCTAssertEqual(closed.batch, "batch-9")
        XCTAssertEqual(closed.strokeIds, ["a", "b"])
        XCTAssertEqual(closed.bounds, firstBox.union(secondBox))
        XCTAssertNil(open.batch)
        XCTAssertEqual(open.strokeIds, [])
        XCTAssertEqual(open.bounds, .null)
        XCTAssertFalse(open.isOpen)
        XCTAssertNil(open.close())
    }

    // MARK: Partial erase

    func testKeptRuns() {
        XCTAssertEqual(WriteStrokeSplit.keptRuns(count: 5) { _ in true }, [0..<5])

        let split = WriteStrokeSplit.keptRuns(count: 7) { $0 != 3 }
        XCTAssertEqual(split, [0..<3, 4..<7])

        let dropped = WriteStrokeSplit.keptRuns(count: 7, minPoints: 3) { $0 != 2 }
        XCTAssertEqual(dropped, [3..<7])

        XCTAssertEqual(WriteStrokeSplit.keptRuns(count: 5) { _ in false }, [])
    }

    // MARK: Agent edit ghost

    func testNeedsGhost() {
        let old = stroke()
        let moved = stroke(pts: [[9, 9], [12, 4]])
        XCTAssertTrue(WriteAgentEditCheck.needsGhost(old: old, new: moved, author: "agent"))
        XCTAssertTrue(WriteAgentEditCheck.needsGhost(old: old, new: nil, author: "agent"))
        XCTAssertTrue(WriteAgentEditCheck.needsGhost(old: old, new: stroke(deleted: true), author: "agent"))

        XCTAssertFalse(WriteAgentEditCheck.needsGhost(old: old, new: moved, author: "ipad"))
        XCTAssertFalse(WriteAgentEditCheck.needsGhost(old: old, new: nil, author: "ipad"))
        XCTAssertFalse(WriteAgentEditCheck.needsGhost(old: stroke(by: "agent"), new: moved, author: "agent"))
        XCTAssertFalse(WriteAgentEditCheck.needsGhost(old: old, new: stroke(), author: "agent"))
        XCTAssertFalse(WriteAgentEditCheck.needsGhost(old: nil, new: moved, author: "agent"))

        var text = WriteObject(id: "t1", type: .text)
        text.by = WriteAuthor.iPad
        XCTAssertFalse(WriteAgentEditCheck.needsGhost(old: text, new: nil, author: "agent"))
    }

    // MARK: Helpers

    private func stroke(
        id: String = "s1",
        by: String? = WriteAuthor.iPad,
        pts: [[Double]] = [[0, 0], [4, 2]],
        deleted: Bool = false
    ) -> WriteObject {
        var object = WriteObject(id: id, type: .stroke)
        object.by = by
        object.pts = pts
        if deleted { object.deleted = true }
        return object
    }

    private func assertInside(
        _ frame: CGRect, bounds: CGRect, margin: CGFloat,
        file: StaticString = #filePath, line: UInt = #line
    ) {
        let safe = bounds.insetBy(dx: margin, dy: margin)
        XCTAssertGreaterThanOrEqual(frame.minX, safe.minX, file: file, line: line)
        XCTAssertGreaterThanOrEqual(frame.minY, safe.minY, file: file, line: line)
        XCTAssertLessThanOrEqual(frame.maxX, safe.maxX, file: file, line: line)
        XCTAssertLessThanOrEqual(frame.maxY, safe.maxY, file: file, line: line)
    }
}
