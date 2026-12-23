import Foundation
import UIKit

/// Simulator-only test switches, read from the launch environment
/// (`SIMCTL_CHILD_<NAME>=…` with `xcrun simctl launch`) or as a launch argument
/// (`-<NAME> 1`). All off by default.
///
/// - `WRITE_CANVAS_DEMO=1`: an in-memory page server with sample ink, text, shapes, an image, and a PDF page.
/// - `WRITE_CANVAS_DEMO_AGENT=draw|move|move-undo|agentic|agentic-ask|grow`: 1.5 s after opening, play an agent
///   draw-on, an agent move of Yan's stroke (ghost and Undo chip), an agentic-pen batch, that batch's Ask, or grow the canvas.
/// - `WRITE_SPIKE_STROKES=20000`: seed that many strokes and log load time and memory.
/// - `WRITE_CANVAS_ANY_INPUT=1`: let a finger or the mouse draw.
/// - `WRITE_CANVAS_PENCIL_ONLY=1`: only a Pencil draws and a finger scrolls, as on an iPad with
///   "Only Draw with Apple Pencil" on. The simulator has no Pencil, so its default lets a finger draw.
/// - `WRITE_CANVAS_FIXED=1`: the fixed 100,000 pt square instead of growing content.
@MainActor
final class WriteCanvasDemo: WriteSyncing, WriteAssetSource {
    private static func flag(_ name: String) -> String? {
        ProcessInfo.processInfo.environment[name] ?? UserDefaults.standard.string(forKey: name)
    }
    static let isEnabled = flag("WRITE_CANVAS_DEMO") == "1" || spikeStrokes > 0
    static let anyInput = flag("WRITE_CANVAS_ANY_INPUT") == "1"
    static let pencilOnly = flag("WRITE_CANVAS_PENCIL_ONLY") == "1"
    static let fixedExtent = flag("WRITE_CANVAS_FIXED") == "1"
    static let spikeStrokes = Int(flag("WRITE_SPIKE_STROKES") ?? "") ?? 0
    static let agentScript = flag("WRITE_CANVAS_DEMO_AGENT")
    static let shared: WriteCanvasDemo? = isEnabled ? WriteCanvasDemo() : nil

    private var page: WritePage
    private var objects: [String: WriteObject] = [:]
    private var rev = 1
    private var journal: [WriteJournalOp] = []
    private var calls: [(call: String, by: String, before: [String: WriteObject?])] = []

    private init() {
        page = WritePage(schema: 1, id: "demo", title: "Demo", rev: 1, home: [-40, -60, 1])
        for o in Self.sample() { objects[o.id] = o }
        if Self.spikeStrokes > 0 {
            for o in Self.spike(Self.spikeStrokes) { objects[o.id] = o }
        }
    }

    // MARK: WriteSyncing

    func openPage(_ pageId: String) async throws -> WritePageSnapshot {
        page.id = pageId
        page.rev = rev
        var tiles: [WriteTileKey: WriteTile] = [:]
        for o in objects.values {
            let key = WriteTileKey(object: o) ?? WriteTileKey(tx: 0, ty: 0)
            tiles[key, default: WriteTile(key: key, rev: rev)].objects.append(o)
        }
        return WritePageSnapshot(page: page, tiles: Array(tiles.values))
    }

    func tiles(_ pageId: String, keys: [WriteTileKey]) async throws -> [WriteTile] { [] }

    func opsSince(_ pageId: String, rev since: Int) async throws -> WriteOpsSince {
        WriteOpsSince(rev: rev, ops: journal.filter { ($0.rev ?? 0) > since })
    }

    func postOps(_ pageId: String, _ request: WriteOpsRequest) async throws -> WriteOpsResult {
        record(call: request.call ?? WriteCallID.newGesture(), by: WriteAuthor.iPad, ops: request.ops, journalize: false)
        return WriteOpsResult(ok: true, rev: rev, call: request.call)
    }

    func undo(_ pageId: String, _ request: WriteUndoRequest) async throws -> WriteUndoResult {
        let index: Int?
        if let call = request.call {
            index = calls.lastIndex { $0.call == call }
        } else {
            index = calls.lastIndex { $0.by == request.by }
        }
        guard let index else { return WriteUndoResult(ok: true, undid: nil, call: nil, rev: rev) }
        let target = calls.remove(at: index)
        let ops: [WriteOp] = target.before.map { id, old in old.map { .put($0) } ?? .del(id) }
        let undoCall = WriteCallID.undoCall(of: target.call)
        record(call: undoCall, by: WriteAuthor.iPad, ops: ops, journalize: true)
        return WriteUndoResult(ok: true, undid: target.call, call: undoCall, rev: rev)
    }

    func history(_ pageId: String, by: String?, since: String?, limit: Int?) async throws -> [WriteHistoryCall] { [] }

    private func record(call: String, by: String, ops: [WriteOp], journalize: Bool) {
        var before: [String: WriteObject?] = [:]
        for op in ops {
            rev += 1
            let id = op.objectId
            if before[id] == nil { before[id] = .some(objects[id]) }
            switch op {
            case .put(var o, _):
                o.rev = rev
                objects[id] = o
                if journalize { journal.append(WriteJournalOp(rev: rev, call: call, by: by, op: .put(o))) }
            case .del(let id, _):
                objects[id] = nil
                if journalize { journal.append(WriteJournalOp(rev: rev, call: call, by: by, op: .del(id))) }
            }
        }
        calls.append((call, by, before))
    }

    // MARK: Agent script

    /// Plays an agent edit through the real path: journal, SSE `write` event, `ops?since`.
    func agentEdit(_ ops: [WriteOp], pageId: String) {
        let by = "agent:demo"
        record(call: "agent:demo:\(WriteULID.make())", by: by, ops: ops, journalize: true)
        let event = #"{"type":"write","pageId":"\#(pageId)","rev":\#(rev),"by":"\#(by)"}"#
        WriteLiveEvents.ingest(event)
    }

    static func runScript(controller: WriteCanvasController) {
        guard let demo = shared, let script = agentScript, let pageId = controller.session?.pageId else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
            switch script {
            case "move", "move-undo":
                guard var o = demo.objects["01DEMO00INK0000000000000A"], let pts = o.pts else { return }
                o.pts = pts.map { [$0[0] + 60, $0[1] + 150] + Array($0.dropFirst(2)) }
                if let b = o.bbox { o.bbox = [b[0] + 60, b[1] + 150, b[2] + 60, b[3] + 150] }
                o.by = "agent:demo"
                demo.agentEdit([.put(o)], pageId: pageId)
                guard script == "move-undo" else { return }
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) {
                    if let chip = controller.undoChips.first { controller.undoAgentEdit(chip) }
                }
            case "agentic":
                controller.host?.debugDrawAgentic()
            case "agentic-ask":
                controller.host?.debugDrawAgentic()
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.45) {
                    controller.askAgent()
                }
            case "grow":
                controller.host?.debugScrollAround()
            default:
                var s = stroke("01DEMO00AGENT00000000000A", color: "#1f5fbf", width: 2.5, by: "agent:demo") { t in
                    CGPoint(x: 640 + t * 300, y: 300 + sin(t * .pi * 3) * 30)
                }
                s.z = "z0"
                var note = WriteObject(id: "01DEMO00AGENTTEXT0000000A", type: .text)
                note.x = 640; note.y = 360; note.w = 320; note.h = 52
                note.text = "τ = r × F = 0.4 m × 12 N = 4.8 N·m"
                note.size = 20; note.color = "#1f5fbf"; note.by = "agent:demo"; note.z = "z1"
                note.bbox = [640, 360, 960, 412]
                demo.agentEdit([.put(s), .put(note)], pageId: pageId)
            }
        }
    }

    // MARK: Assets

    func assetData(pageId: String, assetId: String) async -> Data? {
        switch assetId {
        case "demo-image": return Self.chartPNG()
        case "demo-pdf": return Self.problemPDF()
        default: return nil
        }
    }

    // MARK: Sample content

    static func stroke(_ id: String, color: String, width: Double, by: String = WriteAuthor.iPad, ink: String = "pen", steps: Int = 48, _ f: (Double) -> CGPoint) -> WriteObject {
        var o = WriteObject(id: id, type: .stroke)
        o.ink = ink
        o.color = color
        o.width = width
        o.by = by
        o.seed = UInt32(truncatingIfNeeded: id.hashValue)
        o.t0 = WriteDrawingConverter.isoString(Date(timeIntervalSince1970: 1_790_000_000 + Double(abs(id.hashValue % 100_000))))
        let pts = (0...steps).map { i -> [Double] in
            let p = f(Double(i) / Double(steps))
            return [Double(p.x), Double(p.y), 0.5 + 0.3 * sin(Double(i) / 4)]
        }
        o.pts = pts
        o.dt = (0...steps).map { Double($0) * 8 }
        let xs = pts.map { $0[0] }, ys = pts.map { $0[1] }
        o.bbox = [xs.min()! - width, ys.min()! - width, xs.max()! + width, ys.max()! + width]
        o.z = "a\(id.suffix(2))"
        return o
    }

    private static func sample() -> [WriteObject] {
        var list: [WriteObject] = []
        var pdf = WriteObject(id: "01DEMO00PDF00000000000000", type: .pdf)
        pdf.asset = "demo-pdf"; pdf.page = 0; pdf.x = 0; pdf.y = 0; pdf.w = 560; pdf.h = 300; pdf.locked = true; pdf.z = "0"
        pdf.bbox = [0, 0, 560, 300]
        list.append(pdf)

        list.append(stroke("01DEMO00INK0000000000000A", color: "#1c1c1e", width: 2.5) { t in
            CGPoint(x: 60 + t * 180, y: 380 + sin(t * .pi * 4) * 16)
        })
        list.append(stroke("01DEMO00INK0000000000000B", color: "#1c1c1e", width: 2.5) { t in
            let a = t * .pi * 2
            return CGPoint(x: 340 + cos(a) * 46, y: 392 + sin(a) * 30)
        })
        list.append(stroke("01DEMO00INK0000000000000C", color: "#c62828", width: 4) { t in
            CGPoint(x: 60 + t * 420, y: 450 + t * 6)
        })
        list.append(stroke("01DEMO00INK0000000000000D", color: "#ffd60a59", width: 18, ink: "marker") { t in
            CGPoint(x: 40 + t * 240, y: 130)
        })

        var arrow = WriteObject(id: "01DEMO00ARROW000000000000", type: .shape)
        arrow.kind = "arrow"; arrow.points = [[420, 560], [600, 640]]; arrow.stroke = "#e8590c"; arrow.width = 2.5; arrow.z = "b0"
        arrow.bbox = [420, 560, 600, 640]
        list.append(arrow)

        var box = WriteObject(id: "01DEMO00RECT0000000000000", type: .shape)
        box.kind = "rect"; box.x = 60; box.y = 520; box.w = 300; box.h = 160; box.stroke = "#8e8e93"; box.width = 1.5; box.z = "b1"
        box.bbox = [60, 520, 360, 680]
        list.append(box)

        var label = WriteObject(id: "01DEMO00TEXT0000000000000", type: .text)
        label.x = 76; label.y = 536; label.w = 268; label.h = 60; label.text = "Free body diagram: F at 0.4 m from the pivot"
        label.size = 18; label.color = "#1c1c1e"; label.z = "b2"; label.by = WriteAuthor.iPad
        label.bbox = [76, 536, 344, 596]
        list.append(label)

        var link = WriteObject(id: "01DEMO00LINK0000000000000", type: .text)
        link.x = 640; link.y = 400; link.w = 320; link.h = 52
        link.text = "Watch [the torque lesson on example.com](https://example.com/lesson) before problem 3."
        link.size = 20; link.color = "#1c1c1e"; link.z = "b4"; link.by = "agent:demo"
        link.bbox = [640, 400, 960, 452]
        list.append(link)

        var image = WriteObject(id: "01DEMO00IMAGE000000000000", type: .image)
        image.asset = "demo-image"; image.x = 640; image.y = 480; image.w = 320; image.h = 200; image.z = "b3"; image.by = "agent:demo"
        image.bbox = [640, 480, 960, 680]
        list.append(image)
        return list
    }

    private static func spike(_ n: Int) -> [WriteObject] {
        var g = SystemRandomNumberGenerator()
        return (0..<n).map { i in
            let cx = Double.random(in: -4000...8000, using: &g), cy = Double.random(in: -4000...12000, using: &g)
            let id = String(format: "01SPIKE%019d", i)
            return stroke(id, color: "#1c1c1e", width: 2, steps: 30) { t in
                CGPoint(x: cx + t * 40, y: cy + sin(t * 9 + Double(i)) * 6)
            }
        }
    }

    private static func chartPNG() -> Data? {
        let size = CGSize(width: 640, height: 400)
        let img = UIGraphicsImageRenderer(size: size).image { ctx in
            UIColor(white: 0.97, alpha: 1).setFill()
            ctx.fill(CGRect(origin: .zero, size: size))
            let bars: [CGFloat] = [0.3, 0.55, 0.42, 0.8, 0.66]
            for (i, h) in bars.enumerated() {
                UIColor(red: 0.12, green: 0.37, blue: 0.75, alpha: 0.85).setFill()
                ctx.fill(CGRect(x: 60 + CGFloat(i) * 110, y: size.height - 40 - h * 300, width: 70, height: h * 300))
            }
            UIColor.darkGray.setFill()
            ctx.fill(CGRect(x: 40, y: size.height - 40, width: size.width - 80, height: 2))
        }
        return img.pngData()
    }

    static func problemPDF() -> Data {
        let bounds = CGRect(x: 0, y: 0, width: 560, height: 300)
        return UIGraphicsPDFRenderer(bounds: bounds).pdfData { ctx in
            ctx.beginPage()
            let title: [NSAttributedString.Key: Any] = [.font: UIFont.boldSystemFont(ofSize: 18)]
            let body: [NSAttributedString.Key: Any] = [.font: UIFont.systemFont(ofSize: 14)]
            ("Problem 3" as NSString).draw(at: CGPoint(x: 24, y: 20), withAttributes: title)
            ("A 12 N force acts 0.4 m from the pivot at 90°. Find the torque about the pivot, then the angular acceleration if I = 0.08 kg·m²." as NSString)
                .draw(in: CGRect(x: 24, y: 52, width: 512, height: 80), withAttributes: body)
            let link = CGRect(x: 24, y: 262, width: 150, height: 20)
            ("Course description" as NSString).draw(in: link, withAttributes: [
                .font: UIFont.systemFont(ofSize: 14),
                .foregroundColor: UIColor.systemBlue,
                .underlineStyle: NSUnderlineStyle.single.rawValue,
            ])
            // `setURL` counts from the bottom of the page, unlike the drawing calls.
            ctx.setURL(
                URL(string: "https://example.com/ced")!,
                for: CGRect(x: link.minX, y: bounds.height - link.maxY, width: link.width, height: link.height)
            )
            let path = UIBezierPath()
            path.move(to: CGPoint(x: 60, y: 230)); path.addLine(to: CGPoint(x: 360, y: 230))
            path.lineWidth = 3
            UIColor.black.setStroke()
            path.stroke()
            UIBezierPath(ovalIn: CGRect(x: 54, y: 224, width: 12, height: 12)).fill()
        }
    }
}
