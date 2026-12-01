import SwiftUI

/// Fills the Write canvas panel: the page background, the canvas, and its overlays.
/// Tools are the system tool picker the canvas shows when it is first responder.
struct WriteCanvasSlot: View {
    @ObservedObject var model: WriteShellModel
    let context: WriteSlotContext

    @StateObject private var controller = WriteCanvasController()
    @Environment(\.writeAskAgent) private var askAgent
    @Environment(\.writeInsertPDF) private var insertPDF

    private var toastBottom: CGFloat { max(context.safeArea.bottom, 12) + 96 }

    var body: some View {
        ZStack {
            background
            WriteCanvasView(controller: controller, pageIsLight: WriteCanvasBackground.isLight(pageColor))
            overlays
        }
        .onAppear { open() }
        .onChange(of: model.selectedPageID) { _, _ in open() }
        .task(id: model.selectedPageID) { open() }
        .onChange(of: askAgent == nil) { _, _ in controller.onAskAgent = askAgent }
        .onChange(of: insertPDF == nil) { _, _ in controller.onInsertPDF = insertPDF }
        .onChange(of: model.inkFade?.token) { _, _ in
            guard let fade = model.inkFade else { return }
            controller.fadeAgenticInk(pageId: fade.pageId, strokeIds: fade.strokeIds)
        }
    }

    private func open() {
        let page = model.page ?? context.page
        controller.onAskAgent = askAgent
        controller.onInsertPDF = insertPDF
        controller.open(pageId: page?.id, title: page?.title ?? "")
    }

    private var pageColor: Color {
        controller.backgroundHex.flatMap { Color(writeHex: $0) } ?? context.canvasBackground
    }

    private var background: some View {
        pageColor
            .ignoresSafeArea()
            .allowsHitTesting(false)
    }

    @ViewBuilder
    private var overlays: some View {
        ZStack(alignment: .topLeading) {
            Color.clear.allowsHitTesting(false)
            if controller.showsAskAgent, let a = controller.askAgentAnchor {
                askAgentButton
                    .fixedSize()
                    .position(x: a.x + 30, y: max(a.y - 30, context.safeArea.top + 28))
                    .transition(.opacity)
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
            if let c = controller.recenterCenter {
                recenterButton
                    .fixedSize()
                    .position(c)
                    .transition(.scale(scale: 0.6, anchor: UnitPoint(
                        x: c.x / max(context.size.width, 1), y: c.y / max(context.size.height, 1)
                    )).combined(with: .opacity))
            }
            if let toast = controller.toast {
                Text(toast)
                    .font(.subheadline.weight(.medium))
                    .padding(.horizontal, 16)
                    .frame(height: 36)
                    .ylGlassCapsule(interactive: false)
                    .fixedSize()
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
                    .padding(.bottom, toastBottom)
                    .transition(.opacity)
                    .allowsHitTesting(false)
            }
        }
        .animation(.easeOut(duration: 0.3), value: controller.showsAskAgent)
        .animation(.spring(response: 0.35, dampingFraction: 0.8), value: controller.recenterCenter == nil)
        .animation(.easeOut(duration: 0.2), value: controller.undoChips.count)
        .animation(.easeOut(duration: 0.2), value: controller.toast)
    }

    /// The agent accent of the active brand theme, the same color as the agentic ink.
    private var agentAccent: Color { BrandPalette.agentAccentLight }

    private var askAgentButton: some View {
        Button { controller.askAgent() } label: {
            Image(systemName: "sparkles")
                .font(.system(size: 19, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 46, height: 46)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .ylGlassRounded(cornerRadius: 13, tint: agentAccent.opacity(0.85))
        .accessibilityLabel("Ask agent")
    }

    private var notebookColor: Color { (model.notebook ?? context.notebook)?.color ?? YLTheme.accent }

    /// Same square glass as Ask agent, tinted with the notebook.
    private var recenterButton: some View {
        Button { controller.recenter() } label: {
            Image(systemName: "scope")
                .font(.system(size: 19, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 46, height: 46)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .ylGlassRounded(cornerRadius: 13, tint: notebookColor.opacity(0.85))
        .accessibilityLabel("Back to content")
        .accessibilityIdentifier("write-recenter")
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
    var pageIsLight = true

    func makeUIView(context: Context) -> WriteCanvasHostView {
        let v = WriteCanvasHostView(frame: .zero)
        v.controller = controller
        v.objectLayer.assets = controller.assets
        controller.host = v
        return v
    }

    func updateUIView(_ uiView: WriteCanvasHostView, context: Context) {
        uiView.setPageIsLight(pageIsLight)
    }
}
