import Foundation

/// What the Write navigator remembers between launches: the open notebook,
/// section, and page, and which sections Yan collapsed. Collapse is stored per
/// notebook and section id, and only for sections he toggled. A section the
/// store has never seen (a new month the AP job added) is expanded and no
/// saved state changes.
@MainActor
final class WriteNavMemory: ObservableObject {
    private enum Key {
        static let notebook = "yl.write.nav.notebook"
        static let section = "yl.write.nav.section"
        static let page = "yl.write.nav.page"
        static let collapsed = "yl.write.nav.collapsed"
    }

    struct Selection: Equatable {
        var notebookID: String?
        var sectionID: String?
        var pageID: String?
    }

    static let standard = WriteNavMemory(defaults: .standard)

    /// Notebook id, then section id, then true when collapsed.
    @Published private(set) var collapsed: [String: [String: Bool]]
    private let defaults: UserDefaults?

    /// A nil `defaults` keeps everything in memory only.
    init(defaults: UserDefaults?) {
        self.defaults = defaults
        collapsed = defaults?.dictionary(forKey: Key.collapsed) as? [String: [String: Bool]] ?? [:]
    }

    var selection: Selection {
        get {
            Selection(
                notebookID: defaults?.string(forKey: Key.notebook),
                sectionID: defaults?.string(forKey: Key.section),
                pageID: defaults?.string(forKey: Key.page)
            )
        }
        set {
            guard let defaults else { return }
            defaults.set(newValue.notebookID, forKey: Key.notebook)
            defaults.set(newValue.sectionID, forKey: Key.section)
            defaults.set(newValue.pageID, forKey: Key.page)
        }
    }

    func isCollapsed(section sectionID: String, in notebookID: String?) -> Bool {
        guard let notebookID else { return false }
        return collapsed[notebookID]?[sectionID] ?? false
    }

    func setCollapsed(_ value: Bool, section sectionID: String, in notebookID: String?) {
        guard let notebookID, isCollapsed(section: sectionID, in: notebookID) != value else { return }
        collapsed[notebookID, default: [:]][sectionID] = value
        defaults?.set(collapsed, forKey: Key.collapsed)
    }

    /// Picks what to show once the tree is known. A deleted page falls back to
    /// its section, a deleted section to its notebook, a deleted or
    /// hidden notebook to the first one in the picker.
    static func resolve(_ saved: Selection, in all: [WriteNavNotebook]) -> Selection? {
        let notebooks = all.filter { !$0.hidden }
        guard let first = notebooks.first else { return nil }
        if let pageID = saved.pageID {
            for notebook in notebooks {
                for section in notebook.sections where section.pages.contains(where: { $0.id == pageID }) {
                    return Selection(notebookID: notebook.id, sectionID: section.id, pageID: pageID)
                }
            }
        }
        let notebook = notebooks.first { $0.id == saved.notebookID } ?? first
        let section = notebook.sections.first { $0.id == saved.sectionID } ?? notebook.sections.first
        return Selection(notebookID: notebook.id, sectionID: section?.id, pageID: section?.pages.first?.id)
    }
}

extension WriteShellModel {
    /// Opens the saved notebook, section, and page, or the nearest thing that
    /// still exists. Nothing is open when the picker is empty.
    func restoreNavSelection() {
        navMemoryApplied = true
        let pick = WriteNavMemory.resolve(navMemory.selection, in: notebooks)
        selectedNotebookID = pick?.notebookID
        selectedSectionID = pick?.sectionID
        selectedPageID = pick?.pageID
    }

    func startSavingNavSelection() {
        navSaveSink = objectWillChange
            .receive(on: DispatchQueue.main)
            .sink { [weak self] in self?.saveNavSelection() }
    }

    private func saveNavSelection() {
        guard navMemoryApplied, let notebook, let section, let page else { return }
        guard notebook.id != "linked" else { return }
        navMemory.selection = WriteNavMemory.Selection(
            notebookID: notebook.id, sectionID: section.id, pageID: page.id
        )
    }
}
