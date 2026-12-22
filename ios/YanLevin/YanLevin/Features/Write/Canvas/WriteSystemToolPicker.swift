import PencilKit
import UIKit

/// The system tool picker from Notes and Freeform, cut to pen, highlighter, agentic pen,
/// eraser, lasso, and ruler. Yan does not get a text tool. Agents still insert text
/// objects. The canvas is not an observer; this turns the picker's selection into a
/// `PKTool` so the custom items can drive the canvas too.
@MainActor
final class WriteSystemToolPicker: NSObject, PKToolPickerObserver {
    // The id ends in the ink hex. PencilKit saves a color under the id, so a new
    // color needs a new id or the old ink stays.
    static let penID = "com.yanylevin.write.pen.0d48a4"
    static let highlighterID = "com.yanylevin.write.highlighter.c27b15"
    static let agenticID = "com.yanylevin.write.agentic.a86b12"

    /// Personal accent #0f52ba, same hue, a bit darker so it reads as pen ink.
    static let penInk = UIColor(red: 0x0D / 255.0, green: 0x48 / 255.0, blue: 0xA4 / 255.0, alpha: 1)
    /// Agent accent #a86b12, same hue, a bit lighter so it reads as a highlighter.
    static let highlighterInk = UIColor(red: 0xC2 / 255.0, green: 0x7B / 255.0, blue: 0x15 / 255.0, alpha: 1)
    /// Agent accent, light and dark, as plain sRGB. See brand/palette.mjs.
    static let agentInk = UIColor(red: 0xA8 / 255.0, green: 0x6B / 255.0, blue: 0x12 / 255.0, alpha: 1)
    static let agentInkDark = UIColor(red: 0xF0 / 255.0, green: 0xB0 / 255.0, blue: 0x4A / 255.0, alpha: 1)

    let picker: PKToolPicker
    private(set) var tool: WriteTool = .pen
    /// The tool to hand the canvas.
    private(set) var inkTool: PKTool?
    private(set) var agenticWidth = PKInkingTool.InkType.pen.defaultWidth

    var onChange: (() -> Void)?
    var onRulerChange: ((Bool) -> Void)?
    var onFrameChange: (() -> Void)?

    /// Hand-set inks. PencilKit saves an item's state per identifier once Yan
    /// changes it, and that saved pick wins.
    override init() {
        let agent = Self.agentInk
        let pen = Self.penInk
        let highlighter = Self.highlighterInk

        var agentic = PKToolPickerCustomItem.Configuration(identifier: Self.agenticID, name: "Agentic pen")
        agentic.defaultColor = agent
        agentic.allowsColorSelection = false
        let penWidth = PKInkingTool.InkType.pen.defaultWidth
        agentic.defaultWidth = penWidth
        agentic.widthVariants = Dictionary(uniqueKeysWithValues: [0.6, 1, 1.6].map { (ratio: CGFloat) in
            let width = penWidth * ratio
            return (width, Self.tip(width: width, of: penWidth * 1.6))
        })
        let etchDark = Self.agentInkDark
        agentic.imageProvider = { item in WriteToolArt.agenticPen(ink: item.color, accentLight: agent, accentDark: etchDark) }

        let system: [PKToolPickerItem]
        if #available(iOS 26, *) {
            system = PKToolPicker.defaultToolItems
        } else {
            system = PKToolPicker().toolItems
        }
        var items: [PKToolPickerItem] = [
            PKToolPickerInkingItem(type: .pen, color: pen, identifier: Self.penID),
            PKToolPickerInkingItem(type: .marker, color: highlighter, identifier: Self.highlighterID),
            PKToolPickerCustomItem(configuration: agentic),
        ]
        items += system.filter { $0 is PKToolPickerEraserItem || $0 is PKToolPickerLassoItem || $0 is PKToolPickerRulerItem }
        picker = PKToolPicker(toolItems: items)
        super.init()
        picker.selectedToolItemIdentifier = Self.penID
        picker.addObserver(self)
        refresh()
    }

    /// Match the swatches and ink to the page: a light page keeps colors as picked even in dark mode.
    func setPageStyle(_ style: UIUserInterfaceStyle) {
        picker.colorUserInterfaceStyle = style
    }

    func select(_ identifier: String) {
        picker.selectedToolItemIdentifier = identifier
        refresh()
    }

    func toolPickerSelectedToolItemDidChange(_ toolPicker: PKToolPicker) {
        refresh()
    }

    func toolPickerIsRulerActiveDidChange(_ toolPicker: PKToolPicker) {
        onRulerChange?(toolPicker.isRulerActive)
    }

    func toolPickerFramesObscuredDidChange(_ toolPicker: PKToolPicker) {
        onFrameChange?()
    }

    func toolPickerVisibilityDidChange(_ toolPicker: PKToolPicker) {
        onFrameChange?()
    }

    private func refresh() {
        switch picker.selectedToolItem {
        case let item as PKToolPickerCustomItem where item.identifier == Self.agenticID:
            tool = .agentic
            agenticWidth = item.width
            inkTool = PKInkingTool(.pen, color: item.color, width: item.width)
        case let item as PKToolPickerInkingItem:
            tool = item.inkingTool.inkType == .marker ? .highlighter : .pen
            inkTool = item.inkingTool
        case let item as PKToolPickerEraserItem:
            tool = .eraser
            inkTool = item.eraserTool
        case let item as PKToolPickerLassoItem:
            tool = .lasso
            inkTool = item.lassoTool
        default:
            if inkTool == nil {
                picker.selectedToolItemIdentifier = Self.penID
            }
            return
        }
        onChange?()
    }

    /// A dot sized against the widest variant, in the 32 pt square PencilKit asks for, so the
    /// inline squeeze palette draws it at the same scale as the tray.
    private static func tip(width: CGFloat, of widest: CGFloat) -> UIImage {
        let size = CGSize(width: 32, height: 32)
        let diameter = 4 + 20 * width / widest
        return UIGraphicsImageRenderer(size: size).image { _ in
            UIColor.black.setFill()
            UIBezierPath(ovalIn: CGRect(x: (32 - diameter) / 2, y: (32 - diameter) / 2, width: diameter, height: diameter)).fill()
        }
    }
}

extension WriteRGB {
    init(_ color: UIColor) {
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        color.resolvedColor(with: UITraitCollection(userInterfaceStyle: .light)).getRed(&r, green: &g, blue: &b, alpha: &a)
        self.init(r: Double(r), g: Double(g), b: Double(b))
    }
}

extension UIColor {
    convenience init(_ rgb: WriteRGB) {
        self.init(red: CGFloat(rgb.r), green: CGFloat(rgb.g), blue: CGFloat(rgb.b), alpha: 1)
    }
}
