import SwiftUI

struct WriteNavNotebook: Identifiable, Hashable {
    var id: String
    var title: String
    var sections: [WriteNavSection]
}

struct WriteNavSection: Identifiable, Hashable {
    var id: String
    var title: String
    /// `#RRGGBB`, the chip color.
    var colorHex: String
    var pages: [WriteNavPage] = []
}

struct WriteNavPage: Identifiable, Hashable {
    var id: String
    var title: String
    var updated: Date
    /// `previews/thumb.png` for the page, once the API serves it.
    var thumbnailURL: URL?
    /// `page.json` `background`, a plain `#RRGGBB` string. Nil is white.
    var background: String? = nil
}

extension WriteNavNotebook {
    static let placeholders: [WriteNavNotebook] = {
        let now = Date()
        func page(_ id: String, _ title: String, hoursAgo: Double) -> WriteNavPage {
            WriteNavPage(id: id, title: title, updated: now.addingTimeInterval(-hoursAgo * 3600))
        }
        return [
            WriteNavNotebook(id: "physics", title: "AP Physics C", sections: [
                WriteNavSection(id: "physics-rot", title: "Rotation", colorHex: "#2BA8A0", pages: [
                    page("p1", "Torque problems", hoursAgo: 0.4),
                    page("p2", "Moment of inertia", hoursAgo: 20),
                    page("p3", "Rolling without slipping", hoursAgo: 52),
                ]),
                WriteNavSection(id: "physics-osc", title: "Oscillations", colorHex: "#E0803A", pages: [
                    page("p4", "SHM derivation", hoursAgo: 96),
                ]),
                WriteNavSection(id: "physics-grav", title: "Gravitation", colorHex: "#7A6FD6", pages: []),
            ]),
            WriteNavNotebook(id: "calc", title: "Calc BC", sections: [
                WriteNavSection(id: "calc-series", title: "Series", colorHex: "#D65A7A", pages: [
                    page("c1", "Ratio test practice", hoursAgo: 5),
                    page("c2", "Taylor polynomials", hoursAgo: 30),
                ]),
                WriteNavSection(id: "calc-polar", title: "Polar", colorHex: "#3A86E0", pages: [
                    page("c3", "Area in polar", hoursAgo: 200),
                ]),
            ]),
            WriteNavNotebook(id: "debate", title: "Debate", sections: [
                WriteNavSection(id: "debate-ld", title: "LD cases", colorHex: "#8A7BB8", pages: [
                    page("d1", "Aff flow", hoursAgo: 72),
                ]),
            ]),
        ]
    }()
}

/// Notebooks, sections, and pages, sliding in from the canvas's left edge.
/// Same glass as Chat's history drawer.
struct WriteNavigatorView: View {
    @ObservedObject var model: WriteShellModel
    var topInset: CGFloat

    @State private var dragX: CGFloat = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            header
            sectionChips
            pageList
        }
        .padding(.top, max(topInset - 8, 12))
        .frame(maxHeight: .infinity, alignment: .top)
        .ylGlassRounded(cornerRadius: 22, interactive: true, clear: true)
        .offset(x: min(0, dragX))
        .gesture(
            DragGesture(minimumDistance: 12)
                .onChanged { value in
                    guard abs(value.translation.width) > abs(value.translation.height) else { return }
                    dragX = value.translation.width
                }
                .onEnded { value in
                    let close = value.translation.width < -80 || value.predictedEndTranslation.width < -220
                    withAnimation(WriteLayout.spring) {
                        dragX = 0
                        if close { model.isNavigatorOpen = false }
                    }
                }
        )
    }

    private var header: some View {
        HStack(spacing: 10) {
            Menu {
                ForEach(model.notebooks) { notebook in
                    Button {
                        YLHaptics.tap()
                        model.selectNotebook(notebook.id)
                    } label: {
                        if notebook.id == model.notebook?.id {
                            Label(notebook.title, systemImage: "checkmark")
                        } else {
                            Text(notebook.title)
                        }
                    }
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "book.closed.fill")
                        .foregroundStyle(sectionColor(model.section))
                    Text(model.notebook?.title ?? "Notebooks")
                        .font(.headline)
                        .lineLimit(1)
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(YLTheme.muted)
                }
                .foregroundStyle(YLTheme.fg)
                .padding(.horizontal, 14)
                .frame(height: 40)
                .ylGlassCapsule()
            }
            .accessibilityLabel("Notebook")

            Spacer(minLength: 0)

            Button {
                withAnimation(WriteLayout.spring) { model.isNavigatorOpen = false }
            } label: {
                Image(systemName: "sidebar.left")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(YLTheme.fg)
            }
            .buttonStyle(.plain)
            .ylSizedGlassCircle(side: 40)
            .accessibilityLabel("Close notebooks")
        }
        .padding(.horizontal, 12)
    }

    private var sectionChips: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(model.notebook?.sections ?? []) { section in
                    let selected = section.id == model.section?.id
                    let color = sectionColor(section)
                    Button {
                        YLHaptics.tap()
                        model.selectSection(section.id)
                    } label: {
                        HStack(spacing: 6) {
                            Circle()
                                .fill(selected ? Color.white : color)
                                .frame(width: 8, height: 8)
                            Text(section.title)
                                .font(.subheadline.weight(.semibold))
                                .lineLimit(1)
                        }
                        .foregroundStyle(selected ? Color.white : YLTheme.fg)
                        .padding(.horizontal, 12)
                        .frame(height: 34)
                        .ylGlassCapsule(tint: selected ? color : color.opacity(0.14))
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 2)
        }
    }

    private var pageList: some View {
        ScrollView {
            LazyVStack(spacing: 8) {
                ForEach(model.section?.pages ?? []) { page in
                    WriteNavPageRow(
                        page: page,
                        selected: page.id == model.selectedPageID,
                        tint: sectionColor(model.section)
                    ) {
                        YLHaptics.tap()
                        model.selectPage(page.id)
                        withAnimation(WriteLayout.spring) { model.isNavigatorOpen = false }
                    }
                }
                Button {
                    YLHaptics.tap()
                    model.addPage()
                } label: {
                    Label("New page", systemImage: "plus")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(YLTheme.fg)
                        .frame(maxWidth: .infinity)
                        .frame(height: 44)
                }
                .buttonStyle(.plain)
                .ylGlassRounded(cornerRadius: 14)
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 12)
        }
        .scrollIndicators(.hidden)
    }

    private func sectionColor(_ section: WriteNavSection?) -> Color {
        guard let section else { return YLTheme.accent }
        return Color(writeHex: section.colorHex) ?? YLTheme.accent
    }
}

private struct WriteNavPageRow: View {
    let page: WriteNavPage
    let selected: Bool
    let tint: Color
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                thumbnail
                VStack(alignment: .leading, spacing: 3) {
                    Text(page.title)
                        .font(.body.weight(.semibold))
                        .foregroundStyle(YLTheme.fg)
                        .lineLimit(2)
                    Text(page.updated, format: .relative(presentation: .named))
                        .font(.caption)
                        .foregroundStyle(YLTheme.muted)
                }
                Spacer(minLength: 0)
            }
            .padding(8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .ylGlassRounded(cornerRadius: 14, tint: selected ? tint.opacity(0.22) : nil)
    }

    private var thumbnail: some View {
        let shape = RoundedRectangle(cornerRadius: 8, style: .continuous)
        return ZStack {
            shape.fill(Color.white)
            if let url = page.thumbnailURL {
                AsyncImage(url: url) { image in
                    image.resizable().scaledToFill()
                } placeholder: {
                    WriteThumbLines()
                }
            } else {
                WriteThumbLines()
            }
        }
        .frame(width: 52, height: 68)
        .clipShape(shape)
        .overlay { shape.strokeBorder(Color.black.opacity(0.08), lineWidth: 0.5) }
    }
}

/// Faint ruled lines standing in for a page thumbnail.
private struct WriteThumbLines: View {
    var body: some View {
        Canvas { context, size in
            var y: CGFloat = 12
            var i = 0
            while y < size.height - 6 {
                let width = (size.width - 14) * (i % 3 == 2 ? 0.55 : 1)
                let rect = CGRect(x: 7, y: y, width: width, height: 2)
                context.fill(Path(roundedRect: rect, cornerRadius: 1), with: .color(.black.opacity(0.12)))
                y += 8
                i += 1
            }
        }
    }
}

extension Color {
    /// `#RRGGBB` or `RRGGBB`.
    init?(writeHex hex: String) {
        var s = hex.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.hasPrefix("#") { s.removeFirst() }
        guard s.count == 6, let v = UInt32(s, radix: 16) else { return nil }
        self.init(
            red: Double((v >> 16) & 0xFF) / 255,
            green: Double((v >> 8) & 0xFF) / 255,
            blue: Double(v & 0xFF) / 255
        )
    }
}
