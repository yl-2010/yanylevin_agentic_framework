import UIKit

/// Picker art for the custom tools, drawn to match the stock PencilKit barrels:
/// a 23 pt shaded cylinder, a long cone, an ink-colored nib, and a 3 pt color band.
/// Each image carries a light and a dark variant so the picker swaps them itself.
enum WriteToolArt {
    /// PencilKit asks for at least 150 pt. Shorter art is scaled up in the squeeze palette and looks fat.
    /// The tip stays at the top so it lines up with the stock pen's; the tray crops the bottom.
    static let size = CGSize(width: 36, height: 156)
    private static let left: CGFloat = 6.5, right: CGFloat = 29.5, mid: CGFloat = 18
    private static let band = CGRect(x: 6.5, y: 51, width: 23, height: 3)

    /// The agentic pen: the stock pen's profile on a barrel washed with the agent accent,
    /// with a sparkle etched in that accent.
    static func agenticPen(ink: UIColor, accentLight: UIColor, accentDark: UIColor) -> UIImage {
        let tint = UIColor(WriteInkDefaults.highlighter(fromAccent: WriteRGB(accentLight)))
        return variants { dark in
            let outline = penSilhouette()
            drawBarrel(outline, dark: dark, wash: dark ? accentDark : tint)
            drawInk(ink, in: outline, rect: CGRect(x: 0, y: 0, width: size.width, height: 14.5), across: (mid - 3.6)...(mid + 3.6), dark: dark)
            drawInk(ink, in: outline, rect: band, across: left...right, dark: dark)
            etch(symbol: "sparkle", pointSize: 12, center: CGPoint(x: mid, y: 68), color: dark ? accentDark : accentLight, dark: dark)
        }
    }

    /// The text tool: the fineliner's stepped profile with a text-cursor nib, and Aa etched
    /// like the marker's width label.
    static func textTool(ink: UIColor) -> UIImage {
        variants { dark in
            let outline = textSilhouette()
            drawBarrel(outline, dark: dark, wash: nil)
            drawCollar(dark: dark)
            drawCursorNib(ink, dark: dark)
            drawInk(ink, in: outline, rect: band, across: left...right, dark: dark)
            etch(text: "Aa", center: CGPoint(x: mid, y: 68), dark: dark)
        }
    }

    // MARK: Shapes

    /// A narrow nib, then a long taper that softens into the barrel above the band.
    private static func penSilhouette() -> UIBezierPath {
        let shoulder: CGFloat = 42
        let p = UIBezierPath()
        p.move(to: CGPoint(x: mid - 0.9, y: 4.6))
        p.addQuadCurve(to: CGPoint(x: mid + 0.9, y: 4.6), controlPoint: CGPoint(x: mid, y: 3.2))
        p.addLine(to: CGPoint(x: mid + 3.6, y: 14.5))
        p.addCurve(to: CGPoint(x: right, y: shoulder), controlPoint1: CGPoint(x: mid + 6.5, y: 25), controlPoint2: CGPoint(x: right, y: 33))
        p.addLine(to: CGPoint(x: right, y: size.height))
        p.addLine(to: CGPoint(x: left, y: size.height))
        p.addLine(to: CGPoint(x: left, y: shoulder))
        p.addCurve(to: CGPoint(x: mid - 3.6, y: 14.5), controlPoint1: CGPoint(x: left, y: 33), controlPoint2: CGPoint(x: mid - 6.5, y: 25))
        p.close()
        return p
    }

    /// A 14 pt step above the barrel, like the stock fineliner, topped by the collar.
    private static func textSilhouette() -> UIBezierPath {
        let stepTop: CGFloat = 30, stepBottom: CGFloat = 38, shoulder: CGFloat = 45
        let p = UIBezierPath()
        p.move(to: CGPoint(x: mid - 7, y: stepTop + 2))
        p.addQuadCurve(to: CGPoint(x: mid - 5, y: stepTop), controlPoint: CGPoint(x: mid - 7, y: stepTop))
        p.addLine(to: CGPoint(x: mid + 5, y: stepTop))
        p.addQuadCurve(to: CGPoint(x: mid + 7, y: stepTop + 2), controlPoint: CGPoint(x: mid + 7, y: stepTop))
        p.addLine(to: CGPoint(x: mid + 7, y: stepBottom))
        p.addCurve(to: CGPoint(x: right, y: shoulder), controlPoint1: CGPoint(x: mid + 7, y: 41), controlPoint2: CGPoint(x: right, y: 41))
        p.addLine(to: CGPoint(x: right, y: size.height))
        p.addLine(to: CGPoint(x: left, y: size.height))
        p.addLine(to: CGPoint(x: left, y: shoulder))
        p.addCurve(to: CGPoint(x: mid - 7, y: stepBottom), controlPoint1: CGPoint(x: left, y: 41), controlPoint2: CGPoint(x: mid - 7, y: 41))
        p.close()
        return p
    }

    // MARK: Painting

    /// Gray levels sampled across the stock pen barrel, left to right.
    private static func barrelStops(dark: Bool) -> [(CGFloat, CGFloat)] {
        dark
            ? [(0, 0.22), (0.15, 0.12), (0.45, 0.18), (0.7, 0.25), (0.9, 0.15), (1, 0.2)]
            : [(0, 0.9), (0.2, 0.86), (0.45, 0.93), (0.68, 0.975), (0.88, 0.92), (1, 0.86)]
    }

    private static func cylinder(_ stops: [(CGFloat, UIColor)], in rect: CGRect) {
        guard let ctx = UIGraphicsGetCurrentContext(),
              let gradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(),
                                        colors: stops.map(\.1.cgColor) as CFArray,
                                        locations: stops.map(\.0))
        else { return }
        ctx.drawLinearGradient(gradient, start: CGPoint(x: rect.minX, y: 0), end: CGPoint(x: rect.maxX, y: 0), options: [])
    }

    /// `wash` tints the barrel while keeping its shading: multiplied on the white barrel, laid over the dark one.
    private static func drawBarrel(_ outline: UIBezierPath, dark: Bool, wash: UIColor?) {
        guard let ctx = UIGraphicsGetCurrentContext() else { return }
        ctx.saveGState()
        outline.addClip()
        cylinder(barrelStops(dark: dark).map { ($0.0, UIColor(white: $0.1, alpha: 1)) },
                 in: CGRect(x: left, y: 0, width: right - left, height: size.height))
        if let wash {
            wash.withAlphaComponent(dark ? 0.1 : 0.45).setFill()
            UIRectFillUsingBlendMode(CGRect(origin: .zero, size: size), dark ? .normal : .multiply)
        }
        ctx.restoreGState()
    }

    /// Ink with the barrel's light falling across it, so a nib or band reads as part of the cylinder.
    private static func drawInk(_ ink: UIColor, in outline: UIBezierPath, rect: CGRect, across: ClosedRange<CGFloat>, dark: Bool) {
        guard let ctx = UIGraphicsGetCurrentContext() else { return }
        ctx.saveGState()
        outline.addClip()
        UIBezierPath(rect: rect).addClip()
        ink.setFill()
        UIRectFillUsingBlendMode(rect, .normal)
        cylinder([(0, UIColor(white: 0, alpha: 0.18)), (0.25, .clear), (0.62, UIColor(white: 1, alpha: dark ? 0.18 : 0.28)),
                  (0.85, .clear), (1, UIColor(white: 0, alpha: 0.2))],
                 in: CGRect(x: across.lowerBound, y: 0, width: across.upperBound - across.lowerBound, height: 1))
        ctx.restoreGState()
    }

    private static func drawCollar(dark: Bool) {
        guard let ctx = UIGraphicsGetCurrentContext() else { return }
        let collar = UIBezierPath(roundedRect: CGRect(x: mid - 4, y: 23, width: 8, height: 7.5), cornerRadius: 1)
        ctx.saveGState()
        collar.addClip()
        let base: [(CGFloat, CGFloat)] = dark
            ? [(0, 0.35), (0.3, 0.55), (0.65, 0.7), (1, 0.38)]
            : [(0, 0.62), (0.3, 0.8), (0.65, 0.92), (1, 0.6)]
        cylinder(base.map { ($0.0, UIColor(white: $0.1, alpha: 1)) }, in: collar.bounds)
        ctx.restoreGState()
    }

    /// An I-beam, the text insertion cursor, standing in for a nib.
    private static func drawCursorNib(_ ink: UIColor, dark: Bool) {
        let beam = UIBezierPath()
        beam.append(UIBezierPath(roundedRect: CGRect(x: mid - 0.9, y: 6, width: 1.8, height: 17.5), cornerRadius: 0.9))
        beam.append(UIBezierPath(roundedRect: CGRect(x: mid - 3.2, y: 5, width: 6.4, height: 1.8), cornerRadius: 0.9))
        ink.setFill()
        beam.fill()
        if dark {
            UIColor(white: 1, alpha: 0.35).setStroke()
            beam.lineWidth = 0.5
            beam.stroke()
        }
    }

    /// Engraved look: a highlight half a point below, then the mark.
    private static func etch(symbol: String, pointSize: CGFloat, center: CGPoint, color: UIColor, dark: Bool) {
        let config = UIImage.SymbolConfiguration(pointSize: pointSize, weight: .semibold)
        guard let glyph = UIImage(systemName: symbol, withConfiguration: config) else { return }
        let origin = CGPoint(x: center.x - glyph.size.width / 2, y: center.y - glyph.size.height / 2)
        glyph.withTintColor(UIColor(white: 1, alpha: dark ? 0.14 : 0.9), renderingMode: .alwaysOriginal)
            .draw(at: CGPoint(x: origin.x, y: origin.y + 0.6))
        glyph.withTintColor(color, renderingMode: .alwaysOriginal).draw(at: origin)
    }

    private static func etch(text: String, center: CGPoint, dark: Bool) {
        let font = UIFont.systemFont(ofSize: 10.5, weight: .semibold)
        let mark = UIColor(white: dark ? 0.62 : 0.5, alpha: 1)
        let highlight = UIColor(white: 1, alpha: dark ? 0.14 : 0.9)
        let size = (text as NSString).size(withAttributes: [.font: font])
        let origin = CGPoint(x: center.x - size.width / 2, y: center.y - size.height / 2)
        (text as NSString).draw(at: CGPoint(x: origin.x, y: origin.y + 0.6), withAttributes: [.font: font, .foregroundColor: highlight])
        (text as NSString).draw(at: origin, withAttributes: [.font: font, .foregroundColor: mark])
    }

    private static func variants(_ draw: @escaping (Bool) -> Void) -> UIImage {
        let asset = UIImageAsset()
        let scale = max(UITraitCollection.current.displayScale, 2)
        func traits(_ style: UIUserInterfaceStyle) -> UITraitCollection {
            UITraitCollection { $0.userInterfaceStyle = style; $0.displayScale = scale }
        }
        for style in [UIUserInterfaceStyle.light, .dark] {
            let format = UIGraphicsImageRendererFormat(for: traits(style))
            let image = UIGraphicsImageRenderer(size: size, format: format).image { _ in draw(style == .dark) }
            asset.register(image, with: traits(style))
        }
        return asset.image(with: traits(UITraitCollection.current.userInterfaceStyle == .dark ? .dark : .light))
    }
}
