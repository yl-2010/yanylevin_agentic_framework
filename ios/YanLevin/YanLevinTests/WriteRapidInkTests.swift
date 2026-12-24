import PencilKit
import UIKit
import XCTest
@testable import YanLevin

/// Posts touches into the running app as HID events, so they go through UIKit and
/// the real PencilKit at real speed. They arrive as `.pencil` touches, without the
/// Pencil's own prediction and hover. `UITouch` cannot be made in a test, and
/// XCTest's own drags are far slower than handwriting.
@MainActor
private final class HIDPen {
    private typealias CreateDigitizer = @convention(c) (
        CFAllocator?, UInt64, UInt32, UInt32, UInt32, UInt32, UInt32, Double, Double, Double, Double, Double, Bool, Bool, UInt32
    ) -> Unmanaged<AnyObject>
    private typealias CreateFinger = @convention(c) (
        CFAllocator?, UInt64, UInt32, UInt32, UInt32, Double, Double, Double, Double, Double, Bool, Bool, UInt32
    ) -> Unmanaged<AnyObject>
    private typealias Append = @convention(c) (AnyObject, AnyObject, UInt32) -> Void
    private typealias SetInt = @convention(c) (AnyObject, UInt32, Int) -> Void
    private typealias SetSender = @convention(c) (AnyObject, UInt64) -> Void
    private typealias SetInfo = @convention(c) (AnyObject, UInt32, Bool, Bool, CFString?, Double, Float) -> Void

    enum Phase { case down, move, up }

    private let createDigitizer: CreateDigitizer
    private let createFinger: CreateFinger
    private let append: Append
    private let setInt: SetInt
    private let setSender: SetSender
    private let setInfo: SetInfo
    private let window: UIWindow

    init(window: UIWindow) throws {
        self.window = window
        let kit = dlopen("/System/Library/Frameworks/IOKit.framework/IOKit", RTLD_NOW)
        let board = dlopen("/System/Library/PrivateFrameworks/BackBoardServices.framework/BackBoardServices", RTLD_NOW)
        func load<T>(_ handle: UnsafeMutableRawPointer?, _ name: String, _: T.Type) throws -> T {
            unsafeBitCast(try XCTUnwrap(dlsym(handle, name), "\(name) is missing"), to: T.self)
        }
        createDigitizer = try load(kit, "IOHIDEventCreateDigitizerEvent", CreateDigitizer.self)
        createFinger = try load(kit, "IOHIDEventCreateDigitizerFingerEvent", CreateFinger.self)
        append = try load(kit, "IOHIDEventAppendEvent", Append.self)
        setInt = try load(kit, "IOHIDEventSetIntegerValue", SetInt.self)
        setSender = try load(kit, "IOHIDEventSetSenderID", SetSender.self)
        setInfo = try load(board, "BKSHIDEventSetDigitizerInfo", SetInfo.self)
    }

    func post(_ p: CGPoint, _ phase: Phase) {
        let on = phase != .up
        // Range 1, touch 2, position 4.
        let mask: UInt32 = phase == .move ? 4 : 1 | 2
        let time = mach_absolute_time()
        let hand = createDigitizer(nil, time, 3, 0, 0, mask, 0, 0, 0, 0, 0, 0, false, on, 0).takeRetainedValue()
        setInt(hand, 11 << 16 | 25, 1)
        setSender(hand, 0x0000_0001_2345_6789)
        let tip = createFinger(nil, time, 1, 2, mask, Double(p.x), Double(p.y), 0, 0, 0, on, on, 0).takeRetainedValue()
        setInt(tip, 11 << 16 | 25, 1)
        // Transducer type 0 is a stylus, so the touch arrives as `.pencil`.
        setInt(tip, 11 << 16 | 4, 0)
        append(hand, tip, 0)
        let context = (window.value(forKey: "_contextId") as? NSNumber)?.uint32Value ?? 0
        setInfo(hand, context, false, false, nil, 0, 0)
        UIApplication.shared.perform(NSSelectorFromString("_enqueueHIDEvent:"), with: hand)
    }
}

/// Answers like the real API: each saved call is one rev, journaled, stamped
/// with the server's time, and announced by a `write` event before the response.
private final class EchoServer: WriteSyncing, @unchecked Sendable {
    enum Mode: String { case quiet, live, late, flaky }
    let mode: Mode
    private(set) var objects: [String: WriteObject] = [:]
    private(set) var journal: [WriteJournalOp] = []
    private(set) var rev = 1
    private(set) var pulls = 0
    private var posts = 0
    private var calls: [String: [String: WriteObject?]] = [:]

    init(_ mode: Mode, _ start: [WriteObject] = []) {
        self.mode = mode
        for o in start { objects[o.id] = o }
    }

    var strokes: [WriteObject] { objects.values.filter { $0.type == .stroke } }

    private func pause(_ ms: Int) async { try? await Task.sleep(for: .milliseconds(ms)) }

    @MainActor
    func openPage(_ pageId: String) async throws -> WritePageSnapshot { snapshot(pageId) }

    @MainActor
    func snapshot(_ pageId: String) -> WritePageSnapshot {
        var tiles: [WriteTileKey: WriteTile] = [:]
        for o in objects.values {
            let key = WriteTileKey(object: o) ?? WriteTileKey(tx: 0, ty: 0)
            tiles[key, default: WriteTile(key: key, rev: rev)].objects.append(o)
        }
        return WritePageSnapshot(page: WritePage(schema: 1, id: pageId, title: "Test", rev: rev, home: [0, 0, 1]), tiles: Array(tiles.values))
    }

    func tiles(_ pageId: String, keys: [WriteTileKey]) async throws -> [WriteTile] { [] }

    @MainActor
    func opsSince(_ pageId: String, rev since: Int) async throws -> WriteOpsSince {
        pulls += 1
        let n = pulls
        let answer = WriteOpsSince(rev: rev, ops: journal.filter { ($0.rev ?? 0) > since })
        await pause(mode == .late ? [40, 400, 150, 700][n % 4] : 40)
        if mode == .flaky, n % 5 == 0 { throw URLError(.networkConnectionLost) }
        return answer
    }

    @MainActor
    func postOps(_ pageId: String, _ request: WriteOpsRequest) async throws -> WriteOpsResult {
        posts += 1
        let n = posts
        await pause(40)
        if mode == .flaky, n == 1 || n % 20 == 0 { throw URLError(.timedOut) }
        apply(request.ops, call: request.call ?? "", by: "ipad", pageId: pageId)
        let reply = WriteOpsResult(ok: true, rev: rev, call: request.call)
        await pause(mode == .late ? [60, 300, 120, 500][n % 4] : 90)
        if mode == .flaky, n % 20 == 7 { throw URLError(.networkConnectionLost) }
        return reply
    }

    @MainActor
    func apply(_ ops: [WriteOp], call: String, by: String, pageId: String) {
        let fresh = ops.filter { op in
            switch op {
            case .put(let o, _): return !WriteUndoEntry.sameContent(objects[o.id], o)
            case .del(let id, _): return objects[id] != nil
            }
        }
        guard !fresh.isEmpty else { return }
        rev += 1
        let now = WriteDrawingConverter.isoString(Date())
        for op in fresh {
            let id = op.objectId
            if calls[call]?[id] == nil { calls[call, default: [:]][id] = .some(objects[id]) }
            if case .put(var o, _) = op {
                o.rev = rev
                o.updated = now
                o.by = by
                objects[id] = o
                journal.append(WriteJournalOp(rev: rev, call: call, by: by, op: .put(o)))
            } else {
                objects[id] = nil
                journal.append(WriteJournalOp(rev: rev, call: call, by: by, op: op))
            }
        }
        guard mode != .quiet else { return }
        WriteLiveEvents.ingest(#"{"type":"write","pageId":"\#(pageId)","rev":\#(rev),"by":"\#(by)"}"#)
    }

    @MainActor
    func undo(_ pageId: String, _ request: WriteUndoRequest) async throws -> WriteUndoResult {
        guard let call = request.call, let before = calls[call] else { return WriteUndoResult(ok: true, undid: nil, call: nil, rev: rev) }
        let undoCall = "undo:\(call)"
        apply(before.map { id, old in old.map { .put($0) } ?? .del(id) }, call: undoCall, by: "ipad", pageId: pageId)
        return WriteUndoResult(ok: true, undid: call, call: undoCall, rev: rev)
    }

    func history(_ pageId: String, by: String?, since: String?, limit: Int?) async throws -> [WriteHistoryCall] { [] }
}

/// Fast half-cursive writing on the real canvas while the page saves. Strokes in
/// have to equal strokes on the glass and strokes on the server.
@MainActor
final class WriteRapidInkTests: XCTestCase {
    private var window: UIWindow!
    private var host: WriteCanvasHostView!
    private var controller: WriteCanvasController!
    private var session: WritePageSession!
    private var directory: URL!
    private var pen: HIDPen!

    override func setUp() async throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "Write is an iPad screen")
    }

    override func tearDown() async throws {
        session?.close()
        window?.isHidden = true
        window = nil
        if let directory { try? FileManager.default.removeItem(at: directory) }
    }

    private func open(_ server: EchoServer) async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("write-rapid-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let pageId = "rapid-\(UUID().uuidString)"
        session = WritePageSession(pageId: pageId, cache: WriteTileCache(snapshot: server.snapshot(pageId)), sync: server,
                                   queue: WriteOpQueue(directory: directory), directory: directory)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        window = UIWindow(windowScene: scene)
        window.windowLevel = .alert + 1
        let root = UIViewController()
        root.view.backgroundColor = .white
        window.rootViewController = root
        window.makeKeyAndVisible()
        controller = WriteCanvasController()
        host = WriteCanvasHostView(frame: root.view.bounds)
        host.controller = controller
        controller.host = host
        root.view.addSubview(host)
        controller.attach(session)
        host.tools.select(WriteSystemToolPicker.penID)
        host.canvas.drawingPolicy = .pencilOnly
        pen = try HIDPen(window: window)
        try await Task.sleep(for: .seconds(1))
    }

    struct Stroke {
        var from: CGPoint
        var length: TimeInterval
        var gap: TimeInterval
        var mid: CGPoint { CGPoint(x: from.x + 3, y: from.y + 14) }
    }

    /// Lengths and gaps of fast half-cursive: 40 to 220 ms down, 12 to 180 ms up.
    /// Every sixth gap is a pause between words. A save goes out in it, and the server's
    /// answer arrives anywhere from just before the next pen-down to a stroke or two later.
    private func handwriting(_ count: Int, top: CGFloat = 120) -> [Stroke] {
        let gaps: [TimeInterval] = [0.03, 0.012, 0.06, 0.02, 0.18, 0.04, 0.016, 0.09, 0.025, 0.05]
        let lengths: [TimeInterval] = [0.06, 0.12, 0.04, 0.22, 0.08, 0.15, 0.05]
        return (0..<count).map { i in
            Stroke(from: CGPoint(x: 80 + CGFloat(i % 20) * 42, y: top + CGFloat(i / 20) * 60), length: lengths[i % lengths.count],
                   gap: i % 6 == 5 ? 0.42 + 0.02 * Double(i / 6 % 10) : gaps[i % gaps.count])
        }
    }

    private func sleep(until time: CFTimeInterval) async {
        let left = time - CACurrentMediaTime()
        if left > 0 { try? await Task.sleep(for: .seconds(left), tolerance: .zero) }
    }

    /// Writes on the clock, so a slow frame cannot stretch the gaps.
    private func write(_ strokes: [Stroke], lead: TimeInterval = 0.05, across: Bool = false, during: ((Int) -> Void)? = nil) async {
        var t = CACurrentMediaTime() + lead
        let reach = across ? CGSize(width: 20, height: 0) : CGSize(width: 6, height: 28)
        for (i, s) in strokes.enumerated() {
            await sleep(until: t)
            pen.post(s.from, .down)
            let steps = max(3, Int(s.length * 120))
            for k in 1...steps {
                let f = CGFloat(k) / CGFloat(steps)
                await sleep(until: t + s.length * Double(f) * 0.97)
                pen.post(CGPoint(x: s.from.x + reach.width * f, y: s.from.y + reach.height * f), .move)
            }
            await sleep(until: t + s.length)
            pen.post(CGPoint(x: s.from.x + reach.width, y: s.from.y + reach.height), .up)
            during?(i)
            t += s.length + s.gap
        }
    }

    /// Strokes with ink at their middle in what the window shows.
    private func visible(_ strokes: [Stroke]) -> Int {
        let size = window.bounds.size
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let image = UIGraphicsImageRenderer(size: size, format: format).image { _ in window.drawHierarchy(in: window.bounds, afterScreenUpdates: true) }
        let keep = XCTAttachment(image: image)
        keep.lifetime = .keepAlways
        add(keep)
        let w = Int(size.width), h = Int(size.height)
        var px = [UInt8](repeating: 0, count: w * h * 4)
        guard let cg = image.cgImage, let ctx = CGContext(data: &px, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return -1 }
        ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
        return strokes.filter { s in
            for dy in -5...5 { for dx in -5...5 {
                let x = Int(s.mid.x) + dx, y = Int(s.mid.y) + dy
                guard x >= 0, y >= 0, x < w, y < h else { continue }
                if px[(y * w + x) * 4] < 150 { return true }
            } }
            return false
        }.count
    }

    private func check(_ mode: EchoServer.Mode, count: Int = 100, line: UInt = #line) async throws {
        let server = EchoServer(mode)
        try await open(server)
        let strokes = handwriting(count)
        await write(strokes)
        try await Task.sleep(for: .seconds(1.2))
        let shown = visible(strokes)
        let drawn = host.canvas.drawing.strokes.count
        let deadline = Date().addingTimeInterval(25)
        while server.strokes.count < count, Date() < deadline, !session.queue.isEmpty { try await Task.sleep(for: .milliseconds(200)) }
        print("RAPID-INK \(mode.rawValue): in=\(count) visible=\(shown) drawing=\(drawn) saved=\(server.strokes.count) pulls=\(server.pulls)")
        XCTAssertEqual(shown, count, "every stroke is on the glass", line: line)
        XCTAssertEqual(drawn, count, "every stroke is in the drawing", line: line)
        XCTAssertEqual(server.strokes.count, count, "every stroke is saved", line: line)
    }

    func testRapidStrokesWithAQuietServer() async throws { try await check(.quiet) }
    func testRapidStrokesWhileEverySaveEchoes() async throws { try await check(.live) }
    func testRapidStrokesWhileResponsesAreLate() async throws { try await check(.late) }
    func testRapidStrokesWhileSavesFail() async throws { try await check(.flaky, count: 60) }

    // MARK: Everything else that touches the page while he writes

    private func settle(_ seconds: Double = 0.8) async throws { try await Task.sleep(for: .seconds(seconds)) }

    private func drained(_ server: EchoServer, within seconds: Double = 15) async throws {
        let deadline = Date().addingTimeInterval(seconds)
        while !session.queue.isEmpty, Date() < deadline { try await Task.sleep(for: .milliseconds(100)) }
    }

    private func ink(_ id: String, at p: CGPoint, seed: UInt32?) -> WriteObject {
        var o = WriteObject(id: id, type: .stroke)
        o.ink = "pen"
        o.color = "#0d48a4"
        o.width = 3
        o.seed = seed
        o.by = "agent:test"
        o.z = "Z\(id.suffix(6))"
        o.pts = (0...10).map { [Double(p.x), Double(p.y) + Double($0) * 2.8, 0.5] }
        o.bbox = [Double(p.x) - 2, Double(p.y) - 2, Double(p.x) + 2, Double(p.y) + 30]
        return o
    }

    /// An agent draws, moves, and deletes, and another device adds text, during the writing.
    func testRapidStrokesWhileAgentsAndOtherDevicesEditThePage() async throws {
        let server = EchoServer(.live, [ink("01OLDMOVE", at: CGPoint(x: 100, y: 700), seed: 5), ink("01OLDGONE", at: CGPoint(x: 160, y: 700), seed: 6)])
        try await open(server)
        XCTAssertEqual(host.canvas.drawing.strokes.count, 2)
        let strokes = handwriting(80)
        let pageId = session.pageId
        await write(strokes) { [self] i in
            switch i {
            case 9, 19, 29, 39, 49, 59, 69:
                server.apply([.put(ink("01AGENT\(i)", at: CGPoint(x: CGFloat(200 + i * 6), y: 700), seed: UInt32(100 + i)))], call: "agent:\(i)", by: "agent:test", pageId: pageId)
            case 24:
                server.apply([.put(ink("01OLDMOVE", at: CGPoint(x: 100, y: 780), seed: 5))], call: "agent:move", by: "agent:test", pageId: pageId)
            case 34:
                server.apply([.del("01OLDGONE")], call: "agent:del", by: "agent:test", pageId: pageId)
            case 44:
                var note = WriteObject(id: "01NOTE", type: .text)
                note.text = "from the Mac"
                (note.x, note.y, note.w, note.h) = (700, 700, 160, 30)
                note.bbox = [700, 700, 860, 730]
                server.apply([.put(note)], call: "ipad:other", by: "ipad", pageId: pageId)
            default: break
            }
        }
        try await settle(1.5)
        try await drained(server)
        let shown = visible(strokes), drawn = host.canvas.drawing.strokes.count
        print("RAPID-INK agent: in=80 visible=\(shown) drawing=\(drawn) of 88 saved=\(server.strokes.count) of 88")
        XCTAssertEqual(shown, 80, "every stroke is on the glass")
        XCTAssertEqual(drawn, 88, "his 80, the agent's 7, and the moved one")
        XCTAssertEqual(server.strokes.count, 88)
        XCTAssertEqual(session.cache.object("01OLDMOVE")?.pts?.first?[1], 780)
        XCTAssertTrue(host.canvas.drawing.strokes.contains { abs($0.renderBounds.midY + host.contentOrigin.y - 794) < 8 }, "the agent's move shows")
        XCTAssertNil(session.cache.object("01OLDGONE"))
        XCTAssertNotNil(host.objectLayer.subviews.compactMap { $0 as? UILabel }.first { $0.text == "from the Mac" })
    }

    /// Two strokes that land together stay two undo steps. Erase, undo, and redo
    /// each change only what they name.
    func testEraseUndoAndRedoAfterRapidStrokes() async throws {
        let server = EchoServer(.live)
        try await open(server)
        let strokes = handwriting(12).map { Stroke(from: $0.from, length: 0.05, gap: 0.012) }
        await write(strokes)
        try await settle()
        try await drained(server)
        XCTAssertEqual(Set(server.journal.compactMap(\.call)).count, 12, "one call per stroke")
        func step(_ name: String, _ count: Int, line: UInt = #line) async throws {
            try await settle(1)
            try await drained(server)
            print("RAPID-INK edits \(name): visible=\(visible(strokes)) drawing=\(host.canvas.drawing.strokes.count) saved=\(server.strokes.count) want=\(count)")
            XCTAssertEqual(host.canvas.drawing.strokes.count, count, name, line: line)
            XCTAssertEqual(server.strokes.count, count, name, line: line)
        }
        controller.undo()
        try await step("undo", 11)
        controller.undo()
        try await step("undo again", 10)
        controller.redo()
        try await step("redo", 11)

        let eraser = try XCTUnwrap(host.tools.picker.toolItems.first { $0 is PKToolPickerEraserItem })
        host.tools.select(eraser.identifier)
        host.canvas.tool = PKEraserTool(.vector)
        await write([Stroke(from: strokes[3].from, length: 0.1, gap: 0.02)])
        try await step("erase one", 10)
        controller.undo()
        try await step("undo the erase", 11)

        // The pixel eraser cuts stroke 5 in two, and he writes on at once.
        host.canvas.tool = PKEraserTool(.bitmap, width: 6)
        let cut = strokes[5].mid
        await write([Stroke(from: CGPoint(x: cut.x - 10, y: cut.y), length: 0.03, gap: 0)], across: true)
        host.tools.select(WriteSystemToolPicker.penID)
        let after = handwriting(6, top: 420)
        await write(after)
        try await settle(1)
        try await drained(server)
        print("RAPID-INK edits cut then write: visible=\(visible(after)) of 6 drawing=\(host.canvas.drawing.strokes.count) saved=\(server.strokes.count)")
        XCTAssertEqual(visible(after), 6)
        XCTAssertEqual(server.strokes.count, host.canvas.drawing.strokes.count, "the page and the server agree")
        XCTAssertGreaterThanOrEqual(server.strokes.count, 17)
        XCTAssertFalse(host.canvas.drawing.strokes.contains { $0.mask != nil }, "cut strokes are stored as their pieces")
    }

    /// Leaving a page right after writing keeps its strokes on that page only.
    func testSwitchingPagesRightAfterWriting() async throws {
        let server = EchoServer(.live)
        try await open(server)
        let strokes = handwriting(15)
        await write(strokes)
        try await Task.sleep(for: .milliseconds(60))
        let first = try XCTUnwrap(session)
        controller.closeSession()
        XCTAssertFalse(host.canvas.drawingGestureRecognizer.isEnabled, "no page, no ink")
        let other = EchoServer(.live)
        session = WritePageSession(pageId: "other-\(UUID().uuidString)", cache: WriteTileCache(snapshot: other.snapshot("other")), sync: other,
                                   queue: first.queue, directory: directory)
        controller.attach(session)
        try await settle()
        XCTAssertEqual(host.canvas.drawing.strokes.count, 0, "the next page starts from its own ink")
        await write(Array(strokes[0..<5]))
        try await settle(2.5)
        print("RAPID-INK switch: first page saved=\(server.strokes.count) of 15, second drawing=\(host.canvas.drawing.strokes.count) of 5, saved=\(other.strokes.count)")
        XCTAssertEqual(server.strokes.count, 15, "the first page's strokes reach the server though it is closed")
        XCTAssertEqual(host.canvas.drawing.strokes.count, 5)
        XCTAssertEqual(other.strokes.count, 5)
    }

    /// Hiding the last notebook closes its page with none to follow.
    func testClosingTheLastPageClearsTheGlass() async throws {
        let server = EchoServer(.quiet)
        try await open(server)
        await write(handwriting(5))
        try await settle()
        XCTAssertEqual(host.canvas.drawing.strokes.count, 5)
        let queue = try XCTUnwrap(session).queue
        controller.closeSession()
        host.clearPage()
        XCTAssertEqual(host.canvas.drawing.strokes.count, 0)
        try await drained(server)
        XCTAssertEqual(server.strokes.count, 5, "clearing the glass deletes nothing")
        session = WritePageSession(pageId: session.pageId, cache: WriteTileCache(snapshot: server.snapshot(session.pageId)), sync: server,
                                   queue: queue, directory: directory)
        controller.attach(session)
        XCTAssertEqual(host.canvas.drawing.strokes.count, 5, "the page comes back with its ink")
    }

    /// Scrolling toward the page's top left adds room there, which moves all the ink.
    func testPageGrowthDuringRapidStrokes() async throws {
        let server = EchoServer(.live)
        try await open(server)
        let origin = host.contentOrigin
        let strokes = handwriting(40)
        // Scrolls with the pen up, as a finger does: PencilKit drops the stroke under a
        // pen when code moves the page. In a short gap the growth is still waiting when
        // the next stroke starts. In a pause between words it happens just before.
        await write(strokes) { [self] i in
            guard i % 10 == 4 || i % 6 == 5 else { return }
            DispatchQueue.main.asyncAfter(deadline: .now() + (i % 10 == 4 ? 0.09 : 0.15)) { [self] in
                let o = host.canvas.contentOffset
                host.canvas.contentOffset = CGPoint(x: max(o.x - 260, 0), y: max(o.y - 260, 0))
            }
        }
        try await settle(1)
        try await drained(server)
        print("RAPID-INK grow: in=40 drawing=\(host.canvas.drawing.strokes.count) saved=\(server.strokes.count) origin \(origin) -> \(host.contentOrigin)")
        XCTAssertEqual(host.canvas.drawing.strokes.count, 40)
        XCTAssertEqual(server.strokes.count, 40)
        XCTAssertLessThan(host.contentOrigin.x, origin.x, "the page grew")
        for s in host.canvas.drawing.strokes {
            let at = s.path.first?.location.applying(s.transform) ?? .zero
            let page = CGPoint(x: at.x + host.contentOrigin.x, y: at.y + host.contentOrigin.y)
            XCTAssertTrue(server.strokes.contains { abs(($0.pts?[0][0] ?? 0) - page.x) < 0.1 && abs(($0.pts?[0][1] ?? 0) - page.y) < 0.1 }, "ink stays at its page point")
        }
    }

    /// Imported strokes have no seed or date. They were taken for copies of each
    /// other, saved again under new ids, and the rewrite dropped the pen's stroke.
    func testWritingOnAPageOfImportedStrokes() async throws {
        let imported = (0..<20).map { ink("01IMPORT\(100 + $0)", at: CGPoint(x: CGFloat(80 + $0 * 40), y: 700), seed: nil) }
        let server = EchoServer(.live, imported)
        try await open(server)
        let strokes = handwriting(20)
        await write(strokes)
        try await settle(1)
        try await drained(server)
        print("RAPID-INK import: in=20 visible=\(visible(strokes)) drawing=\(host.canvas.drawing.strokes.count) of 40 saved=\(server.strokes.count) of 40")
        XCTAssertEqual(visible(strokes), 20)
        XCTAssertEqual(host.canvas.drawing.strokes.count, 40)
        XCTAssertEqual(server.strokes.count, 40, "nothing is saved twice")
    }

    /// Writing while the page still glides to where a tap sent it.
    func testWritingWhileThePageMoves() async throws {
        let server = EchoServer(.live)
        try await open(server)
        await write(handwriting(4))
        try await settle()
        for round in 0..<4 {
            let o = host.canvas.contentOffset
            host.canvas.contentOffset = CGPoint(x: o.x + 500, y: o.y + 400)
            try await settle(0.4)
            if round % 2 == 0 { host.recenterOnContent() } else { host.scrollTo(page: CGPoint(x: 200, y: 200), animated: true) }
            try await settle(0.1)
            await write(handwriting(5, top: 300))
            try await settle()
            print("RAPID-INK moving page: \(round % 2 == 0 ? "recenter" : "jump") drawing=\(host.canvas.drawing.strokes.count) of \(4 + 5 * (round + 1)), zoom=\(host.canvas.zoomScale)")
        }
        try await drained(server)
        print("RAPID-INK moving page: in=24 drawing=\(host.canvas.drawing.strokes.count) saved=\(server.strokes.count)")
        XCTAssertEqual(host.canvas.drawing.strokes.count, 24)
        XCTAssertEqual(server.strokes.count, 24)
    }
}
