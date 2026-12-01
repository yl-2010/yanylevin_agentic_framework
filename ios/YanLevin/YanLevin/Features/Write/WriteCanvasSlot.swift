import SwiftUI

/// Fills the Write canvas panel: the page background, the canvas, its overlays,
/// and the tool capsule. Draws edge to edge and pads controls with `context.safeArea`.
struct WriteCanvasSlot: View {
    let context: WriteSlotContext

    @StateObject private var controller = WriteCanvasController()
    @Environment(\.writeAskAgent) private var askAgent
    @Environment(\.writeInsertPDF) private var insertPDF

    private var capsuleBottom: CGFloat { max(context.safeArea.bottom, 12) + 8 }

    var body: some View {
        ZStack {
            background
            WriteCanvasView(controller: controller)
            overlays
            VStack {
                Spacer()
                WriteToolCapsule(controller: controller, insertPDF: insertPDF)
                    .padding(.bottom, capsuleBottom)
            }
            palette
        }
        .onAppear { open() }
        .onChange(of: context.page?.id) { _, _ in open() }
        .onChange(of: askAgent == nil) { _, _ in controller.onAskAgent = askAgent }
    }

    private func open() {
        controller.onAskAgent = askAgent
        controller.open(pageId: context.page?.id, title: context.page?.title ?? "")
    }

    private var background: some View {
        (controller.backgroundHex.flatMap { Color(writeHex: $0) } ?? context.canvasBackground)
            .ignoresSafeArea()
            .allowsHitTesting(false)
    }

    @ViewBuilder
    private var overlays: some View {
        ZStack(alignment: .topLeading) {
            Color.clear.allowsHitTesting(false)
            if let a = controller.askAgentAnchor {
                askAgentButton
                    .fixedSize()
                    .position(x: a.x + 8, y: max(a.y - 26, context.safeArea.top + 24))
                    .transition(.scale.combined(with: .opacity))
            }
            ForEach(controller.undoChips) { chip in
                Button { controller.undoAgentEdit(chip) } label: {
                    Label("Undo", systemImage: "arrow.uturn.backward")
                        .font(.subheadline.weight(.semibold))
                        .padding(.horizontal, 12)
                        .frame(height: 34)
                }
                .buttonStyle(.plain)
                .ylGlassCapsule()
                .fixedSize()
                .position(x: chip.view.x, y: max(chip.view.y - 24, context.safeArea.top + 20))
                .transition(.opacity)
            }
            if let edge = controller.edgeChip {
                Button { controller.scrollToLastAgentEdit() } label: {
                    Image(systemName: Self.arrow(edge.edge))
                        .font(.system(size: 15, weight: .bold))
                        .foregroundStyle(YLTheme.chatOrange)
                        .frame(width: 38, height: 38)
                }
                .buttonStyle(.plain)
                .ylGlassCircleButton()
                .accessibilityLabel("Go to the agent's last edit")
                .position(edge.center)
            }
            if let toast = controller.toast {
                Text(toast)
                    .font(.subheadline.weight(.medium))
                    .padding(.horizontal, 16)
                    .frame(height: 36)
                    .ylGlassCapsule(interactive: false)
                    .fixedSize()
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
                    .padding(.bottom, capsuleBottom + 64)
                    .transition(.opacity)
                    .allowsHitTesting(false)
            }
        }
        .animation(.easeOut(duration: 0.2), value: controller.askAgentAnchor == nil)
        .animation(.easeOut(duration: 0.2), value: controller.undoChips.count)
        .animation(.easeOut(duration: 0.2), value: controller.toast)
    }

    private var askAgentButton: some View {
        HStack(spacing: 2) {
            Button { controller.askAgent() } label: {
                Label("Ask agent", systemImage: "sparkles")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.white)
                    .padding(.leading, 14)
                    .padding(.trailing, 6)
                    .frame(height: 38)
            }
            .buttonStyle(.plain)
            Button { controller.dismissAskAgent() } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(.white.opacity(0.85))
                    .frame(width: 30, height: 38)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss")
        }
        .padding(.trailing, 4)
        .ylGlassCapsule(tint: YLTheme.chatOrange.opacity(0.85))
    }

    @ViewBuilder
    private var palette: some View {
        if let req = controller.palette {
            GeometryReader { geo in
                let size = WriteToolPalette.size(req.row)
                let frame = WritePalettePlacement.frame(
                    size: size,
                    hover: req.hover,
                    lastPencil: nil,
                    capsuleTop: CGPoint(x: geo.size.width / 2, y: geo.size.height - capsuleBottom - 52),
                    in: CGRect(origin: .zero, size: geo.size).inset(by: UIEdgeInsets(top: context.safeArea.top, left: 0, bottom: 0, right: 0))
                )
                ZStack(alignment: .topLeading) {
                    Color.black.opacity(0.001)
                        .onTapGesture { controller.palette = nil }
                    WriteToolPalette(controller: controller, row: req.row)
                        .offset(x: frame.minX, y: frame.minY)
                }
            }
            .transition(.opacity)
        }
    }

    static func arrow(_ edge: WriteEdge) -> String {
        switch edge {
        case .top: return "arrow.up"
        case .bottom: return "arrow.down"
        case .leading: return "arrow.left"
        case .trailing: return "arrow.right"
        }
    }
}

/// The UIKit canvas host inside SwiftUI.
struct WriteCanvasView: UIViewRepresentable {
    let controller: WriteCanvasController

    func makeUIView(context: Context) -> WriteCanvasHostView {
        let v = WriteCanvasHostView(frame: .zero)
        v.controller = controller
        v.objectLayer.assets = controller.assets
        controller.host = v
        return v
    }

    func updateUIView(_ uiView: WriteCanvasHostView, context: Context) {}
}
