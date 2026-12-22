// Plays notes on recorded instruments and writes one WAV per instrument, faster than real time.
// music.py compiles and runs this. Input is a JSON file:
//   { "seconds": 12, "stems": [ { "name", "instrument": "/path/x.exs or .sf2", "program": 0,
//     "notes": [[start, length, midi, velocity]], "cc": [[time, controller, value]] } ] }
import AVFoundation

struct Stem: Decodable { let name: String; let instrument: String; let program: UInt8?; let notes: [[Double]]; let cc: [[Double]]? }
struct Score: Decodable { let seconds: Double; let stems: [Stem] }

func fail(_ s: String) -> Never { FileHandle.standardError.write((s + "\n").data(using: .utf8)!); exit(1) }

let args = CommandLine.arguments
guard args.count == 3 else { fail("play score.json outdir") }
let score = try JSONDecoder().decode(Score.self, from: Data(contentsOf: URL(fileURLWithPath: args[1])))
let rate = 48000.0
let format = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 2)!

for stem in score.stems {
    let engine = AVAudioEngine(), sampler = AVAudioUnitSampler()
    engine.attach(sampler)
    engine.connect(sampler, to: engine.mainMixerNode, format: format)
    try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 512)
    try engine.start()
    let url = URL(fileURLWithPath: stem.instrument)
    do {
        if url.pathExtension.lowercased() == "sf2" {
            try sampler.loadSoundBankInstrument(at: url, program: stem.program ?? 0, bankMSB: 0x79, bankLSB: 0)
        } else { try sampler.loadInstrument(at: url) }
    } catch { fail("could not load \(url.lastPathComponent): \(error.localizedDescription)") }

    enum Kind { case off, cc, on }
    var events: [(Int, Kind, UInt8, UInt8)] = []
    for n in stem.notes {
        events.append((Int(n[0] * rate), .on, UInt8(n[2]), UInt8(max(1, min(127, n[3])))))
        events.append((Int((n[0] + n[1]) * rate), .off, UInt8(n[2]), 0))
    }
    for c in stem.cc ?? [] { events.append((Int(c[0] * rate), .cc, UInt8(c[1]), UInt8(max(0, min(127, c[2]))))) }
    let order: [Kind: Int] = [.off: 0, .cc: 1, .on: 2]
    events.sort { ($0.0, order[$0.1]!) < ($1.0, order[$1.1]!) }

    let out = URL(fileURLWithPath: args[2]).appendingPathComponent(stem.name + ".wav")
    let settings: [String: Any] = [AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: rate, AVNumberOfChannelsKey: 2,
                                   AVLinearPCMBitDepthKey: 32, AVLinearPCMIsFloatKey: true]
    let file = try AVAudioFile(forWriting: out, settings: settings)
    let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 512)!
    let total = Int(score.seconds * rate)
    var at = 0, next = 0
    while at < total {
        while next < events.count && events[next].0 <= at {
            let e = events[next]
            switch e.1 {
            case .on: sampler.startNote(e.2, withVelocity: e.3, onChannel: 0)
            case .off: sampler.stopNote(e.2, onChannel: 0)
            case .cc: sampler.sendController(e.2, withValue: e.3, onChannel: 0)
            }
            next += 1
        }
        var n = min(512, total - at)
        if next < events.count { n = max(1, min(n, events[next].0 - at)) }
        guard try engine.renderOffline(AVAudioFrameCount(n), to: buffer) == .success else { fail("render stopped") }
        try file.write(from: buffer)
        at += n
    }
    engine.stop()
    print("\(stem.name) \(stem.notes.count) notes")
}
