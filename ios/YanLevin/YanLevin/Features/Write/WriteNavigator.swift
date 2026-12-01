import SwiftUI
import UIKit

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
/// Opaque Home page fill, like the agent panel, so the canvas never shows through.
struct WriteNavigatorView: View {
    @ObservedObject var model: WriteShellModel
    var topInset: CGFloat

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.ylPalette) private var palette

    @State private var renaming: WriteNavPage?
    @State private var renameTitle = ""
    @State private var naming: Naming?
    @State private var namingTitle = ""
    @State private var trashing: Trash?

    private enum Naming: Equatable {
        case newNotebook, newSection
        case notebook(String), section(String)

        var title: String {
            switch self {
            case .newNotebook: "New Notebook"
            case .newSection: "New Section"
            case .notebook: "Rename Notebook"
            case .section: "Rename Section"
            }
        }

        var action: String {
            switch self {
            case .newNotebook, .newSection: "Create"
            case .notebook, .section: "Rename"
            }
        }
    }

    private enum Trash: Equatable {
        case notebook(String, title: String)
        case section(String, title: String)

        var title: String {
            switch self {
            case let .notebook(_, title), let .section(_, title): "Delete \"\(title)\"?"
            }
        }

        var button: String {
            switch self {
            case .notebook: "Delete Notebook"
            case .section: "Delete Section"
            }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            header
            list
        }
        .padding(.top, max(topInset - 8, 12))
        .frame(maxHeight: .infinity, alignment: .top)
        .background(YLTheme.pageFill(colorScheme, palette: palette), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .shadow(color: .black.opacity(0.12), radius: 16, x: 4, y: 0)
        .alert(naming?.title ?? "", isPresented: Binding(get: { naming != nil }, set: { if !$0 { naming = nil } })) {
            TextField("Name", text: $namingTitle)
            Button("Cancel", role: .cancel) {}
            Button(naming?.action ?? "OK") { commitNaming() }
        }
        .confirmationDialog(
            trashing?.title ?? "",
            isPresented: Binding(get: { trashing != nil }, set: { if !$0 { trashing = nil } }),
            titleVisibility: .visible
        ) {
            Button(trashing?.button ?? "Delete", role: .destructive) { commitTrash() }
        } message: {
            Text("Its pages move to the trash.")
        }
        #if DEBUG
        .task {
            guard let prompt = UserDefaults.standard.string(forKey: "YLWriteNavPrompt") else { return }
            try? await Task.sleep(for: .seconds(3))
            if model.notebooks.isEmpty, let first = WriteNavNotebook.placeholders.first {
                model.notebooks = WriteNavNotebook.placeholders
                model.selectNotebook(first.id)
            }
            switch prompt {
            case "notebook": name(.newNotebook)
            case "section": name(.newSection)
            default: break
            }
        }
        #endif
    }

    private func name(_ next: Naming, current: String = "") {
        namingTitle = current
        naming = next
    }

    private func commitNaming() {
        guard let naming else { return }
        YLHaptics.tap()
        withAnimation {
            switch naming {
            case .newNotebook: model.addNotebook(titled: namingTitle)
            case .newSection: model.addSection(titled: namingTitle)
            case let .notebook(id): model.renameNotebook(id, to: namingTitle)
            case let .section(id): model.renameSection(id, to: namingTitle)
            }
        }
    }

    private func commitTrash() {
        guard let trashing else { return }
        withAnimation {
            switch trashing {
            case let .notebook(id, _): model.deleteNotebook(id)
            case let .section(id, _): model.deleteSection(id)
            }
        }
    }

    private var header: some View {
        HStack(spacing: 10) {
            Menu {
                Section {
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
                }
                Section {
                    Button("New Notebook", systemImage: "plus") { name(.newNotebook) }
                }
                if let notebook = model.notebook {
                    Section {
                        Button("Rename Notebook", systemImage: "pencil") {
                            name(.notebook(notebook.id), current: notebook.title)
                        }
                        Button("Delete Notebook", systemImage: "trash", role: .destructive) {
                            trashing = .notebook(notebook.id, title: notebook.title)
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

            if model.notebook != nil {
                Button {
                    name(.newSection)
                } label: {
                    Image(systemName: "plus")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(YLTheme.fg)
                        .ylSizedGlassCircle(side: 40)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("New Section")
            }
        }
        .padding(.horizontal, 12)
    }

    private var list: some View {
        ScrollViewReader { proxy in
            List {
                ForEach(model.notebook?.sections ?? []) { section in
                    let selected = section.id == model.section?.id
                    sectionRow(section, selected: selected)
                        .id(section.id)
                    if selected {
                        ForEach(section.pages) { page in
                            pageRow(page, tint: sectionColor(section))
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
                        .listRowInsets(EdgeInsets(top: 4, leading: 24, bottom: 4, trailing: 12))
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                    }
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .scrollIndicators(.hidden)
            .contentMargins(.bottom, 80, for: .scrollContent)
            .onChange(of: model.section?.id) { _, id in
                guard let id else { return }
                withAnimation { proxy.scrollTo(id, anchor: .top) }
            }
        }
        .alert("Rename Page", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField("Title", text: $renameTitle)
            Button("Cancel", role: .cancel) {}
            Button("Rename") {
                if let page = renaming { model.renamePage(page.id, to: renameTitle) }
            }
        }
    }

    private func sectionRow(_ section: WriteNavSection, selected: Bool) -> some View {
        let color = sectionColor(section)
        return Button {
            YLHaptics.tap()
            withAnimation(.snappy) { model.selectSection(section.id) }
        } label: {
            HStack(spacing: 12) {
                RoundedRectangle(cornerRadius: 3, style: .continuous)
                    .fill(color)
                    .frame(width: 6, height: 22)
                Text(section.title)
                    .font(.body.weight(selected ? .semibold : .regular))
                    .foregroundStyle(YLTheme.fg)
                    .lineLimit(1)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(selected ? color.opacity(0.22) : Color.clear)
        )
        .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: 12, style: .continuous))
        .contextMenu {
            Button("Rename Section", systemImage: "pencil") {
                name(.section(section.id), current: section.title)
            }
            Button("Delete Section", systemImage: "trash", role: .destructive) {
                trashing = .section(section.id, title: section.title)
            }
        }
        .accessibilityAddTraits(selected ? .isSelected : [])
        .listRowInsets(EdgeInsets(top: 2, leading: 12, bottom: 2, trailing: 12))
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }

    private func pageRow(_ page: WriteNavPage, tint: Color) -> some View {
        WriteNavPageRow(page: page, selected: page.id == model.selectedPageID, tint: tint) {
            YLHaptics.tap()
            model.selectPage(page.id)
            model.settleNavigator(open: false)
        }
        .contextMenu {
            Button("Rename", systemImage: "pencil") {
                renameTitle = page.title
                renaming = page
            }
            Button("Duplicate", systemImage: "plus.square.on.square") {
                model.duplicatePage(page.id)
            }
            Divider()
            Button("Delete", systemImage: "trash", role: .destructive) {
                withAnimation { model.deletePage(page.id) }
            }
        }
        .listRowInsets(EdgeInsets(top: 4, leading: 24, bottom: 4, trailing: 12))
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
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
        .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    private var thumbnail: some View {
        let shape = RoundedRectangle(cornerRadius: 8, style: .continuous)
        return ZStack {
            shape.fill(Color.white)
            if page.thumbnailURL != nil {
                WriteNavThumb(url: page.thumbnailURL)
            } else {
                WriteThumbLines()
            }
        }
        .frame(width: 52, height: 68)
        .clipShape(shape)
        .overlay { shape.strokeBorder(Color.black.opacity(0.08), lineWidth: 0.5) }
    }
}

/// Page thumbnail from `GET /pages/:id/thumb`. Sends the bearer when there is one.
private struct WriteNavThumb: View {
    let url: URL?
    @State private var image: UIImage?

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image).resizable().scaledToFill()
            } else {
                WriteThumbLines()
            }
        }
        .task(id: url) { await load() }
    }

    private func load() async {
        guard let url else { return }
        var req = URLRequest(url: url)
        if let token = WriteBearer.token() {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        guard let (data, resp) = try? await URLSession.shared.data(for: req),
              (resp as? HTTPURLResponse)?.statusCode == 200,
              let image = UIImage(data: data) else { return }
        self.image = image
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
