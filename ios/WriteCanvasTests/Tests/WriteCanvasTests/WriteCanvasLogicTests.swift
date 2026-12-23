import CoreGraphics
import Foundation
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
        tracker.add(strokeId: "s1", batch: "batch-1", bbox: firstBox)
        XCTAssertTrue(tracker.isOpen)
        XCTAssertEqual(tracker.bounds, firstBox)
        tracker.add(strokeId: "s2", batch: "batch-1", bbox: secondBox)
        tracker.add(strokeId: "s1", batch: "batch-1", bbox: CGRect(x: -100, y: -100, width: 400, height: 400))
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
        open.add(strokeId: "a", batch: "batch-9", bbox: firstBox)
        open.add(strokeId: "b", batch: "batch-9", bbox: secondBox)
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

    func testAgenticTrackerErasedStrokeLeavesTheBatchAndItsBounds() {
        var tracker = WriteAgenticTracker()
        _ = tracker.batchForNewStroke { "b" }
        let left = CGRect(x: 0, y: 0, width: 10, height: 10)
        let right = CGRect(x: 200, y: 0, width: 10, height: 10)
        tracker.add(strokeId: "l", batch: "b", bbox: left)
        tracker.add(strokeId: "r", batch: "b", bbox: right)
        tracker.add(strokeId: "old", batch: "asked-before", bbox: CGRect(x: 900, y: 900, width: 1, height: 1))
        tracker.add(strokeId: "plain", batch: nil, bbox: CGRect(x: 900, y: 900, width: 1, height: 1))
        XCTAssertEqual(tracker.strokeIds, ["l", "r"], "only strokes saved with this batch join it")

        tracker.remove(strokeId: "r")
        XCTAssertEqual(tracker.bounds, left, "the Ask box shrinks to what is left")

        tracker.add(strokeId: "r2", batch: "b", bbox: right)
        tracker.keep(only: ["r2", "unrelated"])
        XCTAssertEqual(tracker.strokeIds, ["r2"])
        XCTAssertEqual(tracker.bounds, right)
        tracker.keep(only: [])
        XCTAssertFalse(tracker.isOpen)
        XCTAssertEqual(tracker.bounds, .null)
    }

    func testAskButtonAnchorsOnTheFirstVisibleStroke() {
        func open(_ boxes: [(String, CGRect)]) -> WriteAgenticTracker {
            var tracker = WriteAgenticTracker()
            _ = tracker.batchForNewStroke { "b" }
            for (id, box) in boxes { tracker.add(strokeId: id, batch: "b", bbox: box) }
            return tracker
        }
        let first = CGRect(x: 100, y: 80, width: 40, height: 20)
        let later = CGRect(x: 40, y: 20, width: 30, height: 10)
        var tracker = open([("first", first), ("later", later)])
        let all: (String) -> Bool = { _ in true }
        let firstCorner = CGPoint(x: first.minX, y: first.minY)
        let laterCorner = CGPoint(x: later.minX, y: later.minY)

        XCTAssertEqual(tracker.anchor(drawOrder: ["first", "later"], isVisible: all), firstCorner)
        XCTAssertEqual(tracker.anchor(drawOrder: [], isVisible: all), firstCorner, "write order holds when the canvas has not listed ids yet")
        XCTAssertNotEqual(firstCorner, laterCorner)

        let faded: (String) -> Bool = { $0 != "first" }
        XCTAssertEqual(tracker.anchor(drawOrder: ["first", "later"], isVisible: faded), laterCorner, "a faded first stroke lets go of the button")
        XCTAssertEqual(tracker.anchor(drawOrder: [], isVisible: faded), laterCorner)

        tracker.remove(strokeId: "first")
        XCTAssertEqual(tracker.anchor(drawOrder: ["later"], isVisible: all), laterCorner, "an erased first stroke lets go of the button")

        let remainder = CGRect(x: 110, y: 84, width: 20, height: 12)
        let split = open([("later", later), ("remainder", remainder)])
        XCTAssertEqual(
            split.anchor(drawOrder: ["remainder", "later"], isVisible: all),
            CGPoint(x: remainder.minX, y: remainder.minY),
            "the visible run of the first stroke keeps the corner, not the stroke saved after it"
        )
        XCTAssertNil(split.anchor(drawOrder: ["remainder", "later"], isVisible: { _ in false }))
    }

    // MARK: Live trail

    /// A letter: `count` samples along a short arc starting at `origin`. A fast
    /// stroke arrives as a few far-apart coalesced batches, a slow one as many close ones.
    private func letter(at origin: CGPoint, count: Int, step: CGFloat) -> [CGPoint] {
        (0..<count).map { i in
            let t = CGFloat(i)
            return CGPoint(x: origin.x + t * step, y: origin.y + sin(t / 3) * 6)
        }
    }

    private func batches(_ points: [CGPoint], size: Int) -> [[CGPoint]] {
        stride(from: 0, to: points.count, by: size).map { Array(points[$0..<min($0 + size, points.count)]) }
    }

    /// Records strokes one after another, the way the sampler sees pen-down,
    /// moves, and pen-up, and returns what the trail held at each pen-up.
    private func record(_ strokes: [(touch: Int, points: [CGPoint], batch: Int)]) -> [[CGPoint]] {
        var trail = WriteLiveTrail()
        var out: [[CGPoint]] = []
        for s in strokes {
            let parts = batches(s.points, size: s.batch)
            trail.begin(touch: s.touch, points: parts[0])
            for part in parts.dropFirst() { XCTAssertTrue(trail.move(touch: s.touch, points: part)) }
            XCTAssertTrue(trail.end(touch: s.touch))
            out.append(trail.points)
        }
        return out
    }

    func testMultiStrokeTrailKeepsEachLetterToItself() {
        let slow = [
            letter(at: CGPoint(x: 100, y: 100), count: 60, step: 0.8),
            letter(at: CGPoint(x: 140, y: 100), count: 60, step: 0.8),
            letter(at: CGPoint(x: 180, y: 100), count: 60, step: 0.8),
        ]
        let fast = [
            letter(at: CGPoint(x: 100, y: 300), count: 10, step: 12),
            letter(at: CGPoint(x: 160, y: 300), count: 10, step: 12),
            letter(at: CGPoint(x: 220, y: 300), count: 10, step: 12),
            letter(at: CGPoint(x: 280, y: 300), count: 10, step: 12),
        ]
        let slowSeen = record(slow.enumerated().map { (touch: $0.offset + 1, points: $0.element, batch: 2) })
        XCTAssertEqual(slowSeen, slow, "slow strokes keep every sample, in order, and nothing else")
        let fastSeen = record(fast.enumerated().map { (touch: $0.offset + 10, points: $0.element, batch: 4) })
        XCTAssertEqual(fastSeen, fast, "fast strokes keep every sample, in order, and nothing else")

        let mixed = [slow[0], fast[1], slow[2], fast[3]]
        let mixedSeen = record(mixed.enumerated().map { (touch: $0.offset + 20, points: $0.element, batch: $0.offset.isMultiple(of: 2) ? 1 : 5) })
        XCTAssertEqual(mixedSeen, mixed)
    }

    func testSameTouchIdentityAcrossStrokesStillStartsFresh() {
        let a = letter(at: CGPoint(x: 0, y: 0), count: 20, step: 2)
        let b = letter(at: CGPoint(x: 30, y: 0), count: 20, step: 2)
        XCTAssertEqual(record([(7, a, 3), (7, b, 3)]), [a, b], "UIKit can reuse a touch object; pen-down still resets")
    }

    func testLateSamplesFromALiftedStrokeStayOut() {
        var trail = WriteLiveTrail()
        let a = letter(at: .zero, count: 10, step: 3)
        let b = letter(at: CGPoint(x: 50, y: 0), count: 10, step: 3)
        trail.begin(touch: 1, points: Array(a.prefix(5)))
        trail.move(touch: 1, points: Array(a.suffix(5)))
        trail.end(touch: 1)
        XCTAssertFalse(trail.move(touch: 1, points: [CGPoint(x: 999, y: 999)]), "a move after pen-up belongs to no stroke")
        XCTAssertFalse(trail.end(touch: 1))
        XCTAssertEqual(trail.points, a)

        trail.begin(touch: 2, points: Array(b.prefix(3)))
        XCTAssertFalse(trail.move(touch: 1, points: [CGPoint(x: 999, y: 999)]), "the previous letter's touch cannot reach the new one")
        XCTAssertFalse(trail.end(touch: 1))
        XCTAssertTrue(trail.isActive)
        trail.move(touch: 2, points: Array(b.dropFirst(3)))
        trail.end(touch: 2)
        XCTAssertEqual(trail.points, b)
        XCTAssertFalse(trail.isActive)
    }

    func testPenDownBeforeThePreviousPenUpReplacesTheOldStroke() {
        var trail = WriteLiveTrail()
        let a = letter(at: .zero, count: 8, step: 4)
        let b = letter(at: CGPoint(x: 60, y: 0), count: 8, step: 4)
        trail.begin(touch: 1, points: a)
        trail.begin(touch: 2, points: Array(b.prefix(4)))
        XCTAssertFalse(trail.end(touch: 1), "the old touch's pen-up arrives late and is ignored")
        trail.move(touch: 2, points: Array(b.suffix(4)))
        trail.end(touch: 2)
        XCTAssertEqual(trail.points, b)
    }

    func testTrailDropsRepeatsAndShiftsWithTheCanvas() {
        var trail = WriteLiveTrail()
        trail.begin(touch: 1, points: [CGPoint(x: 1, y: 1), CGPoint(x: 1.1, y: 1), CGPoint(x: 5, y: 1)])
        XCTAssertEqual(trail.points, [CGPoint(x: 1, y: 1), CGPoint(x: 5, y: 1)])
        trail.shift(dx: 10, dy: -1)
        XCTAssertEqual(trail.points, [CGPoint(x: 11, y: 0), CGPoint(x: 15, y: 0)])
        trail.clear()
        XCTAssertEqual(trail.points, [])
        XCTAssertFalse(trail.isActive)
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

final class WriteTextLinksTests: XCTestCase {
    private func shown(_ source: String) -> [String] {
        let parsed = WriteTextLinks(source)
        return [parsed.text] + parsed.links.flatMap { [(parsed.text as NSString).substring(with: $0.range), $0.url.absoluteString] }
    }

    // The same cases as write/text-links.test.mjs.
    func testLabelsBareAddressesAndPlainText() {
        XCTAssertEqual(shown("τ 👍 [the video](https://example.com/v?id=1) first."), ["τ 👍 the video first.", "the video", "https://example.com/v?id=1"])
        XCTAssertEqual(shown("Go www.example.com/a. now"), ["Go www.example.com/a. now", "www.example.com/a", "https://www.example.com/a"])
        XCTAssertEqual(
            shown("[Torque](https://example.com/Torque_(physics)) or [mail](mailto:you@example.com)"),
            ["Torque or mail", "Torque", "https://example.com/Torque_(physics)", "mail", "mailto:you@example.com"]
        )
        XCTAssertEqual(shown("x[1](t) = f[a](b)"), ["x[1](t) = f[a](b)"])
    }

    func testOtherSchemesStayText() {
        for bad in ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "tel:911", "mailto:", "/home"] {
            XCTAssertNil(WriteTextLinks.safeURL(bad), bad)
            XCTAssertEqual(shown("[tap](\(bad))"), ["[tap](\(bad))"])
        }
    }
}
