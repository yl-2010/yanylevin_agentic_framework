import PencilKit
import SwiftUI
import UIKit

/// The system tool picker from Notes and Freeform, cut to pen, highlighter, agentic pen,
/// text, eraser, lasso, and ruler. The canvas is not an observer; this turns the picker's
/// selection into a `PKTool` so the custom items can drive the canvas too.
@MainActor
final class WriteSystemToolPicker: NSObject, PKToolPickerObserver {
    static let penID = "com.yanylevin.write.pen"
    static let highlighterID = "com.yanylevin.write.highlighter"
    static let agenticID = "com.yanylevin.write.agentic"
    static let textID = "com.yanylevin.write.text"

    let picker: PKToolPicker
    private(set) var tool: WriteTool = .pen
    /// The tool to hand the canvas; nil while the text item is selected.
    private(set) var inkTool: PKTool?
    private(set) var agenticWidth: CGFloat = 2.5
    private(set) var textColor: UIColor = .black

    var onChange: (() -> Void)?
    var onRulerChange: ((Bool) -> Void)?

    /// Theme defaults, recomputed every launch so they follow the active brand theme.
    /// PencilKit saves an item's state per identifier once Yan changes it, and that saved pick wins.
    override init() {
        let agent = UIColor(BrandPalette.agentAccentLight)
        let pen = UIColor(WriteInkDefaults.pen(fromAccent: WriteRGB(UIColor(BrandPalette.personalAccentLight))))
        let highlighter = UIColor(WriteInkDefaults.highlighter(fromAccent: WriteRGB(agent)))

        var agentic = PKToolPickerCustomItem.Configuration(identifier: Self.agenticID, name: "Agentic pen")
        agentic.defaultColor = agent
        agentic.allowsColorSelection = false
        agentic.defaultWidth = 2.5
        agentic.widthVariants = [1.5: Self.tip(width: 1.5), 2.5: Self.tip(width: 2.5), 4: Self.tip(width: 4)]
        let etchDark = UIColor(BrandPalette.agentAccentDark)
        agentic.imageProvider = { item in WriteToolArt.agenticPen(ink: item.color, accentLight: agent, accentDark: etchDark) }

        var text = PKToolPickerCustomItem.Configuration(identifier: Self.textID, name: "Text")
        text.defaultColor = .black
        text.allowsColorSelection = true
        text.imageProvider = { item in WriteToolArt.textTool(ink: item.color) }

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
            PKToolPickerCustomItem(configuration: text),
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

    private func refresh() {
        switch picker.selectedToolItem {
        case let item as PKToolPickerCustomItem where item.identifier == Self.agenticID:
            tool = .agentic
            agenticWidth = item.width
            inkTool = PKInkingTool(.pen, color: item.color, width: item.width)
        case let item as PKToolPickerCustomItem where item.identifier == Self.textID:
            tool = .text
            textColor = item.color
            inkTool = nil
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
            return
        }
        onChange?()
    }

    private static func tip(width: CGFloat) -> UIImage {
        let size = CGSize(width: 24, height: 24)
        return UIGraphicsImageRenderer(size: size).image { _ in
            UIColor.black.setFill()
            UIBezierPath(ovalIn: CGRect(x: 12 - width, y: 12 - width, width: width * 2, height: width * 2)).fill()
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
