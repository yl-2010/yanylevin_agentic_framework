// Trackpad speaker for Yan's Mac.
//
// The motor calls, the tone dictionary, and the voice analysis are adapted
// from nospeaker by Cody Collier (https://github.com/os6/nospeaker), MIT.
// Copyright (c) 2026 Cody Collier. See server/trackpad-speak-LICENSE.txt.
//
// The Force Touch trackpad has no speaker. MultitouchSupport plays sine
// tones on its haptic motor. Level stays at or below 1. Past that the
// driver stalls.

import AVFoundation
import Darwin
import Foundation

let mt = dlopen("/System/Library/PrivateFrameworks/MultitouchSupport.framework/MultitouchSupport", RTLD_NOW)

func sym<T>(_ name: String, _: T.Type) -> T? {
    guard let mt, let p = dlsym(mt, name) else { return nil }
    return unsafeBitCast(p, to: T.self)
}

typealias CreateList = @convention(c) () -> Unmanaged<CFArray>?
typealias GetID = @convention(c) (UnsafeMutableRawPointer, UnsafeMutablePointer<UInt64>) -> Int32
typealias IsBuiltIn = @convention(c) (UnsafeMutableRawPointer) -> Bool
typealias ActuatorCreate = @convention(c) (UInt64) -> Unmanaged<CFTypeRef>?
typealias ActuatorOpen = @convention(c) (CFTypeRef) -> Int32
typealias ActuatorClose = @convention(c) (CFTypeRef) -> Int32
typealias ActuationCreate = @convention(c) (CFDictionary, Int32) -> UnsafeMutableRawPointer?
typealias ActuationPlay = @convention(c) (UnsafeMutableRawPointer, UnsafeMutableRawPointer, UInt32, Float, Float) -> Int32

let createList = sym("MTDeviceCreateList", CreateList.self)
let getID = sym("MTDeviceGetDeviceID", GetID.self)
let isBuiltIn = sym("MTDeviceIsBuiltIn", IsBuiltIn.self)
let actuatorCreate = sym("MTActuatorCreateFromDeviceID", ActuatorCreate.self)
let actuatorOpen = sym("MTActuatorOpen", ActuatorOpen.self)
let actuatorClose = sym("MTActuatorClose", ActuatorClose.self)
let actuationCreate = sym("MTActuationCreateFromDictionary", ActuationCreate.self)
let actuationPlay = sym("MTActuationActuate", ActuationPlay.self)

var tb = mach_timebase_info_data_t()
mach_timebase_info(&tb)
let ticksPerSecond = 1e9 * Double(tb.denom) / Double(tb.numer)
var actuations = 0
var motor: CFTypeRef?
var motorPointer: UnsafeMutableRawPointer?
var motorBuiltIn = false

func die(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

func holdLock() {
    let dir = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent(".yanylevin/trackpad-speak", isDirectory: true)
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let path = dir.appendingPathComponent("play.lock").path
    let fd = open(path, O_CREAT | O_RDWR, 0o600)
    if fd < 0 || flock(fd, LOCK_EX | LOCK_NB) != 0 {
        die("The trackpad is already playing.")
    }
}

enum DeviceChoice { case auto, external, builtin }

func openMotor(_ choice: DeviceChoice) {
    guard let createList, let getID, let actuatorCreate, let actuatorOpen,
          actuationCreate != nil, actuationPlay != nil else {
        die("This macOS build does not have the trackpad motor calls.")
    }
    guard let list = createList()?.takeRetainedValue(), CFArrayGetCount(list) > 0 else {
        die("No trackpad is connected. Turn on a Magic Trackpad 2 or newer.")
    }
    var ids: [(id: UInt64, builtIn: Bool)] = []
    for i in 0..<CFArrayGetCount(list) {
        guard let raw = CFArrayGetValueAtIndex(list, i) else { continue }
        let dev = UnsafeMutableRawPointer(mutating: raw)
        var id: UInt64 = 0
        if getID(dev, &id) == 0 { ids.append((id, isBuiltIn?(dev) ?? false)) }
    }
    func take(_ d: (id: UInt64, builtIn: Bool)) -> CFTypeRef? {
        guard let ref = actuatorCreate(d.id)?.takeRetainedValue(), actuatorOpen(ref) == 0 else { return nil }
        motorBuiltIn = d.builtIn
        return ref
    }
    if choice == .external || choice == .auto {
        for d in ids where !d.builtIn {
            if let ref = take(d) { motor = ref; return }
        }
        if choice == .external {
            die("No external Force Touch trackpad. Turn on a Magic Trackpad 2 or newer.")
        }
    }
    let ordered = ids.sorted { $0.builtIn && !$1.builtIn }
    for d in ordered {
        if choice == .builtin && !d.builtIn { continue }
        if let ref = take(d) { motor = ref; return }
    }
    die("A trackpad is connected, but it has no Force Touch motor.")
}

func play(_ tones: [(hz: Double, amp: Double)], ms: Double, level: Float) {
    guard let motorPointer, !tones.isEmpty, ms > 0 else { return }
    let sum = max(tones.reduce(0) { $0 + $1.amp }, 0.0001)
    let shape: [String: Any] = [
        "BaseWaveform": ["Type": "Gaussian", "Amplitude": 0.0, "DurationMS": ms],
        "Tones": tones.map {
            [
                "Type": "Sine",
                "Amplitude": $0.amp / sum,
                "DurationMS": ms,
                "DelayMS": 0.0,
                "FrequencykHz": min(4.0, max(0.1, $0.hz)) / 1000,
            ]
        },
    ]
    guard let act = actuationCreate!(shape as CFDictionary, 0) else { return }
    _ = actuationPlay!(act, motorPointer, 0, min(1, max(0, level)), 0)
    Unmanaged<AnyObject>.fromOpaque(act).release()
    actuations += 1
}

func waitUntil(_ t: UInt64) {
    let margin = UInt64(0.0015 * ticksPerSecond)
    while true {
        let n = mach_absolute_time()
        if n >= t { return }
        if t - n > margin { usleep(useconds_t(Double(t - n - margin) / ticksPerSecond * 1e6)) }
    }
}

struct Frame {
    var formants: [Double] = [500, 1500, 2500]
    var amps: [Double] = [1, 0.5, 0.25]
    var level: Float = 0
    var voiced = false
    var f0 = 110.0
}

let hop = 0.010
let sampleRate = 16000.0

struct C {
    var re: Double, im: Double
    static func + (l: C, r: C) -> C { C(re: l.re + r.re, im: l.im + r.im) }
    static func - (l: C, r: C) -> C { C(re: l.re - r.re, im: l.im - r.im) }
    static func * (l: C, r: C) -> C { C(re: l.re * r.re - l.im * r.im, im: l.re * r.im + l.im * r.re) }
    static func / (l: C, r: C) -> C {
        let d = r.re * r.re + r.im * r.im
        return C(re: (l.re * r.re + l.im * r.im) / d, im: (l.im * r.re - l.re * r.im) / d)
    }
}

func lpc(_ x: [Double], order p: Int) -> ([Double], Double) {
    var r = [Double](repeating: 0, count: p + 1)
    for k in 0...p {
        var s = 0.0
        for i in k..<x.count { s += x[i] * x[i - k] }
        r[k] = s
    }
    var a = [Double](repeating: 0, count: p + 1)
    a[0] = 1
    guard r[0] > 1e-12 else { return (a, 0) }
    r[0] *= 1.0001
    var e = r[0]
    for i in 1...p {
        var acc = r[i]
        for j in 1..<i { acc += a[j] * r[i - j] }
        let k = -acc / e
        var na = a
        for j in 1..<i { na[j] = a[j] + k * a[i - j] }
        na[i] = k
        a = na
        e *= 1 - k * k
    }
    return (a, e)
}

func roots(_ a: [Double]) -> [C] {
    let p = a.count - 1
    var z = (0..<p).map { k -> C in
        let ang = 2 * Double.pi * Double(k) / Double(p) + 0.4
        return C(re: 0.9 * cos(ang), im: 0.9 * sin(ang))
    }
    func poly(_ x: C) -> C {
        var s = C(re: 1, im: 0)
        for k in 1...p { s = s * x + C(re: a[k], im: 0) }
        return s
    }
    for _ in 0..<300 {
        var moved = 0.0
        for i in 0..<p {
            var d = C(re: 1, im: 0)
            for j in 0..<p where j != i { d = d * (z[i] - z[j]) }
            if d.re == 0 && d.im == 0 { d = C(re: 1e-12, im: 0) }
            let step = poly(z[i]) / d
            z[i] = z[i] - step
            moved = max(moved, abs(step.re) + abs(step.im))
        }
        if moved < 1e-10 { break }
    }
    return z
}

func analyse(_ x: [Float]) -> [Frame] {
    let win = Int(0.025 * sampleRate)
    let hopN = Int(hop * sampleRate)
    let order = 18
    guard x.count >= win else { return [] }
    let hamming = (0..<win).map { 0.54 - 0.46 * cos(2 * .pi * Double($0) / Double(win - 1)) }
    var frames: [Frame] = []
    var rmsList: [Double] = []
    var prev = Frame()
    var i = 0
    while i + win <= x.count {
        let seg = (0..<win).map { Double(x[i + $0]) }
        rmsList.append(sqrt(seg.reduce(0) { $0 + $1 * $1 } / Double(win)))
        var f = prev
        var zc = 0
        for k in 1..<win where (seg[k] >= 0) != (seg[k - 1] >= 0) { zc += 1 }
        var bestLag = 0
        var bestR = 0.0
        for lag in Int(sampleRate / 300)...Int(sampleRate / 70) where lag < win - 40 {
            var s = 0.0, ea = 0.0, eb = 0.0
            let n = win - lag
            for k in 0..<n {
                s += seg[k] * seg[k + lag]
                ea += seg[k] * seg[k]
                eb += seg[k + lag] * seg[k + lag]
            }
            let r = s / max(sqrt(ea * eb), 1e-12)
            if r > bestR { bestR = r; bestLag = lag }
        }
        f.voiced = bestR > 0.35 && Double(zc) / Double(win) < 0.22
        if f.voiced, bestLag > 0 { f.f0 = sampleRate / Double(bestLag) }
        var pe = [Double](repeating: 0, count: win)
        for k in 0..<win { pe[k] = (seg[k] - 0.97 * (k > 0 ? seg[k - 1] : 0)) * hamming[k] }
        let (a, err) = lpc(pe, order: order)
        var cands: [Double] = []
        if err > 0 {
            for z in roots(a) where z.im > 0 {
                let hz = atan2(z.im, z.re) * sampleRate / (2 * .pi)
                let bw = -log(max(1e-9, sqrt(z.re * z.re + z.im * z.im))) * sampleRate / .pi
                if hz > 150, hz < 4200, bw < 500 { cands.append(hz) }
            }
        }
        func pick(_ lo: Double, _ hi: Double, near: Double) -> Double? {
            cands.filter { $0 >= lo && $0 <= hi }.min { abs($0 - near) < abs($1 - near) }
        }
        if let f1 = pick(200, 1000, near: prev.formants[0]) { f.formants[0] = f1 }
        if let f2 = pick(max(f.formants[0] + 200, 650), 2700, near: prev.formants[1]) { f.formants[1] = f2 }
        if let f3 = pick(max(f.formants[1] + 300, 1700), 3900, near: prev.formants[2]) { f.formants[2] = f3 }
        if err > 0 {
            f.amps = f.formants.map { hz in
                let w = 2 * Double.pi * hz / sampleRate
                var re = 0.0, im = 0.0
                for k in 0...order {
                    re += a[k] * cos(w * Double(k))
                    im -= a[k] * sin(w * Double(k))
                }
                return 1 / max(sqrt(re * re + im * im), 1e-6)
            }
        }
        frames.append(f)
        prev = f
        i += hopN
    }
    let peak = rmsList.max() ?? 1
    for k in frames.indices {
        let rel = rmsList[k] / max(peak, 1e-9)
        frames[k].level = rel < 0.02 ? 0 : Float(min(1, pow(rel, 0.45)))
        if frames[k].level == 0 { frames[k].voiced = false }
    }
    func median(_ v: [Double]) -> Double { v.sorted()[v.count / 2] }
    let raw = frames
    for k in frames.indices {
        let lo = max(0, k - 2)
        let hi = min(frames.count - 1, k + 2)
        for j in 0..<3 { frames[k].formants[j] = median((lo...hi).map { raw[$0].formants[j] }) }
        frames[k].f0 = min(250, max(70, median((lo...hi).map { raw[$0].f0 })))
    }
    return frames
}

func voiceTones(_ f: Frame) -> [(hz: Double, amp: Double)] {
    let w = [f.amps[0], f.amps[1] * 1.8]
    let sum = max(w[0] + w[1], 1e-9)
    return [(f.formants[0], w[0] / sum), (f.formants[1], w[1] / sum)]
}

func playFrames(_ frames: [Frame], maxSec: Double) -> Double {
    guard !frames.isEmpty else { return 0 }
    let total = min(Double(frames.count) * hop, maxSec)
    let start = mach_absolute_time()
    var t = 0.0
    while t < total {
        let f = frames[min(frames.count - 1, Int(t / hop))]
        var step = 0.005
        if f.level > 0 {
            if f.voiced {
                step = 1 / f.f0
                play(voiceTones(f), ms: step * 1000, level: f.level)
            } else {
                step = 0.004
                play((0..<3).map { _ in (Double.random(in: 2700...4300), 1.0) }, ms: step * 1000, level: f.level * 0.7)
            }
        }
        t += step
        waitUntil(start + UInt64(t * ticksPerSecond))
    }
    return t
}

func loadMono16k(_ url: URL) throws -> [Float] {
    let file = try AVAudioFile(forReading: url)
    let src = file.processingFormat
    guard let inBuf = AVAudioPCMBuffer(pcmFormat: src, frameCapacity: AVAudioFrameCount(file.length)) else {
        die("Could not read that audio file.")
    }
    try file.read(into: inBuf)
    guard let dst = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: 1, interleaved: false) else {
        die("Could not read that audio file.")
    }
    if src.sampleRate == sampleRate, src.channelCount == 1, let ch = inBuf.floatChannelData?[0] {
        return Array(UnsafeBufferPointer(start: ch, count: Int(inBuf.frameLength)))
    }
    guard let converter = AVAudioConverter(from: src, to: dst) else { die("Could not read that audio file.") }
    let outCount = AVAudioFrameCount(Double(inBuf.frameLength) * sampleRate / src.sampleRate) + 64
    guard let outBuf = AVAudioPCMBuffer(pcmFormat: dst, frameCapacity: outCount) else {
        die("Could not read that audio file.")
    }
    var fed = false
    var convertError: NSError?
    converter.convert(to: outBuf, error: &convertError) { _, status in
        if fed {
            status.pointee = .noDataNow
            return nil
        }
        fed = true
        status.pointee = .haveData
        return inBuf
    }
    if let convertError { die(convertError.localizedDescription) }
    guard let ch = outBuf.floatChannelData?[0] else { die("That audio file was empty.") }
    return Array(UnsafeBufferPointer(start: ch, count: Int(outBuf.frameLength)))
}

func playTone(hz: Double, ms: Double, level: Float) {
    let f = min(4000, max(100, hz))
    let dur = max(0.02, ms / 1000)
    let start = mach_absolute_time()
    var t = 0.0
    while t < dur {
        let step = min(0.02, dur - t)
        play([(f, 1)], ms: step * 1000, level: level)
        t += step
        waitUntil(start + UInt64(t * ticksPerSecond))
    }
}

func argValue(_ args: [String], _ flag: String) -> String? {
    guard let i = args.firstIndex(of: flag), i + 1 < args.count else { return nil }
    return args[i + 1]
}

func finish(seconds: Double) -> Never {
    if let motor { _ = actuatorClose?(motor) }
    let device = motorBuiltIn ? "builtin" : "external"
    let line = "{\"ok\":true,\"device\":\"\(device)\",\"seconds\":\(String(format: "%.3f", seconds)),\"actuations\":\(actuations)}\n"
    FileHandle.standardOutput.write(Data(line.utf8))
    exit(0)
}

holdLock()
let args = Array(CommandLine.arguments.dropFirst())
guard !args.isEmpty else { die("Use tone or file.") }
let deviceFlag = argValue(args, "--device") ?? "auto"
let choice: DeviceChoice
switch deviceFlag {
case "external": choice = .external
case "builtin": choice = .builtin
case "auto": choice = .auto
default: die("Device must be auto, external, or builtin.")
}
let maxSec = Double(argValue(args, "--max-sec") ?? "600") ?? 600
let positionals = args.enumerated().compactMap { i, a -> String? in
    if a.hasPrefix("-") { return nil }
    if i > 0 && args[i - 1].hasPrefix("--") && args[i - 1] != "--" { return nil }
    return a
}
guard let cmd = positionals.first else { die("Use tone or file.") }
openMotor(choice)
guard let motor else { die("No trackpad motor.") }
motorPointer = Unmanaged.passUnretained(motor as AnyObject).toOpaque()

if cmd == "tone" {
    let hz = Double(argValue(args, "--hz") ?? "440") ?? 440
    let ms = min(maxSec * 1000, Double(argValue(args, "--ms") ?? "200") ?? 200)
    let level = Float(argValue(args, "--level") ?? "0.7") ?? 0.7
    playTone(hz: hz, ms: ms, level: min(1, max(0, level)))
    finish(seconds: ms / 1000)
}

if cmd == "file" {
    guard positionals.count >= 2 else { die("file needs a path.") }
    let url = URL(fileURLWithPath: positionals[1])
    let samples: [Float]
    do { samples = try loadMono16k(url) } catch { die("Could not read that audio file.") }
    var frames = analyse(samples)
    while let first = frames.first, first.level == 0 { frames.removeFirst() }
    while let last = frames.last, last.level == 0 { frames.removeLast() }
    let seconds = playFrames(frames, maxSec: maxSec)
    finish(seconds: seconds)
}

die("Use tone or file.")
