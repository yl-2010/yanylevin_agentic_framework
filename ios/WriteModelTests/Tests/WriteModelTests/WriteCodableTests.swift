import XCTest
@testable import WriteModel
import Foundation

final class WriteCodableTests: XCTestCase {
    private static let pageJSON = """
    {
      "schema": 1,
      "id": "01JNK7Q8F3A2M6Y4C9D1E5B7H0",
      "title": "Torque problems",
      "created": "2026-12-01T02:11:04.120Z",
      "updated": "2026-12-01T02:40:10.000Z",
      "unit": "pt",
      "tile": 2048,
      "rev": 412,
      "bounds": [-120, -40, 1900, 2600],
      "home": [0, 0, 1],
      "background": "#fdfcf8",
      "tiles": ["0_0", "0_1"],
      "assets": {
        "01JNK7T0PDFPAGE00000000000": {
          "file": "assets/01JNK7T0.pdf",
          "kind": "pdf",
          "pages": 6,
          "name": "HW4.pdf"
        }
      },
      "agentic": [{
        "batch": "01JNK8B",
        "strokes": ["01JNK8A"],
        "bbox": [300, 400, 520, 470],
        "session": "c1b2",
        "created": "2026-12-01T02:41:00.000Z"
      }]
    }
    """

    private static let tileJSON = """
    {
      "tile": [-1, 2],
      "rev": 412,
      "objects": [
        {
          "id": "01JNK8A",
          "type": "stroke",
          "rev": 412,
          "by": "ipad",
          "updated": "2026-12-01T02:40:10.000Z",
          "z": "a0",
          "ink": "pen",
          "color": "#1c1c1c",
          "width": 2.5,
          "seed": 184920331,
          "t0": "2026-12-01T02:11:04.120Z",
          "bbox": [118, 338, 144, 354],
          "pts": [[120.2, 340.5, 0.42], [128.6, 351.0, 0.61], [141.0, 348.2, 0.33]],
          "dt": [0, 8, 16],
          "az": [0.5, 0.25, 0.75],
          "alt": [1, 1.5, 1.25],
          "sz": [2, 2, 2],
          "op": [1, 0.5, 1],
          "ss": [0, 1, 0],
          "agentic": "01JNK8B"
        },
        {"id": "01JNK8T", "type": "text", "x": 400, "y": 220, "w": 280, "h": 64, "text": "Sum of torques", "font": "SF Pro", "size": 18, "color": "#1c1c1c", "align": "left"},
        {"id": "01JNK8R", "type": "shape", "kind": "arrow", "points": [[80, 500], [280, 620]], "stroke": "#e8590c", "fill": "none", "width": 2},
        {"id": "01JNK8C", "type": "shape", "kind": "rect", "x": 40, "y": 90, "w": 160, "h": 70},
        {"id": "01JNK8I", "type": "image", "asset": "01JNK7IMG0000000000000000", "x": 600, "y": 180, "w": 320, "h": 240},
        {"id": "01JNK8P", "type": "pdf", "asset": "01JNK7T0PDFPAGE00000000000", "page": 0, "x": 80, "y": 720, "w": 612, "h": 792, "locked": true},
        {"id": "01JNK8Z", "type": "stroke", "rev": 90, "deleted": true}
      ],
      "stubs": [{"id": "X", "anchor": "0_0", "bbox": [1, 2, 3, 4]}]
    }
    """

    func testPageManifest() throws {
        let page = try decode(WritePage.self, Self.pageJSON)
        XCTAssertEqual(page.schema, 1)
        XCTAssertEqual(page.id, "01JNK7Q8F3A2M6Y4C9D1E5B7H0")
        XCTAssertEqual(page.title, "Torque problems")
        XCTAssertEqual(page.rev, 412)
        XCTAssertEqual(page.tileSize, 2048)
        assertEqual(page.tile, 2048 as Double)
        assertEqual(page.created, "2026-12-01T02:11:04.120Z")
        assertEqual(page.updated, "2026-12-01T02:40:10.000Z")
        assertEqual(page.unit, "pt")
        assertEqual(page.bounds, [-120, -40, 1900, 2600] as [Double])
        assertEqual(page.home, [0, 0, 1] as [Double])
        assertEqual(page.tiles, ["0_0", "0_1"])
        XCTAssertEqual(page.background?.hex, "#fdfcf8")
        let asset = try XCTUnwrap(page.assets?["01JNK7T0PDFPAGE00000000000"])
        XCTAssertEqual(asset.file, "assets/01JNK7T0.pdf")
        XCTAssertEqual(asset.kind, "pdf")
        assertEqual(asset.pages, 6)
        assertEqual(asset.name, "HW4.pdf")
        let batch = try XCTUnwrap(page.agentic?.first)
        XCTAssertEqual(batch.batch, "01JNK8B")
        XCTAssertEqual(batch.strokes, ["01JNK8A"])
        assertEqual(batch.bbox, [300, 400, 520, 470] as [Double])
        assertEqual(batch.session, "c1b2")
        assertEqual(batch.created, "2026-12-01T02:41:00.000Z")
    }

    func testTileObjects() throws {
        let tile = try decode(WriteTile.self, Self.tileJSON)
        XCTAssertEqual(tile.tile, [-1, 2])
        XCTAssertEqual(tile.rev, 412)
        XCTAssertEqual(tile.key, WriteTileKey(tx: -1, ty: 2))
        XCTAssertEqual(tile.objects.map(\.id), ["01JNK8A", "01JNK8T", "01JNK8R", "01JNK8C", "01JNK8I", "01JNK8P", "01JNK8Z"])
        XCTAssertEqual(tile.objects.map(\.type), [.stroke, .text, .shape, .shape, .image, .pdf, .stroke])
        XCTAssertTrue(tile.objects.filter { $0.id != "01JNK8Z" }.allSatisfy { !$0.isDeleted })

        let stroke = try object("01JNK8A", in: tile)
        assertEqual(stroke.rev, 412)
        assertEqual(stroke.by, "ipad")
        assertEqual(stroke.updated, "2026-12-01T02:40:10.000Z")
        assertEqual(stroke.z, "a0")
        assertEqual(stroke.ink, "pen")
        assertEqual(stroke.color, "#1c1c1c")
        assertEqual(stroke.width, 2.5)
        assertEqual(stroke.seed, UInt32(184920331))
        assertEqual(stroke.t0, "2026-12-01T02:11:04.120Z")
        assertEqual(stroke.bbox, [118, 338, 144, 354] as [Double])
        assertEqual(stroke.pts, [[120.2, 340.5, 0.42], [128.6, 351.0, 0.61], [141.0, 348.2, 0.33]] as [[Double]])
        assertEqual(stroke.dt, [0, 8, 16] as [Double])
        assertEqual(stroke.az, [0.5, 0.25, 0.75] as [Double])
        assertEqual(stroke.alt, [1, 1.5, 1.25] as [Double])
        assertEqual(stroke.sz, [2, 2, 2] as [Double])
        assertEqual(stroke.op, [1, 0.5, 1] as [Double])
        assertEqual(stroke.ss, [0, 1, 0] as [Double])
        assertEqual(stroke.agentic, "01JNK8B")
        XCTAssertFalse(stroke.isDeleted)

        let text = try object("01JNK8T", in: tile)
        assertEqual(text.x, 400 as Double)
        assertEqual(text.y, 220 as Double)
        assertEqual(text.w, 280 as Double)
        assertEqual(text.h, 64 as Double)
        assertEqual(text.text, "Sum of torques")
        assertEqual(text.font, "SF Pro")
        assertEqual(text.size, 18 as Double)
        assertEqual(text.color, "#1c1c1c")
        assertEqual(text.align, "left")

        let arrow = try object("01JNK8R", in: tile)
        assertEqual(arrow.kind, "arrow")
        assertEqual(arrow.points, [[80, 500], [280, 620]] as [[Double]])
        assertEqual(arrow.stroke, "#e8590c")
        assertEqual(arrow.fill, "none")
        assertEqual(arrow.width, 2 as Double)

        let rect = try object("01JNK8C", in: tile)
        assertEqual(rect.kind, "rect")
        assertEqual(rect.x, 40 as Double)
        assertEqual(rect.y, 90 as Double)
        assertEqual(rect.w, 160 as Double)
        assertEqual(rect.h, 70 as Double)

        let image = try object("01JNK8I", in: tile)
        assertEqual(image.asset, "01JNK7IMG0000000000000000")
        assertEqual(image.x, 600 as Double)
        assertEqual(image.y, 180 as Double)
        assertEqual(image.w, 320 as Double)
        assertEqual(image.h, 240 as Double)

        let pdf = try object("01JNK8P", in: tile)
        assertEqual(pdf.asset, "01JNK7T0PDFPAGE00000000000")
        assertEqual(pdf.page, 0)
        assertEqual(pdf.x, 80 as Double)
        assertEqual(pdf.y, 720 as Double)
        assertEqual(pdf.w, 612 as Double)
        assertEqual(pdf.h, 792 as Double)
        assertEqual(pdf.locked, true)

        let tomb = try object("01JNK8Z", in: tile)
        XCTAssertEqual(tomb.type, .stroke)
        assertEqual(tomb.rev, 90)
        assertEqual(tomb.deleted, true)
        XCTAssertTrue(tomb.isDeleted)

        let stub = try XCTUnwrap(tile.stubs?.first)
        XCTAssertEqual(stub.id, "X")
        XCTAssertEqual(stub.anchor, "0_0")
        XCTAssertEqual(stub.bbox, [1, 2, 3, 4])
    }

    func testLosslessRoundTrip() throws {
        try assertLossless(WritePage.self, Self.pageJSON)
        try assertLossless(WriteTile.self, Self.tileJSON)
    }

    func testUnknownObjectType() throws {
        let json = #"{"id":"q","type":"sticky"}"#
        let obj = try decode(WriteObject.self, json)
        XCTAssertEqual(obj.id, "q")
        XCTAssertEqual(obj.type, .unknown("sticky"))
        XCTAssertEqual(try XCTUnwrap(try dict(encode(obj))["type"] as? String), "sticky")
        try assertLossless(WriteObject.self, json)
    }

    func testWriteOp() throws {
        var obj = WriteObject(id: "s1", type: .stroke)
        obj.by = "ipad"
        let put = WriteOp.put(obj, expectRev: 7)
        let putBody = try dict(encode(put))
        let putWant = try dict(Data(#"{"expectRev":7,"object":{"by":"ipad","id":"s1","type":"stroke"},"op":"put"}"#.utf8))
        XCTAssertTrue(putBody.isEqual(putWant))
        XCTAssertEqual(try XCTUnwrap(putBody["op"] as? String), "put")
        XCTAssertEqual(try XCTUnwrap(putBody["expectRev"] as? NSNumber).intValue, 7)
        XCTAssertEqual(try decode(WriteOp.self, #"{"op":"put","object":{"id":"s1","type":"stroke","by":"ipad"},"expectRev":7}"#), put)

        let delBody = try dict(encode(WriteOp.del("abc")))
        let delWant = try dict(Data(#"{"id":"abc","op":"del"}"#.utf8))
        XCTAssertTrue(delBody.isEqual(delWant))
        XCTAssertNil(delBody["expectRev"])
        XCTAssertEqual(delBody.count, 2)

        XCTAssertThrowsError(try decode(WriteOp.self, #"{"op":"nope"}"#))
    }

    func testOpsRequestDryRun() throws {
        let ops = [WriteOp.del("abc")]
        let quiet = WriteOpsRequest(baseRev: 40, clientId: "ipad-1", call: "ipad:01A", dryRun: nil, ops: ops)
        let quietBody = try dict(encode(quiet))
        let quietWant = try dict(Data(#"{"baseRev":40,"call":"ipad:01A","clientId":"ipad-1","ops":[{"id":"abc","op":"del"}]}"#.utf8))
        XCTAssertTrue(quietBody.isEqual(quietWant))
        XCTAssertEqual(try XCTUnwrap(quietBody["baseRev"] as? NSNumber).intValue, 40)
        XCTAssertEqual(try XCTUnwrap(quietBody["clientId"] as? String), "ipad-1")
        XCTAssertEqual(try XCTUnwrap(quietBody["call"] as? String), "ipad:01A")
        XCTAssertNil(quietBody["dryRun"])
        XCTAssertEqual(try XCTUnwrap(quietBody["ops"] as? NSArray).count, 1)
        XCTAssertEqual(try decode(WriteOpsRequest.self, #"{"baseRev":40,"clientId":"ipad-1","call":"ipad:01A","ops":[{"op":"del","id":"abc"}]}"#), quiet)

        let live = WriteOpsRequest(baseRev: 40, clientId: "ipad-1", call: "ipad:01A", dryRun: true, ops: ops)
        let liveBody = try dict(encode(live))
        let liveWant = try dict(Data(#"{"baseRev":40,"call":"ipad:01A","clientId":"ipad-1","dryRun":true,"ops":[{"id":"abc","op":"del"}]}"#.utf8))
        XCTAssertTrue(liveBody.isEqual(liveWant))
        XCTAssertEqual(try XCTUnwrap(liveBody["dryRun"] as? NSNumber).boolValue, true)
    }

    func testOpsSince() throws {
        let opsJSON = """
        {
          "rev": 420,
          "ops": [
            {
              "rev": 419, "call": "c1", "by": "agent:s1",
              "op": {"op": "put", "object": {
                "id": "01JNK8A", "type": "stroke", "ink": "pen", "color": "#1c1c1c", "width": 2.5,
                "pts": [[120.2, 340.5, 0.42], [128.6, 351.0, 0.61], [141.0, 348.2, 0.33]]
              }}
            },
            {"rev": 420, "call": "ipad:1", "by": "ipad", "op": {"op": "del", "id": "zz"}}
          ]
        }
        """
        let since = try decode(WriteOpsSince.self, opsJSON)
        XCTAssertEqual(since.rev, 420)
        XCTAssertNil(since.reload)
        let ops = try XCTUnwrap(since.ops)
        XCTAssertEqual(ops.count, 2)
        assertEqual(ops[0].by, "agent:s1")
        assertEqual(ops[0].call, "c1")
        assertEqual(ops[0].rev, 419)
        guard case .put(let putObject, let putExpect) = ops[0].op else { return XCTFail("expected put") }
        XCTAssertEqual(putObject.id, "01JNK8A")
        XCTAssertEqual(putObject.type, .stroke)
        assertEqual(putObject.ink, "pen")
        XCTAssertNil(putExpect)
        assertEqual(ops[1].by, "ipad")
        assertEqual(ops[1].rev, 420)
        guard case .del(let deletedID, let delExpect) = ops[1].op else { return XCTFail("expected del") }
        XCTAssertEqual(deletedID, "zz")
        XCTAssertNil(delExpect)
        try assertLossless(WriteOpsSince.self, opsJSON)

        let reloadJSON = """
        {"rev": 500, "reload": true, "tiles": {"0_0": 498, "0_1": 412}}
        """
        let reload = try decode(WriteOpsSince.self, reloadJSON)
        XCTAssertEqual(reload.rev, 500)
        assertEqual(reload.reload, true)
        assertEqual(reload.tiles, ["0_0": 498, "0_1": 412])
        XCTAssertNil(reload.ops)
        try assertLossless(WriteOpsSince.self, reloadJSON)
    }

    func testPageSnapshotTilesKeyedByName() throws {
        let json = """
        {"page": {"schema": 1, "id": "p1", "title": "T", "rev": 3},
         "tiles": {"0_1": {"tile": [0, 1], "rev": 3, "objects": [], "stubs": []},
                   "0_0": {"tile": [0, 0], "rev": 2, "objects": [{"id": "a", "type": "text", "text": "hi"}], "stubs": []}}}
        """
        let snap = try decode(WritePageSnapshot.self, json)
        XCTAssertEqual(snap.tiles.map(\.key), [WriteTileKey(tx: 0, ty: 0), WriteTileKey(tx: 0, ty: 1)])
        XCTAssertEqual(snap.tiles.first?.objects.first?.text, "hi")
        let again = try decode(WritePageSnapshot.self, String(decoding: try JSONEncoder().encode(snap), as: UTF8.self))
        XCTAssertEqual(again, snap)
        let list = try decode(WriteTilesResponse.self, #"{"tiles": [{"tile": [2, -1], "rev": 1, "objects": []}]}"#)
        XCTAssertEqual(list.tiles.first?.key, WriteTileKey(tx: 2, ty: -1))
    }

    func testOpsResultAndStaleRejection() throws {
        let ok = try decode(WriteOpsResult.self, """
        {"ok": true, "rev": 13, "call": "ipad:01A",
         "diff": [{"id": "s1", "change": "add", "type": "stroke", "by": "ipad", "bbox": [1, 2, 3, 4], "before": null, "after": {"id": "s1"}}],
         "counts": {"add": 1, "edit": 0, "delete": 0}, "byAuthor": {}, "noop": [],
         "conflicts": [{"id": "t1", "rev": 9, "by": "agent:s", "file": "conflicts/t1-9.json"}],
         "skipped": [{"id": "gone", "reason": "deleted"}]}
        """)
        XCTAssertEqual(ok.rev, 13)
        XCTAssertEqual(ok.diff?.first?.change, "add")
        XCTAssertEqual(ok.conflicts?.first?.file, "conflicts/t1-9.json")
        XCTAssertEqual(ok.skipped?.first?.reason, "deleted")
        let stale = try decode(WriteOpsResult.self, """
        {"ok": false, "error": "stale", "status": 409, "rev": 20,
         "rejected": [{"index": 0, "id": "s1", "expectRev": 4, "current": {"id": "s1", "type": "stroke", "rev": 7}}]}
        """)
        XCTAssertEqual(stale.error, "stale")
        XCTAssertEqual(stale.rejected?.first?.current?.rev, 7)
    }

    func testUndoHistoryAndEvent() throws {
        let undo = try decode(WriteUndoResult.self, """
        {"ok": true, "undid": "ipad:01X", "call": "undo:ipad:01X", "rev": 9, "diff": [],
         "skipped": [{"id": "a", "reason": "changed", "current": {"id": "a", "type": "stroke", "rev": 8}}]}
        """)
        XCTAssertEqual(undo.call, "undo:ipad:01X")
        XCTAssertEqual(undo.undid, "ipad:01X")
        XCTAssertEqual(undo.rev, 9)
        XCTAssertEqual(undo.skipped?.map(\.id), ["a"])
        let nothing = try decode(WriteUndoResult.self, #"{"ok": true, "undid": "ipad:01Y", "call": null, "rev": 9, "skipped": []}"#)
        XCTAssertNil(nothing.call)

        let historyJSON = """
        {"rev": 3, "retentionDays": 7, "calls": [{
          "call": "ipad:01A", "by": "ipad", "at": "2026-12-01T02:41:00.000Z", "rev": 3,
          "undone": false, "counts": {"add": 2, "edit": 0, "delete": 0}, "ids": ["s1", "s2"]
        }]}
        """
        let item = try XCTUnwrap(decode(WriteHistoryResponse.self, historyJSON).calls.first)
        XCTAssertEqual(item.call, "ipad:01A")
        XCTAssertEqual(item.by, "ipad")
        assertEqual(item.at, "2026-12-01T02:41:00.000Z")
        assertEqual(item.rev, 3)
        assertEqual(item.counts, ["add": 2, "edit": 0, "delete": 0])
        assertEqual(item.undone, false)
        assertEqual(item.ids, ["s1", "s2"])
        try assertLossless(WriteHistoryResponse.self, historyJSON)

        let eventJSON = """
        {"type": "write", "pageId": "p1", "rev": 5, "by": "agent:s"}
        """
        let event = try decode(WriteServerEvent.self, eventJSON)
        XCTAssertEqual(event.type, "write")
        XCTAssertEqual(event.pageId, "p1")
        XCTAssertEqual(event.rev, 5)
        assertEqual(event.by, "agent:s")
        XCTAssertNil(event.call)
        try assertLossless(WriteServerEvent.self, eventJSON)
    }

    func testTileKey() throws {
        let negative = WriteTileKey(x: -0.5, y: 0)
        XCTAssertEqual(negative.tx, -1)
        XCTAssertEqual(negative.ty, 0)
        XCTAssertEqual(WriteTileKey(x: 2048, y: 0).tx, 1)
        XCTAssertEqual(WriteTileKey(x: 2047.99, y: 0).tx, 0)

        let parsed = try XCTUnwrap(WriteTileKey("-1_2"))
        XCTAssertEqual(parsed, WriteTileKey(tx: -1, ty: 2))
        XCTAssertEqual(parsed.description, "-1_2")
        XCTAssertEqual(try XCTUnwrap(WriteTileKey(parsed.description)), parsed)
        XCTAssertNil(WriteTileKey("a_b"))
        XCTAssertNil(WriteTileKey("1"))
        XCTAssertNil(WriteTileKey("1_2_3"))

        // Center is 2050, 4100, tile 1_2. Min corner is tile 0_1.
        var box = WriteObject(id: "box", type: .image)
        box.bbox = [2000, 4090, 2100, 4110]
        XCTAssertEqual(try XCTUnwrap(WriteTileKey(object: box)), WriteTileKey(tx: 1, ty: 2))
        XCTAssertNil(WriteTileKey(object: WriteObject(id: "empty", type: .text)))
    }

    func testULIDAndCallIDs() {
        let alphabet = Set("0123456789ABCDEFGHJKMNPQRSTVWXYZ")
        let id = WriteULID.make()
        XCTAssertEqual(id.count, 26)
        XCTAssertTrue(id.allSatisfy { alphabet.contains($0) }, id)

        let start = Date(timeIntervalSince1970: 1_700_000_000)
        let earlier = WriteULID.make(date: start)
        let later = WriteULID.make(date: start.addingTimeInterval(0.002))
        XCTAssertEqual(earlier.count, 26)
        XCTAssertEqual(later.count, 26)
        XCTAssertTrue(earlier.allSatisfy { alphabet.contains($0) })
        XCTAssertTrue(later.allSatisfy { alphabet.contains($0) })
        XCTAssertLessThan(earlier.prefix(10), later.prefix(10))

        let gesture = WriteCallID.newGesture()
        XCTAssertTrue(gesture.hasPrefix("ipad:"))
        XCTAssertEqual(gesture.count, 31)
        XCTAssertTrue(gesture.dropFirst(5).allSatisfy { alphabet.contains($0) })
        XCTAssertEqual(WriteCallID.undoCall(of: "ipad:X"), "undo:ipad:X")
    }

    // MARK: Helpers

    private func object(_ id: String, in tile: WriteTile) throws -> WriteObject {
        try XCTUnwrap(tile.objects.first { $0.id == id })
    }

    private func assertEqual<T: Equatable>(_ actual: T?, _ expected: T, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertEqual(actual, Optional(expected), file: file, line: line)
    }

    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(json.utf8))
    }

    private func encode<T: Encodable>(_ value: T) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        return try encoder.encode(value)
    }

    private func dict(_ data: Data) throws -> NSDictionary {
        try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? NSDictionary)
    }

    /// Decode, encode with sorted keys, decode again. The two JSON objects must match, so a nil stays absent.
    private func assertLossless<T: Codable & Equatable>(_ type: T.Type, _ json: String, file: StaticString = #filePath, line: UInt = #line) throws {
        let original = Data(json.utf8)
        let value = try JSONDecoder().decode(type, from: original)
        let encoded = try encode(value)
        let again = try JSONDecoder().decode(type, from: encoded)
        XCTAssertEqual(value, again, file: file, line: line)
        let left = try XCTUnwrap(JSONSerialization.jsonObject(with: original) as? NSDictionary, file: file, line: line)
        let right = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? NSDictionary, file: file, line: line)
        XCTAssertTrue(left.isEqual(right), String(decoding: encoded, as: UTF8.self), file: file, line: line)
    }
}
