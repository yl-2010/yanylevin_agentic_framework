import XCTest
@testable import WriteModel

/// `page.background` is a `"#RRGGBB"` string; agents change it with `{ op: "page", set }`.
@MainActor
final class WritePageBackgroundTests: XCTestCase {
    func testBackgroundDecodesStringAndLegacyObject() throws {
        let s = try JSONDecoder().decode(WriteBackground.self, from: Data(##""#FFFFFF""##.utf8))
        XCTAssertEqual(s.hex, "#FFFFFF")
        let legacy = try JSONDecoder().decode(WriteBackground.self, from: Data(##"{"kind":"plain","color":"#fdfcf8"}"##.utf8))
        XCTAssertEqual(legacy.hex, "#fdfcf8")
        let encoded = String(decoding: try JSONEncoder().encode(WriteBackground(hex: "#112233")), as: UTF8.self)
        XCTAssertEqual(encoded, ##""#112233""##)
    }

    func testOpsSinceSplitsPageOps() throws {
        let json = """
        {"rev": 9, "ops": [
          {"rev": 8, "call": "agent:s1:1", "by": "agent:s1", "op": {"op": "del", "id": "A"}},
          {"rev": 9, "call": "agent:s1:2", "by": "agent:s1", "op": {"op": "page", "set": {"background": "#f4f0e6"}}}
        ]}
        """
        let res = try JSONDecoder().decode(WriteOpsSince.self, from: Data(json.utf8))
        XCTAssertEqual(res.ops?.count, 1)
        XCTAssertEqual(res.ops?.first?.op, .del("A"))
        XCTAssertEqual(res.pageSets, [WritePageSet(background: WriteBackground(hex: "#f4f0e6"))])

        let again = try JSONDecoder().decode(WriteOpsSince.self, from: JSONEncoder().encode(res))
        XCTAssertEqual(again, res)
    }

    func testCatchUpAppliesBackgroundAndReportsIt() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("write-bg-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        let page = WriteAcceptanceTests.page(rev: 1)
        let sync = FakeSync(page: page)
        let session = WritePageSession(pageId: "p1", cache: WriteTileCache(snapshot: sync.snapshot), sync: sync,
                                       queue: WriteOpQueue(directory: dir), directory: dir)
        var seen: [WriteChange] = []
        session.onChange = { seen.append($0) }
        sync.rev = 2
        sync.sinceResponse = WriteOpsSince(rev: 2, ops: [], pageSets: [WritePageSet(background: WriteBackground(hex: "#000000"))])
        await session.catchUp()
        XCTAssertEqual(session.cache.page.background?.hex, "#000000")
        XCTAssertEqual(seen.last?.background, "#000000")
        session.close()
    }
}
