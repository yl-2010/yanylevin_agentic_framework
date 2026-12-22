import PencilKit
import XCTest
@testable import WriteModel

/// Model changes the canvas needs: edit origins, page ops on reload, remote undo, and a cheap diff.
@MainActor
final class WriteCanvasFollowupTests: XCTestCase {
    private var dir: URL!

    override func setUp() {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("write-o3-\(UUID().uuidString)")
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: dir)
    }

    private func session(_ sync: FakeSync) -> WritePageSession {
        WritePageSession(pageId: "p1", cache: WriteTileCache(snapshot: sync.snapshot), sync: sync,
                         queue: WriteOpQueue(directory: dir), directory: dir)
    }

    func testCatchUpReportsByAndCallPerObject() async {
        let mine = WriteAcceptanceTests.stroke("01MINE0000000000000000000A", x: 10, y: 10)
        let sync = FakeSync(page: WriteAcceptanceTests.page(rev: 1), tiles: [WriteTile(key: WriteTileKey(tx: 0, ty: 0), rev: 1, objects: [mine])])
        let s = session(sync)
        var moved = mine
        moved.pts = mine.pts?.map { [$0[0] + 50, $0[1]] + $0.dropFirst(2) }
        moved.by = "agent:s1"
        let added = WriteAcceptanceTests.stroke("01AGENT000000000000000000A", x: 300, y: 300)
        sync.rev = 4
        sync.sinceResponse = WriteOpsSince(rev: 4, ops: [
            WriteJournalOp(rev: 2, call: "agent:s1:c1", by: "agent:s1", op: .put(moved)),
            WriteJournalOp(rev: 3, call: "agent:s1:c2", by: "agent:s1", op: .put(added)),
            WriteJournalOp(rev: 4, call: "agent:s1:c2", by: "agent:s1", op: .del("01GONE0000000000000000000A")),
        ])
        var seen: WriteChange?
        s.onChange = { seen = $0 }
        await s.catchUp()
        XCTAssertEqual(seen?.origins[mine.id], WriteEditOrigin(by: "agent:s1", call: "agent:s1:c1"))
        XCTAssertEqual(seen?.origins[added.id], WriteEditOrigin(by: "agent:s1", call: "agent:s1:c2"))
        XCTAssertEqual(seen?.origins["01GONE0000000000000000000A"]?.call, "agent:s1:c2")
        s.close()
    }

    func testReloadResponseKeepsBackground() async throws {
        let json = ##"{"rev": 50, "reload": true, "tiles": {"0_0": 50}, "background": "#102030"}"##
        let res = try JSONDecoder().decode(WriteOpsSince.self, from: Data(json.utf8))
        XCTAssertEqual(res.reload, true)
        XCTAssertEqual(res.pageSets.last?.background?.hex, "#102030")

        let sync = FakeSync(page: WriteAcceptanceTests.page(rev: 1))
        let s = session(sync)
        var seen: WriteChange?
        s.onChange = { seen = $0 }
        sync.rev = 50
        sync.sinceResponse = res
        await s.catchUp()
        XCTAssertEqual(seen?.reloaded, true)
        XCTAssertEqual(seen?.background, "#102030")
        XCTAssertEqual(s.cache.page.background?.hex, "#102030")
        s.close()
    }

    func testUndoRemoteUndoesThatCallAndCatchesUp() async throws {
        let sync = FakeSync(page: WriteAcceptanceTests.page(rev: 1))
        let s = session(sync)
        let result = try await s.undoRemote(call: "agent:s1:c1")
        XCTAssertEqual(sync.undone, ["agent:s1:c1"])
        XCTAssertEqual(result.undid, "agent:s1:c1")
        XCTAssertEqual(s.rev, sync.rev)
        XCTAssertFalse(s.canRedo)
        s.close()
    }

    func testDiffSkipsStrokesWhosePrintIsUnchanged() throws {
        let a = WriteAcceptanceTests.stroke("01A00000000000000000000000", x: 10, y: 10, seed: 1)
        let b = WriteAcceptanceTests.stroke("01B00000000000000000000000", x: 90, y: 10, seed: 2, t0: "2026-12-01T02:12:04.120Z")
        var (drawing, table) = WriteDrawingConverter.drawing(from: [a, b])

        XCTAssertTrue(WriteDrawingConverter.diff(drawing, table: &table).isEmpty)

        // A stored copy that disagrees with the stroke is left alone while the print
        // matches, which shows the diff never converted that stroke's points.
        let key = try XCTUnwrap(table.key(for: a.id))
        var stale = a
        stale.pts = [[0, 0, 1]]
        table.set(key, stale, stroke: drawing.strokes[0])
        XCTAssertTrue(WriteDrawingConverter.diff(drawing, table: &table).isEmpty)

        // Without a print the diff converts and reports it, as before.
        table.set(key, stale)
        XCTAssertEqual(WriteDrawingConverter.diff(drawing, table: &table).changed.map(\.id), [a.id])

        // A lasso move changes the transform, so the print differs.
        var strokes = drawing.strokes
        strokes[1].transform = CGAffineTransform(translationX: 40, y: 0)
        drawing = PKDrawing(strokes: strokes)
        let moved = WriteDrawingConverter.diff(drawing, table: &table)
        XCTAssertEqual(moved.changed.map(\.id), [b.id])
        XCTAssertEqual(try XCTUnwrap(moved.changed.first?.pts?.first?.first), try XCTUnwrap(b.pts?.first?.first) + 40, accuracy: 0.01)
        XCTAssertTrue(WriteDrawingConverter.diff(drawing, table: &table).isEmpty)
    }

    func testTableKeysFollowIdsAndReprint() {
        let a = WriteAcceptanceTests.stroke("01A00000000000000000000000", x: 10, y: 10, seed: 1)
        let (drawing, start) = WriteDrawingConverter.drawing(from: [a])
        var table = start
        let key = WriteStrokeKey(drawing.strokes[0])
        XCTAssertEqual(table.key(for: a.id), key)

        let shifted = drawing.transformed(using: CGAffineTransform(translationX: 100, y: 0))
        XCTAssertFalse(table.isUnchanged(shifted.strokes[0], key: key))
        table.reprint(shifted)
        XCTAssertTrue(table.isUnchanged(shifted.strokes[0], key: key))

        table.remove(id: a.id)
        XCTAssertNil(table.key(for: a.id))
        XCTAssertNil(table.objects[a.id])
    }
}
