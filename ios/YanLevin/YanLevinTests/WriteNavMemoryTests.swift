import XCTest
@testable import YanLevin

@MainActor
final class WriteNavMemoryTests: XCTestCase {
    private var suite: UserDefaults!
    private let suiteName = "yl.write.nav.tests"

    override func setUp() {
        super.setUp()
        UserDefaults().removePersistentDomain(forName: suiteName)
        suite = UserDefaults(suiteName: suiteName)
    }

    override func tearDown() {
        UserDefaults().removePersistentDomain(forName: suiteName)
        super.tearDown()
    }

    private func tree() -> [WriteNavNotebook] {
        func page(_ id: String) -> WriteNavPage { WriteNavPage(id: id, title: id, updated: Date()) }
        return [
            WriteNavNotebook(id: "nb1", title: "One", sections: [
                WriteNavSection(id: "nov", title: "November", colorHex: "#2BA8A0", pages: [page("n1"), page("n2")]),
                WriteNavSection(id: "dec", title: "December", colorHex: "#E0803A", pages: [page("d1"), page("d2")]),
            ]),
            WriteNavNotebook(id: "nb2", title: "Two", sections: [
                WriteNavSection(id: "s", title: "S", colorHex: "#7A6FD6", pages: [page("p1")]),
            ]),
        ]
    }

    func testCollapseAndSelectionSurviveARelaunch() {
        let first = WriteShellModel(notebooks: tree(), loadsFromAPI: false, memory: WriteNavMemory(defaults: suite))
        first.navMemory.setCollapsed(true, section: "nov", in: "nb1")
        first.selectSection("dec")
        first.selectPage("d2")
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))

        let second = WriteShellModel(notebooks: tree(), loadsFromAPI: false, memory: WriteNavMemory(defaults: suite))
        XCTAssertEqual(second.selectedNotebookID, "nb1")
        XCTAssertEqual(second.selectedSectionID, "dec")
        XCTAssertEqual(second.selectedPageID, "d2")
        XCTAssertTrue(second.navMemory.isCollapsed(section: "nov", in: "nb1"))
        XCTAssertFalse(second.navMemory.isCollapsed(section: "dec", in: "nb1"))
    }

    func testOpeningAPageInAnotherSectionSelectsThatSection() {
        let model = WriteShellModel(notebooks: tree(), loadsFromAPI: false, memory: WriteNavMemory(defaults: nil))
        model.selectPage("d2")
        XCTAssertEqual(model.selectedSectionID, "dec")
        XCTAssertEqual(model.page?.id, "d2")
    }

    func testCollapseIsPerNotebook() {
        let memory = WriteNavMemory(defaults: suite)
        memory.setCollapsed(true, section: "x", in: "nb1")
        XCTAssertTrue(memory.isCollapsed(section: "x", in: "nb1"))
        XCTAssertFalse(memory.isCollapsed(section: "x", in: "nb2"))
    }

    func testNewSectionIsExpandedAndKeepsSavedStates() {
        let memory = WriteNavMemory(defaults: suite)
        memory.setCollapsed(true, section: "nov", in: "nb1")
        let reloaded = WriteNavMemory(defaults: suite)
        XCTAssertFalse(reloaded.isCollapsed(section: "jan", in: "nb1"))
        XCTAssertTrue(reloaded.isCollapsed(section: "nov", in: "nb1"))
    }

    func testDeletedPageFallsBackToItsSection() {
        let saved = WriteNavMemory.Selection(notebookID: "nb1", sectionID: "dec", pageID: "gone")
        let pick = WriteNavMemory.resolve(saved, in: tree())
        XCTAssertEqual(pick, WriteNavMemory.Selection(notebookID: "nb1", sectionID: "dec", pageID: "d1"))
    }

    func testDeletedSectionFallsBackToItsNotebook() {
        let saved = WriteNavMemory.Selection(notebookID: "nb2", sectionID: "gone", pageID: "gone")
        let pick = WriteNavMemory.resolve(saved, in: tree())
        XCTAssertEqual(pick, WriteNavMemory.Selection(notebookID: "nb2", sectionID: "s", pageID: "p1"))
    }

    func testDeletedNotebookFallsBackToTheFirst() {
        let saved = WriteNavMemory.Selection(notebookID: "gone", sectionID: "gone", pageID: "gone")
        let pick = WriteNavMemory.resolve(saved, in: tree())
        XCTAssertEqual(pick, WriteNavMemory.Selection(notebookID: "nb1", sectionID: "nov", pageID: "n1"))
    }

    func testNothingSavedOpensTheFirstPage() {
        let pick = WriteNavMemory.resolve(WriteNavMemory.Selection(), in: tree())
        XCTAssertEqual(pick?.pageID, "n1")
    }

    func testMovedPageFollowsThePage() {
        var moved = tree()
        let page = moved[0].sections[0].pages.removeFirst()
        moved[1].sections[0].pages.append(page)
        let saved = WriteNavMemory.Selection(notebookID: "nb1", sectionID: "nov", pageID: "n1")
        XCTAssertEqual(WriteNavMemory.resolve(saved, in: moved)?.notebookID, "nb2")
    }
}
