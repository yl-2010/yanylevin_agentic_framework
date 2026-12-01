import SwiftUI

/// Glass tool capsule: tools, the color row, undo, redo. Icons only. Tapping the
/// selected pen or highlighter again opens its widths above the capsule.
struct WriteToolCapsule: View {
    @ObservedObject var controller: WriteCanvasController
    var insertPDF: (() -> Void)?

    private static let toolOrder: [WriteTool] = [.pen, .highlighter, .eraser, .agentic, .lasso, .text]

    var body: some View {
        HStack(spacing: 4) {
            ForEach(Self.toolOrder, id: \.self) { tool in
                toolButton(tool)
            }
            if let insertPDF {
                iconButton("doc.badge.plus", label: "Insert PDF", action: insertPDF)
            }
            divider
            WriteColorDots(controller: controller)
            divider
            iconButton("arrow.uturn.backward", label: "Undo") { controller.undo() }
                .keyboardShortcut(controller.isEditingText ? nil : KeyboardShortcut("z", modifiers: .command))
            iconButton("arrow.uturn.forward", label: "Redo") { controller.redo() }
                .keyboardShortcut(controller.isEditingText ? nil : KeyboardShortcut("z", modifiers: [.command, .shift]))
                .opacity(controller.canRedo ? 1 : 0.4)
        }
        .padding(.horizontal, 10)
        .frame(height: 52)
        .ylGlassCapsule()
    }

    private var divider: some View {
        Rectangle()
            .fill(YLTheme.fg.opacity(0.12))
            .frame(width: 1, height: 24)
            .padding(.horizontal, 4)
    }

    private func toolButton(_ tool: WriteTool) -> some View {
        let on = controller.tools.tool == tool
        return Button {
            if on, tool == .pen || tool == .highlighter {
                controller.showPalette(.widths, at: nil)
            } else {
                controller.tools.tap(tool)
            }
        } label: {
            Image(systemName: Self.symbol(tool, eraser: controller.tools.eraserMode))
                .font(.system(size: 18, weight: on ? .semibold : .regular))
                .foregroundStyle(tool == .agentic ? AnyShapeStyle(YLTheme.chatOrange) : AnyShapeStyle(YLTheme.fg.opacity(on ? 1 : 0.6)))
                .frame(width: 40, height: 40)
                .background {
                    if on { Circle().fill(YLTheme.fg.opacity(0.1)) }
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Self.name(tool))
    }

    private func iconButton(_ symbol: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 17, weight: .medium))
                .foregroundStyle(YLTheme.fg.opacity(0.8))
                .frame(width: 40, height: 40)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }

    static func symbol(_ tool: WriteTool, eraser: WriteEraserMode) -> String {
        switch tool {
        case .pen: return "pencil.tip"
        case .highlighter: return "highlighter"
        case .eraser: return eraser == .stroke ? "eraser" : "eraser.line.dashed"
        case .agentic: return "pencil.and.scribble"
        case .lasso: return "lasso"
        case .text: return "textformat"
        }
    }

    static func name(_ tool: WriteTool) -> String {
        switch tool {
        case .pen: return "Pen"
        case .highlighter: return "Highlighter"
        case .eraser: return "Eraser"
        case .agentic: return "Agentic pen"
        case .lasso: return "Lasso"
        case .text: return "Text"
        }
    }
}

/// Compact glass palette with every tool, color, and width. Opened by squeeze,
/// a Pencil double tap that asks for colors or widths, a finger long press, or
/// the selected preset in the capsule.
struct WriteToolPalette: View {
    @ObservedObject var controller: WriteCanvasController
    let row: WritePaletteRow

    static let widths: [Double] = [1.5, 2.5, 4, 6, 9]
    static let highlighterWidths: [Double] = [10, 14, 18, 24, 32]

    static func size(_ row: WritePaletteRow) -> CGSize {
        CGSize(width: 380, height: row == .all ? 164 : 60)
    }

    var body: some View {
        VStack(spacing: 6) {
            if row == .all { tools }
            if row != .widths { colors }
            if row != .colors { widths }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(width: Self.size(row).width, height: Self.size(row).height)
        .ylGlassRounded(cornerRadius: 26)
    }

    private var presetTool: WriteTool { controller.tools.activePresetTool }

    private var currentWidth: Double {
        switch presetTool {
        case .highlighter: return controller.tools.currentHighlighter.width
        case .agentic: return controller.tools.agenticWidth
        default: return controller.tools.currentPen.width
        }
    }

    private var tools: some View {
        HStack(spacing: 2) {
            ForEach(WriteTool.allCases, id: \.self) { tool in
                let on = controller.tools.tool == tool
                Button { controller.tools.tap(tool) } label: {
                    Image(systemName: WriteToolCapsule.symbol(tool, eraser: controller.tools.eraserMode))
                        .font(.system(size: 17, weight: on ? .semibold : .regular))
                        .foregroundStyle(tool == .agentic ? AnyShapeStyle(YLTheme.chatOrange) : AnyShapeStyle(YLTheme.fg.opacity(on ? 1 : 0.6)))
                        .frame(maxWidth: .infinity, minHeight: 40)
                        .background { if on { Capsule().fill(YLTheme.fg.opacity(0.1)) } }
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(WriteToolCapsule.name(tool))
            }
        }
    }

    private var colors: some View {
        WriteColorDots(controller: controller, dot: 20, cell: 28)
            .frame(maxWidth: .infinity, minHeight: 40)
    }

    private var widths: some View {
        HStack {
            ForEach(presetTool == .highlighter ? Self.highlighterWidths : Self.widths, id: \.self) { w in
                Button { controller.tools.setWidth(w, for: presetTool) } label: {
                    Capsule()
                        .fill(YLTheme.fg.opacity(abs(w - currentWidth) < 0.01 ? 0.9 : 0.4))
                        .frame(width: 34, height: CGFloat(presetTool == .highlighter ? w / 3 : w))
                        .frame(maxWidth: .infinity, minHeight: 40)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Width \(w)")
            }
        }
    }
}

/// Freeform-style color dots for the pen or highlighter: black, white, the spectrum,
/// and one extra dot for a picked color. The selected dot is ringed; tapping it opens
/// the system color picker. The agentic pen shows its one fixed color.
struct WriteColorDots: View {
    @ObservedObject var controller: WriteCanvasController
    var dot: CGFloat = 22
    var cell: CGFloat = 30

    @State private var selectedFrame: CGRect?

    var body: some View {
        let tool = controller.tools.activePresetTool
        HStack(spacing: 0) {
            if tool == .agentic {
                swatch(YLTheme.chatOrange, selected: true)
                    .accessibilityLabel("Agentic pen color")
            } else {
                let current = controller.tools.colorHex(for: tool)
                ForEach(WriteColorRow.colors, id: \.self) { hex in
                    dotButton(hex, tool: tool, selected: WriteColorRow.same(hex, current))
                }
                if let custom = WriteColorRow.custom(current) {
                    dotButton(custom, tool: tool, selected: true)
                }
            }
        }
    }

    private func dotButton(_ hex: String, tool: WriteTool, selected: Bool) -> some View {
        Button {
            if selected {
                controller.showColorPicker(from: selectedFrame)
            } else {
                controller.tools.setColor(hex, for: tool)
            }
        } label: {
            swatch(Color(writeHex: String(hex.prefix(7))) ?? .black, selected: selected)
        }
        .buttonStyle(.plain)
        .background {
            if selected {
                GeometryReader { geo in
                    Color.clear
                        .onAppear { selectedFrame = geo.frame(in: .global) }
                        .onChange(of: geo.frame(in: .global)) { _, f in selectedFrame = f }
                }
            }
        }
        .accessibilityLabel(selected ? "Selected color, more colors" : "Color \(hex)")
    }

    private func swatch(_ color: Color, selected: Bool) -> some View {
        Circle()
            .fill(color)
            .overlay(Circle().strokeBorder(Color.black.opacity(0.14), lineWidth: 0.5))
            .frame(width: selected ? dot - 4 : dot, height: selected ? dot - 4 : dot)
            .padding(3)
            .overlay(Circle().strokeBorder(selected ? YLTheme.fg.opacity(0.85) : .clear, lineWidth: 2))
            .frame(width: cell, height: 40)
            .contentShape(Rectangle())
    }
}
