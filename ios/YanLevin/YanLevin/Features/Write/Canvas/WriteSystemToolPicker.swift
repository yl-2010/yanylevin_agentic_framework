import PencilKit
import UIKit

/// The system tool picker from Notes and Freeform, with two custom items: the
/// agentic pen and text. The canvas is not an observer; this turns the picker's
/// selection into a `PKTool` so the custom items can drive the canvas too.
@MainActor
final class WriteSystemToolPicker: NSObject, PKToolPickerObserver {
    static let agenticID = "com.yanylevin.write.agentic"
    static let textID = "com.yanylevin.write.text"

    let picker: PKToolPicker
    private(set) var tool: WriteTool = .pen
    /// The tool to hand the canvas; nil while the text item is selected.
    private(set) var inkTool: PKTool? = PKInkingTool(.pen, color: .black, width: 2.5)
    private(set) var agenticWidth: CGFloat = 2.5
    private(set) var textColor: UIColor = .black

    var onChange: (() -> Void)?
    var onRulerChange: ((Bool) -> Void)?

    init(agentColor: UIColor) {
        var agentic = PKToolPickerCustomItem.Configuration(identifier: Self.agenticID, name: "Agentic pen")
        agentic.defaultColor = agentColor
        agentic.allowsColorSelection = false
        agentic.defaultWidth = 2.5
        agentic.widthVariants = [1.5: Self.tip(width: 1.5), 2.5: Self.tip(width: 2.5), 4: Self.tip(width: 4)]
        agentic.imageProvider = { item in Self.toolImage(symbol: "sparkles", color: item.color) }

        var text = PKToolPickerCustomItem.Configuration(identifier: Self.textID, name: "Text")
        text.defaultColor = .black
        text.allowsColorSelection = true
        text.imageProvider = { item in Self.toolImage(symbol: "textformat", color: item.color) }

        let system: [PKToolPickerItem]
        if #available(iOS 26, *) {
            system = PKToolPicker.defaultToolItems
        } else {
            system = PKToolPicker().toolItems
        }
        let custom = [PKToolPickerCustomItem(configuration: agentic), PKToolPickerCustomItem(configuration: text)]
        var items = system
        let afterMarker = system.firstIndex { ($0 as? PKToolPickerInkingItem)?.inkingTool.inkType == .marker }.map { $0 + 1 }
        items.insert(contentsOf: custom as [PKToolPickerItem], at: afterMarker ?? items.endIndex)
        picker = PKToolPicker(toolItems: items)
        super.init()
        picker.addObserver(self)
        refresh()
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

    // MARK: Item images

    /// A pen body in the item's color with a symbol near the tip, the size of the system items.
    private static func toolImage(symbol: String, color: UIColor) -> UIImage {
        let size = CGSize(width: 36, height: 88)
        return UIGraphicsImageRenderer(size: size).image { _ in
            let body = UIBezierPath()
            body.move(to: CGPoint(x: 18, y: 4))
            body.addLine(to: CGPoint(x: 30, y: 30))
            body.addLine(to: CGPoint(x: 30, y: size.height))
            body.addLine(to: CGPoint(x: 6, y: size.height))
            body.addLine(to: CGPoint(x: 6, y: 30))
            body.close()
            UIColor.white.setFill()
            body.fill()
            UIColor.black.withAlphaComponent(0.12).setStroke()
            body.lineWidth = 1
            body.stroke()
            let band = UIBezierPath(rect: CGRect(x: 6, y: 38, width: 24, height: 6))
            color.setFill()
            band.fill()
            let config = UIImage.SymbolConfiguration(pointSize: 13, weight: .semibold)
            if let glyph = UIImage(systemName: symbol, withConfiguration: config)?.withTintColor(color, renderingMode: .alwaysOriginal) {
                glyph.draw(at: CGPoint(x: 18 - glyph.size.width / 2, y: 52))
            }
        }
    }

    private static func tip(width: CGFloat) -> UIImage {
        let size = CGSize(width: 24, height: 24)
        return UIGraphicsImageRenderer(size: size).image { _ in
            UIColor.black.setFill()
            UIBezierPath(ovalIn: CGRect(x: 12 - width, y: 12 - width, width: width * 2, height: width * 2)).fill()
        }
    }
}
