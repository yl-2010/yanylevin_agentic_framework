import XCTest
@testable import YanLevin

@MainActor
final class VoiceWorkingTests: XCTestCase {
    func testRubikHoldsThroughDownloadUntilTheCardIsShown() {
        let session = VoiceSession(micEnabled: true, connected: true)
        let reply = VoiceReply(id: "r1", summary: "Calc is Friday", audioUrl: "api/home/agent/voice/audio/r1")

        session.applyDesk(status: "idle", agents: "busy", replies: [], awaitingAudio: false)
        XCTAssertEqual(session.orbPhase, .working)

        session.applyDesk(status: "idle", agents: "idle", replies: [], awaitingAudio: true)
        XCTAssertEqual(session.orbPhase, .working)

        session.applyDesk(status: "idle", agents: "idle", replies: [reply], awaitingAudio: false)
        XCTAssertEqual(session.orbPhase, .working)

        session.noteReplyShown("r1", shown: true)
        XCTAssertEqual(session.orbPhase, .idle)
    }

    func testAProgressCardDoesNotStopRubikWhileASubagentRuns() {
        let session = VoiceSession(micEnabled: true, connected: true)
        let reply = VoiceReply(id: "mid", summary: "Building the page", audioUrl: "api/home/agent/voice/audio/mid")

        session.applyDesk(status: "idle", agents: "busy", replies: [reply], awaitingAudio: false)
        session.noteReplyShown("mid", shown: true)
        XCTAssertEqual(session.orbPhase, .working)

        session.applyDesk(status: "idle", agents: "idle", replies: [reply], awaitingAudio: false)
        XCTAssertEqual(session.orbPhase, .idle)
    }

    func testAnIdleDeskWithAnOldCardStaysGray() {
        let session = VoiceSession(micEnabled: true, connected: true)
        let reply = VoiceReply(id: "old", summary: "Already here", audioUrl: "api/home/agent/voice/audio/old")
        session.applyDesk(status: "idle", agents: "idle", replies: [reply], awaitingAudio: false)
        XCTAssertEqual(session.orbPhase, .idle)
    }

    func testATurnWithNoReplyReturnsToIdle() {
        let session = VoiceSession(micEnabled: true, connected: true)
        session.applyDesk(status: "busy", agents: "busy", replies: [], awaitingAudio: false)
        XCTAssertEqual(session.orbPhase, .working)
        session.applyDesk(status: "idle", agents: "idle", replies: [], awaitingAudio: false)
        XCTAssertEqual(session.orbPhase, .idle)
    }

    func testTheOpenMicStaysTheWaveWhileAgentsRun() {
        let session = VoiceSession(micEnabled: true, connected: true)
        session.preview(recording: true, replies: [])
        session.applyDesk(status: "idle", agents: "busy", replies: [], awaitingAudio: false)
        XCTAssertEqual(session.orbPhase, .listening)
    }
}
