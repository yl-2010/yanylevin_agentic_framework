import CoreGraphics
import Foundation
import XCTest
@testable import WriteCanvas

/// UIScrollView's pinch as UIKit runs it: the canvas point under the fingers is
/// taken once at the start, and every frame the offset is set from it again.
/// After each frame the canvas grows the way `WriteCanvasHostView` does.
private struct PinchModel {
    let viewport = CGSize(width: 1376, height: 1032)
    var zoom: CGFloat = 1
    var offset: CGPoint
    var origin: CGPoint
    var extent: CGSize

    init() {
        let layout = WriteCanvasGeometry.initialLayout(pageBounds: CGRect(x: 0, y: 0, width: 960, height: 680), viewport: viewport)
        origin = layout.origin
        extent = layout.extent
        let home = WriteCanvasGeometry.canvasPoint(page: CGPoint(x: -40, y: -60), origin: origin)
        offset = home
    }

    func page(atView p: CGPoint) -> CGPoint {
        WriteCanvasGeometry.pagePoint(canvas: CGPoint(x: (p.x + offset.x) / zoom, y: (p.y + offset.y) / zoom), origin: origin)
    }

    var growing = false

    /// One growth pass. Setting the content size clamps an overscrolled
    /// offset to zero and UIKit calls `scrollViewDidScroll` right then, with
    /// the content shifted and the offset not yet fixed.
    mutating func grow(zooming: Bool, guarded: Bool = true) {
        if guarded, growing { return }
        growing = true
        defer { growing = false }
        let visible = CGRect(x: offset.x / zoom, y: offset.y / zoom, width: viewport.width / zoom, height: viewport.height / zoom)
        let margin = WriteCanvasGeometry.margin(viewport: viewport, zoom: zoom)
        let g = WriteCanvasGeometry.growth(visible: visible, extent: extent, margin: margin, zooming: zooming)
        guard !g.isEmpty else { return }
        extent.width += g.left + g.right
        extent.height += g.top + g.bottom
        origin.x -= g.left
        origin.y -= g.top
        let before = offset
        if offset.x < 0 || offset.y < 0 {
            offset = CGPoint(x: max(offset.x, 0), y: max(offset.y, 0))
            grow(zooming: zooming, guarded: guarded)
        }
        offset = WriteCanvasGeometry.offset(before, after: g, zoom: zoom)
    }

    /// Pinches from the current zoom to `to` around `centroid` in `frames` steps.
    /// `holdGrowthWhileZooming` false is the old behavior.
    mutating func pinch(to: CGFloat, centroid: CGPoint, frames: Int = 30, holdGrowthWhileZooming: Bool) {
        let start = zoom
        let anchor = CGPoint(x: (centroid.x + offset.x) / zoom, y: (centroid.y + offset.y) / zoom)
        for i in 1...frames {
            zoom = start * pow(to / start, CGFloat(i) / CGFloat(frames))
            offset = CGPoint(x: anchor.x * zoom - centroid.x, y: anchor.y * zoom - centroid.y)
            grow(zooming: holdGrowthWhileZooming)
        }
        grow(zooming: false)
    }
}

final class WriteZoomTests: XCTestCase {
    private func distance(_ a: CGPoint, _ b: CGPoint) -> CGFloat { hypot(a.x - b.x, a.y - b.y) }

    // MARK: Pinch and growth

    func testPinchOutKeepsThePagePointUnderTheFingers() {
        var m = PinchModel()
        let centroid = CGPoint(x: 688, y: 516)
        let before = m.page(atView: centroid)
        m.pinch(to: 0.25, centroid: centroid, holdGrowthWhileZooming: true)
        XCTAssertEqual(m.zoom, 0.25, accuracy: 0.0001)
        XCTAssertLessThan(distance(m.page(atView: centroid), before), 0.5)
        XCTAssertLessThan(m.origin.x, PinchModel().origin.x, "it still grew left, once the pinch ended")
    }

    func testOldGrowthDuringAPinchTeleportsThePage() {
        var m = PinchModel()
        let centroid = CGPoint(x: 688, y: 516)
        let before = m.page(atView: centroid)
        m.pinch(to: 0.25, centroid: centroid, holdGrowthWhileZooming: false)
        XCTAssertGreaterThan(distance(m.page(atView: centroid), before), m.viewport.width * 4,
                             "growing left and top under UIKit's pinch anchor moves the page screens away")
    }

    func testPinchInAndOutNearTheTopLeftCornerNeverDrifts() {
        var m = PinchModel()
        for (zoom, centroid) in [(0.4, CGPoint(x: 40, y: 60)), (3, CGPoint(x: 100, y: 900)), (0.25, CGPoint(x: 1300, y: 40)), (1, CGPoint(x: 688, y: 516))] {
            let before = m.page(atView: centroid)
            m.pinch(to: CGFloat(zoom), centroid: centroid, holdGrowthWhileZooming: true)
            XCTAssertLessThan(distance(m.page(atView: centroid), before), 0.5, "zoom \(zoom) at \(centroid)")
        }
    }

    func testGrowthAfterAnOverscrolledPinchShiftsThePageOnce() {
        for guarded in [true, false] {
            var m = PinchModel()
            m.zoom = 0.31
            m.offset = CGPoint(x: -33, y: -29.5)
            let center = CGPoint(x: 688, y: 516)
            let before = m.page(atView: center)
            m.grow(zooming: false, guarded: guarded)
            let moved = distance(m.page(atView: center), before)
            if guarded {
                XCTAssertLessThan(moved, 0.5)
            } else {
                XCTAssertGreaterThan(moved, 3000, "a nested pass grows a second time and the page lands a margin away")
            }
        }
    }

    func testGrowingLeftAndTopKeepsEveryPagePointOnScreen() {
        var m = PinchModel()
        m.offset = CGPoint(x: 10, y: 10)
        let probes = [CGPoint(x: 0, y: 0), CGPoint(x: 688, y: 516), CGPoint(x: 1376, y: 1032)]
        let before = probes.map(m.page(atView:))
        m.grow(zooming: false)
        XCTAssertGreaterThan(m.offset.x, 10)
        for (p, b) in zip(probes, before) { XCTAssertLessThan(distance(m.page(atView: p), b), 0.001) }
    }

    func testZoomingHoldsAllGrowth() {
        let extent = CGSize(width: 3000, height: 2400)
        let margin = CGSize(width: 512, height: 512)
        let corner = CGRect(x: 0, y: 0, width: 3000, height: 2400)
        let held = WriteCanvasGeometry.growth(visible: corner, extent: extent, margin: margin, zooming: true)
        XCTAssertTrue(held.isEmpty)
        let free = WriteCanvasGeometry.growth(visible: corner, extent: extent, margin: margin, zooming: false)
        XCTAssertEqual(free, WriteCanvasGrowth(left: 512, top: 512, right: 512, bottom: 512))
    }

    func testOffsetAfterGrowthScalesWithZoom() {
        let o = WriteCanvasGeometry.offset(CGPoint(x: 5, y: 7), after: WriteCanvasGrowth(left: 256, top: 512), zoom: 0.5)
        XCTAssertEqual(o, CGPoint(x: 133, y: 263))
        XCTAssertEqual(WriteCanvasGeometry.offset(CGPoint(x: 5, y: 7), after: WriteCanvasGrowth(right: 256), zoom: 2), CGPoint(x: 5, y: 7))
    }

    // MARK: Empty viewport

    func testViewportIsEmptyOnlyWhenNoContentReachesIt() {
        let view = CGRect(x: 2000, y: 2000, width: 1376, height: 1032)
        let ink = CGRect(x: 0, y: 0, width: 960, height: 680)
        XCTAssertTrue(WriteViewportContent.isEmpty(visible: view, content: [ink]))
        XCTAssertTrue(WriteViewportContent.isEmpty(visible: view, content: []))
        XCTAssertFalse(WriteViewportContent.isEmpty(visible: view, content: [ink, CGRect(x: 3300, y: 2900, width: 200, height: 200)]))
        XCTAssertFalse(WriteViewportContent.isEmpty(visible: view, content: [CGRect(x: 1990, y: 1990, width: 11, height: 11)]), "a corner just inside")
        XCTAssertFalse(WriteViewportContent.isEmpty(visible: view, content: [CGRect(x: 2500, y: 0, width: 0, height: 9000)]), "a vertical line through it")
        XCTAssertFalse(WriteViewportContent.isEmpty(visible: view, content: [CGRect(x: 1000, y: 1000, width: 5000, height: 5000)]), "content around the whole view")
        XCTAssertTrue(WriteViewportContent.isEmpty(visible: .null, content: [ink]))
    }

    func testContentRectsCoverInkTextImagesAndPDFs() {
        var stroke = WriteObject(id: "s", type: .stroke)
        stroke.bbox = [10, 20, 110, 220]
        XCTAssertEqual(WriteViewportContent.rect(of: stroke), CGRect(x: 10, y: 20, width: 100, height: 200))

        var text = WriteObject(id: "t", type: .text)
        text.x = 5; text.y = 6; text.w = 100; text.h = 40
        XCTAssertEqual(WriteViewportContent.rect(of: text), CGRect(x: 5, y: 6, width: 100, height: 40))

        var pdf = WriteObject(id: "p", type: .pdf)
        pdf.x = 0; pdf.y = 0; pdf.w = 560; pdf.h = 300
        XCTAssertEqual(WriteViewportContent.rect(of: pdf), CGRect(x: 0, y: 0, width: 560, height: 300))

        var gone = stroke
        gone.deleted = true
        XCTAssertNil(WriteViewportContent.rect(of: gone))

        var faded = stroke
        faded.faded = true
        XCTAssertNil(WriteViewportContent.rect(of: faded), "faded agentic ink is not drawn")

        XCTAssertNil(WriteViewportContent.rect(of: WriteObject(id: "x", type: .shape)))
        XCTAssertEqual(WriteViewportContent.bounds([CGRect(x: 0, y: 0, width: 10, height: 10), CGRect(x: 90, y: 40, width: 10, height: 10)]),
                       CGRect(x: 0, y: 0, width: 100, height: 50))
        XCTAssertNil(WriteViewportContent.bounds([]))
    }

    func testCacheVersionMovesWithEveryObjectChange() {
        let cache = WriteTileCache(snapshot: WritePageSnapshot(page: WritePage(schema: 1, id: "p", title: "P", rev: 1), tiles: []))
        let start = cache.version
        var o = WriteObject(id: "a", type: .stroke)
        o.bbox = [0, 0, 10, 10]
        _ = cache.apply([.put(o)])
        let added = cache.version
        XCTAssertGreaterThan(added, start)
        _ = cache.apply([.del("a")])
        XCTAssertGreaterThan(cache.version, added)
    }

    // MARK: Recenter

    func testRecenterFitsBigContentAndCentersIt() {
        let usable = CGRect(x: 0, y: 68, width: 1376, height: 860)
        let content = CGRect(x: -500, y: 0, width: 4000, height: 1000)
        let r = WriteViewportContent.recenter(content: content, usable: usable, zoom: 1, minZoom: 0.25, maxZoom: 6)
        XCTAssertEqual(r.zoom, (1376 - 64) / 4000, accuracy: 0.0001)
        XCTAssertEqual(r.center, CGPoint(x: 1500, y: 500))
    }

    func testRecenterComesBackToFullSizeFromAFarZoomOut() {
        let usable = CGRect(x: 0, y: 0, width: 1376, height: 1032)
        let small = CGRect(x: 0, y: 0, width: 960, height: 680)
        XCTAssertEqual(WriteViewportContent.recenter(content: small, usable: usable, zoom: 0.25, minZoom: 0.25, maxZoom: 6).zoom, 1)
        XCTAssertEqual(WriteViewportContent.recenter(content: small, usable: usable, zoom: 1.2, minZoom: 0.25, maxZoom: 6).zoom, 1.2, accuracy: 0.0001,
                       "it never zooms in past where Yan was")
        let dot = CGRect(x: 40, y: 40, width: 2, height: 2)
        XCTAssertEqual(WriteViewportContent.recenter(content: dot, usable: usable, zoom: 4, minZoom: 0.25, maxZoom: 6).zoom, 4)
        let huge = CGRect(x: 0, y: 0, width: 100_000, height: 100)
        XCTAssertEqual(WriteViewportContent.recenter(content: huge, usable: usable, zoom: 1, minZoom: 0.25, maxZoom: 6).zoom, 0.25, "clamped to the minimum")
    }

    func testRecenterOffsetPutsThePagePointAtTheTarget() {
        let origin = CGPoint(x: -2376, y: -1092)
        let at = CGPoint(x: 688, y: 498)
        for zoom in [0.25, 1, 2.5] as [CGFloat] {
            let offset = WriteViewportContent.offset(showing: CGPoint(x: 480, y: 340), at: at, origin: origin, zoom: zoom)
            let view = WriteCanvasGeometry.viewPoint(page: CGPoint(x: 480, y: 340), origin: origin, zoom: zoom, contentOffset: offset)
            XCTAssertEqual(view.x, at.x, accuracy: 0.0001)
            XCTAssertEqual(view.y, at.y, accuracy: 0.0001)
        }
    }

    func testRecenterAnimationStartsAndEndsExactlyAndNeverOvershoots() {
        let from = (zoom: CGFloat(0.25), center: CGPoint(x: 9000, y: -4000))
        let to = (zoom: CGFloat(1), center: CGPoint(x: 480, y: 340))
        let first = WriteViewportContent.step(from: from, to: to, t: 0)
        XCTAssertEqual(first.zoom, 0.25, accuracy: 0.0001)
        XCTAssertEqual(first.center, from.center)
        let last = WriteViewportContent.step(from: from, to: to, t: 1.3)
        XCTAssertEqual(last.zoom, 1, accuracy: 0.0001)
        XCTAssertEqual(last.center.x, 480, accuracy: 0.0001)
        var previous = first
        for i in 1...20 {
            let s = WriteViewportContent.step(from: from, to: to, t: CGFloat(i) / 20)
            XCTAssertGreaterThanOrEqual(s.zoom, previous.zoom)
            XCTAssertLessThanOrEqual(s.center.x, previous.center.x)
            XCTAssertGreaterThanOrEqual(s.center.y, previous.center.y)
            previous = s
        }
    }

    func testRecenterButtonStaysClearOfTheToolPicker() {
        let bounds = CGRect(x: 0, y: 0, width: 1376, height: 1032)
        let corner = WriteViewportContent.buttonCenter(bounds: bounds, topInset: 32, trailingInset: 0, picker: nil)
        XCTAssertEqual(corner, CGPoint(x: 1376 - 20 - 23, y: 32 + 22))
        XCTAssertGreaterThanOrEqual(corner.y - 23, 31, "clear of the status bar")

        let bottomCenter = CGRect(x: 320, y: 890, width: 730, height: 120)
        let stayed = WriteViewportContent.buttonCenter(bounds: bounds, topInset: 32, trailingInset: 0, picker: bottomCenter)
        XCTAssertEqual(stayed, corner, "a bottom dock stays out of the way")

        let inCorner = CGRect(x: 900, y: 20, width: 476, height: 80)
        let below = WriteViewportContent.buttonCenter(bounds: bounds, topInset: 32, trailingInset: 0, picker: inCorner)
        XCTAssertEqual(below.y, 100 + 20 + 23)
        let button = CGRect(x: below.x - 23, y: below.y - 23, width: 46, height: 46)
        XCTAssertFalse(button.intersects(inCorner))

        let trailingDock = CGRect(x: 1280, y: 200, width: 96, height: 620)
        let clear = WriteViewportContent.buttonCenter(bounds: bounds, topInset: 32, trailingInset: 0, picker: trailingDock)
        XCTAssertEqual(clear.y, corner.y)
        XCTAssertFalse(CGRect(x: clear.x - 23, y: clear.y - 23, width: 46, height: 46).intersects(trailingDock))
    }
}
