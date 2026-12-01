import CoreGraphics
import XCTest
@testable import WriteCanvas

final class WriteCanvasLogicTests: XCTestCase {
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
}
