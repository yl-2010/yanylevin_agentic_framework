import XCTest
@testable import YanLevin

final class LocationOutboxTests: XCTestCase {
    private var file: URL!
    private var mac: FakeMac!

    override func setUp() {
        file = URL.temporaryDirectory.appending(path: "outbox-\(UUID().uuidString)/box.json")
        mac = FakeMac()
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
    }

    private func outbox() -> LocationOutbox {
        LocationOutbox(file: file) { [mac] in await mac!.take($0) }
    }

    private func fix(_ name: String, source: String = "ios", visit: String? = nil) -> AgentPhoneLocation {
        AgentPhoneLocation(latitude: 47.1234, longitude: -122.1234, fixAt: name, source: source, visitKind: visit)
    }

    func testReportsWaitForTheNetworkAndArriveInOrder() async {
        let box = outbox()
        await mac.answer(.failed)
        for name in ["1", "2", "3"] { await box.add(fix(name)); await box.flush() }
        await mac.answer(.taken)
        await box.flush()
        let got = await mac.taken
        let waiting = await box.waiting
        XCTAssertEqual(got, ["1", "2", "3"])
        XCTAssertTrue(waiting.isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
    }

    func testAnEventDuringASendIsSentNext() async {
        let box = outbox()
        await box.add(fix("slow"))
        await mac.hold()
        let first = Task { await box.flush() }
        await mac.waitUntilAsked()
        await box.add(fix("left home", source: "geofence", visit: "departure"))
        await box.flush()
        await mac.release()
        await first.value
        let got = await mac.taken
        XCTAssertEqual(got, ["slow", "left home"])
    }

    func testReportsOutliveTheApp() async {
        await outbox().add(fix("left home", source: "geofence", visit: "departure"))
        let relaunched = outbox()
        await relaunched.flush()
        let got = await mac.taken
        XCTAssertEqual(got, ["left home"])
    }

    func testARefusedReportDoesNotBlockTheNext() async {
        let box = outbox()
        await mac.answer(.refused, for: "bad")
        await box.add(fix("bad"))
        await box.add(fix("good"))
        await box.flush()
        let got = await mac.taken
        let waiting = await box.waiting
        XCTAssertEqual(got, ["good"])
        XCTAssertTrue(waiting.isEmpty)
    }

    func testSittingStillOfflineKeepsOneHeartbeat() async {
        let box = outbox()
        for _ in 0..<5 { await box.add(fix("same", source: "periodic")) }
        let waiting = await box.waiting
        XCTAssertEqual(waiting.count, 1)
    }

    func testAFullOutboxKeepsArrivalsAndDepartures() async {
        let box = outbox()
        await box.add(fix("left home", source: "geofence", visit: "departure"))
        for n in 0..<(LocationOutbox.limit + 5) { await box.add(fix("\(n)")) }
        let waiting = await box.waiting
        XCTAssertEqual(waiting.count, LocationOutbox.limit)
        XCTAssertEqual(waiting.first?.fixAt, "left home")
        XCTAssertEqual(waiting.last?.fixAt, "\(LocationOutbox.limit + 4)")
    }

    func testAReportWaitsForItsAddress() async {
        let box = outbox()
        let id = await box.add(fix("no address"), needsAddress: true)
        await box.flush()
        let early = await mac.taken
        XCTAssertEqual(early, [])
        await box.update(id, fix("with address"))
        await box.flush()
        let got = await mac.taken
        XCTAssertEqual(got, ["with address"])
    }

    func testReadsWhenTheSigningEnds() {
        let plist = #"<?xml version="1.0"?><plist version="1.0"><dict><key>ExpirationDate</key><date>2030-01-15T10:20:30Z</date></dict></plist>"#
        let profile = Data([0x30, 0x82, 0xFF]) + Data(plist.utf8) + Data([0xA0, 0x00])
        XCTAssertEqual(AppBuildReporter.signingEnd(in: profile)?.ISO8601Format(), "2030-01-15T10:20:30Z")
        XCTAssertNil(AppBuildReporter.signingEnd(in: Data("nothing".utf8)))
    }

    func testSignOutEmptiesIt() async {
        let box = outbox()
        await box.add(fix("1"))
        await box.clear()
        let waiting = await outbox().waiting
        XCTAssertTrue(waiting.isEmpty)
    }
}

private actor FakeMac {
    private(set) var taken: [String] = []
    private var usual = LocationOutbox.Answer.taken
    private var special: [String: LocationOutbox.Answer] = [:]
    private var held = false
    private var asked = false

    func answer(_ answer: LocationOutbox.Answer) { usual = answer }
    func answer(_ answer: LocationOutbox.Answer, for name: String) { special[name] = answer }
    func hold() { held = true }
    func release() { held = false }

    func waitUntilAsked() async {
        while !asked { try? await Task.sleep(for: .milliseconds(5)) }
    }

    func take(_ fix: AgentPhoneLocation) async -> LocationOutbox.Answer {
        asked = true
        while held { try? await Task.sleep(for: .milliseconds(5)) }
        let name = fix.fixAt ?? ""
        let answer = special[name] ?? usual
        if answer == .taken { taken.append(name) }
        return answer
    }
}
