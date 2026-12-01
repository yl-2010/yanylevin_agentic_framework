import SwiftUI

/// Glass tool capsule: tools, the active tool's three presets, undo, redo.
/// Icons only. Tapping the selected preset opens the palette above the capsule.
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
            presets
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

    @ViewBuilder
    private var presets: some View {
        let t = controller.tools
        switch t.activePresetTool {
        case .highlighter:
            presetDots(t.highlighterPresets, selected: t.highlighterPreset, tool: .highlighter)
        case .agentic:
            Circle()
                .fill(YLTheme.chatOrange)
                .frame(width: 18, height: 18)
                .frame(width: 34, height: 40)
                .accessibilityLabel("Agentic pen color")
        default:
            presetDots(t.penPresets, selected: t.penPreset, tool: .pen)
        }
    }

    private func presetDots(_ list: [WritePenPreset], selected: Int, tool: WriteTool) -> some View {
        ForEach(Array(list.enumerated()), id: \.offset) { i, p in
            let on = i == selected && controller.tools.activePresetTool == tool
            Button {
                if on {
                    controller.showPalette(.all, at: nil)
                } else {
                    controller.tools.choosePreset(i, for: tool)
                }
            } label: {
                Circle()
                    .fill(Color(writeHex: p.colorHex) ?? .black)
                    .frame(width: dotSize(p.width, tool: tool), height: dotSize(p.width, tool: tool))
                    .padding(4)
                    .overlay(Circle().strokeBorder(on ? YLTheme.fg.opacity(0.55) : .clear, lineWidth: 1.5))
                    .frame(width: 34, height: 40)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Preset \(i + 1)")
        }
    }

    private func dotSize(_ width: Double, tool: WriteTool) -> CGFloat {
        let w = tool == .highlighter ? width / 3 : width * 2
        return CGFloat(min(max(w, 8), 20))
    }

    private func toolButton(_ tool: WriteTool) -> some View {
        let on = controller.tools.tool == tool
        return Button {
            controller.tools.tap(tool)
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

    static let swatches = ["#1c1c1e", "#1f5fbf", "#0a84ff", "#30b0c7", "#34c759",
                           "#ffd60a", "#ff9f0a", "#c62828", "#ff375f", "#af52de"]
    static let highlighterSwatches = ["#ffd60a", "#34c759", "#ff6fb5", "#64d2ff", "#ff9f0a", "#bf5af2"]
    static let widths: [Double] = [1.5, 2.5, 4, 6, 9]
    static let highlighterWidths: [Double] = [10, 14, 18, 24, 32]

    static func size(_ row: WritePaletteRow) -> CGSize {
        CGSize(width: 344, height: row == .all ? 164 : 60)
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

    private var currentHex: String {
        presetTool == .highlighter ? controller.tools.currentHighlighter.colorHex : controller.tools.currentPen.colorHex
    }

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
        HStack(spacing: 4) {
            if presetTool == .agentic {
                Circle().fill(YLTheme.chatOrange).frame(width: 22, height: 22)
                Spacer()
            } else {
                ForEach(presetTool == .highlighter ? Self.highlighterSwatches : Self.swatches, id: \.self) { hex in
                    Button { controller.tools.setColor(hex, for: presetTool) } label: {
                        Circle()
                            .fill(Color(writeHex: hex) ?? .black)
                            .frame(width: 20, height: 20)
                            .padding(2)
                            .overlay(Circle().strokeBorder(hex.lowercased() == currentHex.lowercased() ? YLTheme.fg.opacity(0.6) : .clear, lineWidth: 1.5))
                    }
                    .buttonStyle(.plain)
                }
                ColorPicker("", selection: Binding(
                    get: { Color(writeHex: currentHex) ?? .black },
                    set: { controller.tools.setColor(WriteDrawingConverter.hex(UIColor($0)), for: presetTool) }
                ), supportsOpacity: false)
                .labelsHidden()
            }
        }
        .frame(height: 40)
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
