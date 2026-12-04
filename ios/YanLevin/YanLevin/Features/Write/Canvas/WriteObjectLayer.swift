import PDFKit
import UIKit

/// Where asset bytes come from: `GET /api/home/write/pages/:id/assets/:assetId`, or the demo.
protocol WriteAssetSource: AnyObject {
    func assetData(pageId: String, assetId: String) async -> Data?
}

final class WriteRemoteAssets: WriteAssetSource {
    private let apiBase: URL
    private let token: () async -> String?
    private var cache: [String: Data] = [:]

    init(apiBase: URL, token: @escaping () async -> String?) {
        self.apiBase = apiBase
        self.token = token
    }

    func assetData(pageId: String, assetId: String) async -> Data? {
        let key = "\(pageId)/\(assetId)"
        if let hit = cache[key] { return hit }
        var req = URLRequest(url: apiBase.appendingPathComponent("api/home/write/pages/\(pageId)/assets/\(assetId)"))
        if let t = await token() { req.setValue("Bearer \(t)", forHTTPHeaderField: "Authorization") }
        guard let (data, resp) = try? await URLSession.shared.data(for: req),
              (resp as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        cache[key] = data
        return data
    }
}

/// Objects under the ink, in canvas points: PDF pages, images, shapes, text.
@MainActor
final class WriteObjectLayerView: UIView, UITextViewDelegate {
    weak var assets: WriteAssetSource?
    var pageId: String?
    var onCommitText: ((WriteObject?) -> Void)?
    var onEditingChanged: ((Bool) -> Void)?

    private var views: [String: UIView] = [:]
    private var objects: [String: WriteObject] = [:]
    private var origin: CGPoint = .zero
    private var editing: (object: WriteObject, view: UITextView)?

    func reload(_ list: [WriteObject], origin: CGPoint) {
        views.values.forEach { $0.removeFromSuperview() }
        views = [:]
        objects = [:]
        self.origin = origin
        for o in list.sorted(by: WriteTileCache.zOrder) { upsert(o, origin: origin, animated: false, glow: nil) }
    }

    func shift(origin: CGPoint) {
        self.origin = origin
        for (id, o) in objects { views[id]?.frame = frame(for: o) }
        if let e = editing { e.view.frame = frame(for: e.object) }
    }

    func upsert(_ o: WriteObject, origin: CGPoint, animated: Bool, glow: UIColor?) {
        self.origin = origin
        guard !o.isDeleted else { remove(o.id); return }
        if editing?.object.id == o.id { return }
        let old = objects[o.id]
        objects[o.id] = o
        if let v = views[o.id], let old, sameContent(old, o) {
            v.frame = frame(for: o)
        } else {
            views[o.id]?.removeFromSuperview()
            guard let v = makeView(o) else { return }
            v.frame = frame(for: o)
            views[o.id] = v
            insert(v, z: o.z)
        }
        guard let v = views[o.id] else { return }
        if animated {
            v.alpha = 0
            UIView.animate(withDuration: 0.3) { v.alpha = 1 }
        }
        if let glow {
            v.layer.shadowColor = glow.cgColor
            v.layer.shadowRadius = 10
            v.layer.shadowOffset = .zero
            v.layer.shadowOpacity = 0.8
            DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                let fade = CABasicAnimation(keyPath: "shadowOpacity")
                fade.fromValue = 0.8
                fade.toValue = 0
                fade.duration = 0.6
                v.layer.add(fade, forKey: "glow")
                v.layer.shadowOpacity = 0
            }
        }
    }

    func remove(_ id: String) {
        views.removeValue(forKey: id)?.removeFromSuperview()
        objects[id] = nil
    }

    func textObject(atPage p: CGPoint) -> WriteObject? {
        objects.values
            .filter { $0.type == .text && $0.locked != true }
            .sorted(by: WriteTileCache.zOrder)
            .last { o in
                guard let x = o.x, let y = o.y else { return false }
                return CGRect(x: x, y: y, width: o.w ?? 320, height: max(o.h ?? 28, 28)).insetBy(dx: -8, dy: -8).contains(p)
            }
    }

    /// Topmost text box, shape, image, or PDF page under `p`, and its frame in this view.
    func object(atPage p: CGPoint) -> (object: WriteObject, frame: CGRect)? {
        guard let o = objects.values
            .filter({ [.text, .shape, .image, .pdf].contains($0.type) && Self.pageFrame($0).contains(p) })
            .sorted(by: WriteTileCache.zOrder)
            .last
        else { return nil }
        return (o, frame(for: o))
    }

    // MARK: Text editing

    func beginEditing(_ o: WriteObject, origin: CGPoint, isNew: Bool = false) {
        endEditing()
        self.origin = origin
        views[o.id]?.isHidden = true
        let tv = UITextView()
        tv.backgroundColor = UIColor.systemBackground.withAlphaComponent(0.001)
        tv.textContainerInset = .zero
        tv.textContainer.lineFragmentPadding = 0
        tv.isScrollEnabled = false
        tv.font = Self.font(o)
        tv.textColor = WriteDrawingConverter.color(o.color ?? "#1c1c1e")
        tv.textAlignment = Self.alignment(o.align)
        tv.text = o.text
        tv.delegate = self
        tv.layer.borderColor = UIColor.systemBlue.withAlphaComponent(0.35).cgColor
        tv.layer.borderWidth = 1
        tv.layer.cornerRadius = 4
        tv.frame = frame(for: o)
        addSubview(tv)
        editing = (o, tv)
        tv.becomeFirstResponder()
        onEditingChanged?(true)
    }

    func endEditing() {
        guard let e = editing else { return }
        editing = nil
        var o = e.object
        o.text = e.view.text
        o.h = Double(ceil(e.view.sizeThatFits(CGSize(width: CGFloat(o.w ?? 320), height: .greatestFiniteMagnitude)).height))
        e.view.removeFromSuperview()
        views[o.id]?.isHidden = false
        onEditingChanged?(false)
        onCommitText?(o)
    }

    func textViewDidEndEditing(_ textView: UITextView) {
        if editing?.view === textView { endEditing() }
    }

    func textViewDidChange(_ textView: UITextView) {
        guard var e = editing, e.view === textView else { return }
        let h = textView.sizeThatFits(CGSize(width: CGFloat(e.object.w ?? 320), height: .greatestFiniteMagnitude)).height
        e.object.h = Double(max(h, 28))
        editing = e
        textView.frame = frame(for: e.object)
    }

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard let e = editing else { return nil }
        let p = convert(point, to: e.view)
        return e.view.point(inside: p, with: event) ? e.view.hitTest(p, with: event) : nil
    }

    // MARK: Building views

    private func insert(_ v: UIView, z: String?) {
        let after = subviews.last { sub in
            guard let id = views.first(where: { $0.value === sub })?.key, let oz = objects[id]?.z else { return false }
            return oz <= (z ?? "")
        }
        if let after { insertSubview(v, aboveSubview: after) } else { insertSubview(v, at: 0) }
    }

    private func sameContent(_ a: WriteObject, _ b: WriteObject) -> Bool {
        a.type == b.type && a.asset == b.asset && a.page == b.page && a.text == b.text && a.kind == b.kind
            && a.points == b.points && a.color == b.color && a.stroke == b.stroke && a.fill == b.fill
            && a.font == b.font && a.size == b.size && a.w == b.w && a.h == b.h && a.width == b.width
    }

    private func frame(for o: WriteObject) -> CGRect {
        var rect = Self.pageFrame(o).offsetBy(dx: -origin.x, dy: -origin.y)
        if o.type == .text {
            let box = Self.textBox(o)
            rect.size = box
        }
        return rect
    }

    /// The object's frame in page points. Line shapes pad their points by the stroke width.
    static func pageFrame(_ o: WriteObject) -> CGRect {
        if let x = o.x, let y = o.y {
            return CGRect(x: x, y: y, width: o.w ?? 320, height: o.h ?? 28)
        }
        if let pts = o.points, !pts.isEmpty {
            let r = pts.reduce(CGRect.null) { acc, p in
                p.count >= 2 ? acc.union(CGRect(x: p[0], y: p[1], width: 0, height: 0)) : acc
            }
            let pad = CGFloat(max(o.width ?? 2, 2)) * 6
            return r.insetBy(dx: -pad, dy: -pad)
        }
        return WriteCanvasGeometry.rect(o.bbox) ?? .zero
    }

    private func makeView(_ o: WriteObject) -> UIView? {
        switch o.type {
        case .text:
            let l = UILabel()
            l.numberOfLines = 0
            l.lineBreakMode = .byWordWrapping
            l.font = Self.font(o)
            l.textColor = WriteDrawingConverter.color(o.color ?? "#1c1c1e")
            l.textAlignment = Self.alignment(o.align)
            l.text = o.text
            return l
        case .shape:
            return WriteShapeView(o)
        case .image:
            let v = UIImageView()
            v.contentMode = .scaleToFill
            load(o) { data in v.image = UIImage(data: data) }
            return v
        case .pdf:
            let v = WritePDFPageView()
            load(o) { data in
                v.page = PDFDocument(data: data)?.page(at: max(0, o.page ?? 0))
            }
            return v
        case .stroke, .unknown:
            return nil
        }
    }

    private func load(_ o: WriteObject, then: @escaping @MainActor (Data) -> Void) {
        guard let asset = o.asset, let pageId else { return }
        Task { [weak self] in
            guard let data = await self?.assets?.assetData(pageId: pageId, assetId: asset) else { return }
            then(data)
        }
    }

    /// Wrap width stays the stored box. Height grows so a short box cannot end the line with "...".
    static func textBox(_ o: WriteObject) -> CGSize {
        let width = CGFloat(max(o.w ?? 320, 1))
        let height = CGFloat(o.h ?? 28)
        let text = o.text ?? ""
        guard !text.isEmpty else { return CGSize(width: width, height: height) }
        let measured = (text as NSString).boundingRect(
            with: CGSize(width: width, height: .greatestFiniteMagnitude),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: [.font: font(o)],
            context: nil
        )
        return CGSize(width: max(width, ceil(measured.width)), height: max(height, ceil(measured.height) + 2))
    }

    static func font(_ o: WriteObject) -> UIFont {
        let size = CGFloat(o.size ?? 18)
        if let name = o.font, name != "SF Pro", let f = UIFont(name: name, size: size) { return f }
        return .systemFont(ofSize: size)
    }

    static func alignment(_ a: String?) -> NSTextAlignment {
        switch a {
        case "center": return .center
        case "right": return .right
        default: return .left
        }
    }
}

/// One placed PDF page, drawn as vectors in tiles so zoom stays sharp.
final class WritePDFPageView: UIView {
    override class var layerClass: AnyClass { CATiledLayer.self }

    var page: PDFPage? {
        didSet { setNeedsDisplay() }
    }

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .white
        isOpaque = true
        layer.borderColor = UIColor(white: 0, alpha: 0.12).cgColor
        layer.borderWidth = 0.5
        if let tiled = layer as? CATiledLayer {
            tiled.levelsOfDetail = 4
            tiled.levelsOfDetailBias = 5
            tiled.tileSize = CGSize(width: 512, height: 512)
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override func draw(_ rect: CGRect) {
        guard let ctx = UIGraphicsGetCurrentContext(), let ref = page?.pageRef else { return }
        let box = ref.getBoxRect(.mediaBox)
        guard box.width > 0, box.height > 0 else { return }
        ctx.setFillColor(UIColor.white.cgColor)
        ctx.fill(rect)
        ctx.translateBy(x: 0, y: bounds.height)
        ctx.scaleBy(x: bounds.width / box.width, y: -bounds.height / box.height)
        ctx.translateBy(x: -box.minX, y: -box.minY)
        ctx.drawPDFPage(ref)
    }
}

/// `rect` and `ellipse` use the frame; `line`, `arrow`, and `polyline` use `points`.
final class WriteShapeView: UIView {
    private let shape = CAShapeLayer()
    private let object: WriteObject

    init(_ o: WriteObject) {
        object = o
        super.init(frame: .zero)
        isOpaque = false
        backgroundColor = .clear
        shape.strokeColor = WriteDrawingConverter.color(o.stroke ?? o.color ?? "#1c1c1e").cgColor
        shape.fillColor = o.fill.map { WriteDrawingConverter.color($0).cgColor }
        shape.lineWidth = CGFloat(o.width ?? 2)
        shape.lineCap = .round
        shape.lineJoin = .round
        layer.addSublayer(shape)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override func layoutSubviews() {
        super.layoutSubviews()
        shape.frame = bounds
        shape.path = path().cgPath
    }

    private func path() -> UIBezierPath {
        switch object.kind {
        case "ellipse":
            return UIBezierPath(ovalIn: bounds)
        case "rect":
            return UIBezierPath(rect: bounds)
        default:
            let p = UIBezierPath()
            let pts = (object.points ?? []).compactMap { $0.count >= 2 ? CGPoint(x: $0[0], y: $0[1]) : nil }
            guard let first = pts.first else { return p }
            // Points are page coordinates; the view's frame is the object's page frame.
            let frameOrigin = WriteObjectLayerView.pageFrame(object).origin
            func toLocal(_ q: CGPoint) -> CGPoint { CGPoint(x: q.x - frameOrigin.x, y: q.y - frameOrigin.y) }
            p.move(to: toLocal(first))
            for q in pts.dropFirst() { p.addLine(to: toLocal(q)) }
            if object.kind == "arrow", pts.count >= 2 {
                let a = toLocal(pts[pts.count - 2]), b = toLocal(pts[pts.count - 1])
                let angle = atan2(b.y - a.y, b.x - a.x)
                let len = max(10, shape.lineWidth * 5)
                for side in [-1.0, 1.0] {
                    let t = angle + .pi - side * .pi / 7
                    p.move(to: b)
                    p.addLine(to: CGPoint(x: b.x + cos(t) * len, y: b.y + sin(t) * len))
                }
            }
            return p
        }
    }
}
