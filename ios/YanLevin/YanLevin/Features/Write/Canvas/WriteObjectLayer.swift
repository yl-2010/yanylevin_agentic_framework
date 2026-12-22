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
    /// Opens a URL from a text box. Tests replace this. The default is Safari.
    var openURL: (URL) -> Void = { url in
        #if DEBUG
        NSLog("[write-link] %@", url.absoluteString)
        #endif
        UIApplication.shared.open(url)
    }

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
        let color = WriteDrawingConverter.color(o.color ?? "#1c1c1e")
        if let linked = Self.linkedText(o.text ?? "", font: Self.font(o), color: color, alignment: Self.alignment(o.align)) {
            tv.attributedText = linked
            tv.typingAttributes = [.font: Self.font(o), .foregroundColor: color]
            tv.linkTextAttributes = [
                .foregroundColor: Self.linkColor,
                .underlineStyle: NSUnderlineStyle.single.rawValue,
            ]
        } else {
            tv.text = o.text
        }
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

    func textView(_ textView: UITextView, primaryActionFor textItem: UITextItem, defaultAction: UIAction) -> UIAction? {
        guard case .link(let url) = textItem.content else { return defaultAction }
        return UIAction { [weak self] _ in self?.openURL(url) }
    }

    func textViewDidChange(_ textView: UITextView) {
        guard var e = editing, e.view === textView else { return }
        let h = textView.sizeThatFits(CGSize(width: CGFloat(e.object.w ?? 320), height: .greatestFiniteMagnitude)).height
        e.object.h = Double(max(h, 28))
        editing = e
        textView.frame = frame(for: e.object)
    }

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        if let e = editing {
            let p = convert(point, to: e.view)
            return e.view.point(inside: p, with: event) ? e.view.hitTest(p, with: event) : nil
        }
        // A Pencil still draws through a URL. A finger or click on the glyphs follows it.
        if event?.allTouches?.contains(where: { $0.type == .pencil }) == true { return nil }
        for view in subviews.reversed() {
            guard let label = view as? WriteTextLabel, !label.isHidden, label.alpha > 0.01 else { continue }
            let local = convert(point, to: label)
            guard label.point(inside: local, with: event), label.url(at: local) != nil else { continue }
            return label
        }
        return nil
    }

    /// The URL under a point in this view, or nil when the point is on the other words.
    func linkURL(at point: CGPoint) -> URL? {
        guard editing == nil else { return nil }
        for view in subviews.reversed() {
            guard let label = view as? WriteTextLabel, !label.isHidden else { continue }
            let local = convert(point, to: label)
            guard label.bounds.contains(local) else { continue }
            if let url = label.url(at: local) { return url }
        }
        return nil
    }

    @discardableResult
    func openLink(at point: CGPoint) -> URL? {
        guard let url = linkURL(at: point) else { return nil }
        openURL(url)
        return url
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
            let color = WriteDrawingConverter.color(o.color ?? "#1c1c1e")
            let font = Self.font(o)
            let alignment = Self.alignment(o.align)
            if let linked = Self.linkedText(o.text ?? "", font: font, color: color, alignment: alignment) {
                let l = WriteTextLabel()
                l.numberOfLines = 0
                l.lineBreakMode = .byWordWrapping
                l.font = font
                l.textColor = color
                l.textAlignment = alignment
                l.attributedText = linked
                l.isUserInteractionEnabled = true
                l.onOpen = { [weak self] url in self?.openURL(url) }
                return l
            }
            let l = UILabel()
            l.numberOfLines = 0
            l.lineBreakMode = .byWordWrapping
            l.font = font
            l.textColor = color
            l.textAlignment = alignment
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

    /// Wrap width stays the stored box. Height is what UILabel lays out, which boundingRect underestimates.
    static func textBox(_ o: WriteObject) -> CGSize {
        let width = CGFloat(max(o.w ?? 320, 1))
        let height = CGFloat(o.h ?? 28)
        let text = o.text ?? ""
        guard !text.isEmpty else { return CGSize(width: width, height: height) }
        let probe = UILabel()
        probe.numberOfLines = 0
        probe.lineBreakMode = .byWordWrapping
        probe.font = font(o)
        probe.text = text
        let fit = probe.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        return CGSize(width: max(width, ceil(fit.width)), height: max(height, ceil(fit.height) + 1))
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

    static let linkColor = UIColor(red: 0, green: 122.0 / 255.0, blue: 1, alpha: 1)

    private static let linkPattern: NSRegularExpression = {
        let pattern = "(?i)(?:https?://|www\\.)[^\\s<>\"'\\[\\]{}]+"
        return try! NSRegularExpression(pattern: pattern)
    }()

    /// Plain text when there is no URL, so a box without one is unchanged.
    static func linkedText(_ text: String, font: UIFont, color: UIColor, alignment: NSTextAlignment) -> NSAttributedString? {
        let ns = text as NSString
        let matches = linkPattern.matches(in: text, range: NSRange(location: 0, length: ns.length))
        guard !matches.isEmpty else { return nil }
        let para = NSMutableParagraphStyle()
        para.alignment = alignment
        para.lineBreakMode = .byWordWrapping
        let base: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: color,
            .paragraphStyle: para,
        ]
        let out = NSMutableAttributedString(string: text, attributes: base)
        var found = false
        for match in matches {
            var range = match.range
            var raw = ns.substring(with: range)
            while let last = raw.last {
                let drop: Bool
                if ",.;:!?".contains(last) {
                    drop = true
                } else if last == ")" {
                    drop = raw.filter { $0 == ")" }.count > raw.filter { $0 == "(" }.count
                } else {
                    drop = false
                }
                guard drop else { break }
                raw.removeLast()
                range.length -= 1
            }
            guard range.length > 0 else { continue }
            let href = raw.range(of: "www.", options: [.anchored, .caseInsensitive]) != nil && raw.range(of: "http", options: [.anchored, .caseInsensitive]) == nil
                ? "https://\(raw)" : raw
            guard let parts = URLComponents(string: href),
                  let scheme = parts.scheme?.lowercased(),
                  scheme == "http" || scheme == "https",
                  let host = parts.host, !host.isEmpty,
                  let url = parts.url
            else { continue }
            var attrs = base
            attrs[.foregroundColor] = linkColor
            attrs[.underlineStyle] = NSUnderlineStyle.single.rawValue
            attrs[.link] = url
            out.setAttributes(attrs, range: range)
            found = true
        }
        return found ? out : nil
    }
}

/// A text box that contains a URL. Only the link glyphs take the touch.
final class WriteTextLabel: UILabel {
    var onOpen: ((URL) -> Void)?
    private var layoutStorage: NSTextStorage?
    private var layout: (manager: NSLayoutManager, container: NSTextContainer)?
    private var layoutWidth: CGFloat = -1

    override init(frame: CGRect) {
        super.init(frame: frame)
        let tap = UITapGestureRecognizer(target: self, action: #selector(tapped(_:)))
        addGestureRecognizer(tap)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override var attributedText: NSAttributedString? {
        didSet {
            layout = nil
            layoutStorage = nil
        }
    }

    func url(at local: CGPoint) -> URL? {
        guard let attr = attributedText, attr.length > 0, bounds.width > 1 else { return nil }
        let textRect = textRect(forBounds: bounds, limitedToNumberOfLines: numberOfLines)
        let point = CGPoint(x: local.x - textRect.minX, y: local.y - textRect.minY)
        let box = ensureLayout(attr, width: max(textRect.width, 1))
        var fraction: CGFloat = 0
        let glyph = box.manager.glyphIndex(for: point, in: box.container, fractionOfDistanceThroughGlyph: &fraction)
        let rect = box.manager.boundingRect(forGlyphRange: NSRange(location: glyph, length: 1), in: box.container)
        guard rect.insetBy(dx: -1, dy: -3).contains(point) else { return nil }
        let charIndex = box.manager.characterIndexForGlyph(at: glyph)
        guard charIndex < attr.length else { return nil }
        return attr.attribute(.link, at: charIndex, effectiveRange: nil) as? URL
    }

    @objc private func tapped(_ g: UITapGestureRecognizer) {
        guard let url = url(at: g.location(in: self)) else { return }
        onOpen?(url)
    }

    private func ensureLayout(_ attr: NSAttributedString, width: CGFloat) -> (manager: NSLayoutManager, container: NSTextContainer) {
        if let layout, abs(layoutWidth - width) < 0.5 { return layout }
        let storage = NSTextStorage(attributedString: attr)
        let manager = NSLayoutManager()
        let container = NSTextContainer(size: CGSize(width: width, height: .greatestFiniteMagnitude))
        container.lineFragmentPadding = 0
        container.lineBreakMode = lineBreakMode
        container.maximumNumberOfLines = numberOfLines
        manager.addTextContainer(container)
        storage.addLayoutManager(manager)
        manager.ensureLayout(for: container)
        layoutStorage = storage
        layout = (manager, container)
        layoutWidth = width
        return (manager, container)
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
