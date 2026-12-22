import Foundation
import ThinkingOrbsKit

// Voice draws its own copies of the px64 thinking-orbs presets so each dot
// keeps the index it was born with. `orbFrame` sorts by depth, and that
// order changes every frame, so a fade between two sorted clouds is two
// different sets of dots. These lists do not sort. A morph lerps index to
// index, then the painter sorts only for overlap.
//
// The numbers are the library's px64 preset after its count and radius
// scales. Amp 1 matches `orbFrame` for wave, rubik, web, and braid.

enum VoiceForm: Equatable {
    case calmWave
    case wave
    case rubik
    case web
    case braid

    static func from(state: OrbState, calm: Bool) -> VoiceForm? {
        if calm, state == .listening { return .calmWave }
        switch state {
        case .listening: return .wave
        case .solving: return .rubik
        case .connecting: return .web
        case .weaving: return .braid
        default: return nil
        }
    }
}

struct VDot {
    var x, y, z, r, white, a: Double
}

struct VLine {
    var i, j: Int
    var white, a, w: Double
}

struct VSpark {
    var i, j: Int
    var f: Double
    var r, white, a: Double
}

struct VoiceCloud {
    var dots: [VDot]
    var lines: [VLine]
    var sparks: [VSpark]
}

enum VSlotKind {
    case pair
    case fadeOut
    case fadeIn
}

struct VSlot {
    var from: Int
    var to: Int
    var kind: VSlotKind
}

struct VoicePaint {
    var dots: [VDot]
    var lines: [(x1: Double, y1: Double, x2: Double, y2: Double, white: Double, a: Double, w: Double)]
}

struct VoiceRearrange {
    var fromForm: VoiceForm
    var toForm: VoiceForm
    var fromMoving: Bool
    var toMoving: Bool
    var fromColor: Double
    var toColor: Double
    var pinned: [VDot]?
    var slots: [VSlot]
}

/// Crown yaw. A set `angle` replaces the projector yaw on every form.
/// A nil angle with a nonzero `offset` adds that many radians to each form's own yaw,
/// so the automatic speed continues from where the crown let go.
/// Nil spin is the phone, and the watch until the crown moves.
struct VoiceSpin {
    var angle: Double?
    var offset: Double
}

enum VoiceOrb {
    static let canvas: Double = 64
    /// Listening's preset speed. Calm multiplies this again.
    static let waveSpeed = 4.388
    static let rubikSpeed = 1.82
    static let webSpeed = 3.315
    static let braidSpeed = 1.625
    /// Projector yaw per unit of each form's clock. The phone keeps these.
    static let waveYaw = 0.18
    static let rubikYaw = 0.55
    static let webYaw = 0.12
    static let braidYaw = 0.4
    static let frozenT = 0.6
    /// Idle clock versus the listening wave. About one crest every nine seconds.
    static let calmTime = 0.075
    /// Radius ripple, as a fraction of the listening wave.
    static let calmAmp = 0.34
    /// Pole-to-pole ripple count, as a fraction of the listening wave.
    static let calmSpatial = 0.5
    static let rearrangeDuration = 0.62

    /// Animation clock for one form. Calm is the listening wave slowed down.
    static func clock(_ form: VoiceForm, moving: Bool, now: TimeInterval) -> Double {
        let sample = moving ? now : frozenT
        switch form {
        case .calmWave: return sample * waveSpeed * calmTime
        case .wave: return sample * waveSpeed
        case .rubik: return sample * rubikSpeed
        case .web: return sample * webSpeed
        case .braid: return sample * braidSpeed
        }
    }

    static func yawRate(_ form: VoiceForm) -> Double {
        switch form {
        case .calmWave, .wave: return waveYaw
        case .rubik: return rubikYaw
        case .web: return webYaw
        case .braid: return braidYaw
        }
    }

    /// Yaw the form would use with no crown. Radians.
    static func automaticYaw(_ form: VoiceForm, moving: Bool, now: TimeInterval) -> Double {
        clock(form, moving: moving, now: now) * yawRate(form)
    }

    static func cloud(_ form: VoiceForm, moving: Bool, now: TimeInterval, spin: VoiceSpin? = nil) -> VoiceCloud {
        let t = clock(form, moving: moving, now: now)
        let yaw = appliedYaw(form, moving: moving, now: now, spin: spin)
        switch form {
        case .calmWave:
            return frameWave(canvas, t, amp: calmAmp, spatial: calmSpatial, yaw: yaw)
        case .wave:
            return frameWave(canvas, t, amp: 1, spatial: 1, yaw: yaw)
        case .rubik:
            return frameRubik(canvas, t, yaw: yaw)
        case .web:
            return frameWeb(canvas, t, yaw: yaw)
        case .braid:
            return frameBraid(canvas, t, yaw: yaw)
        }
    }

    /// Nil keeps `t * yawRate` inside the frame, which is the phone path.
    private static func appliedYaw(
        _ form: VoiceForm,
        moving: Bool,
        now: TimeInterval,
        spin: VoiceSpin?
    ) -> Double? {
        guard let spin else { return nil }
        if let angle = spin.angle { return angle }
        if spin.offset == 0 { return nil }
        return automaticYaw(form, moving: moving, now: now) + spin.offset
    }

    static func indexAligned(_ from: VoiceForm, _ to: VoiceForm, _ n: Int, _ m: Int) -> Bool {
        guard n == m else { return false }
        func wave(_ form: VoiceForm) -> Bool { form == .calmWave || form == .wave }
        if wave(from), wave(to) { return true }
        return from == to
    }

    static func slots(_ from: [VDot], _ to: [VDot], aligned: Bool) -> [VSlot] {
        let n = from.count
        let m = to.count
        if n == 0 || m == 0 { return [] }
        if aligned && n == m {
            return (0..<n).map { VSlot(from: $0, to: $0, kind: .pair) }
        }
        var pairs: [(d: Double, i: Int, j: Int)] = []
        pairs.reserveCapacity(n * m)
        for i in 0..<n {
            for j in 0..<m {
                pairs.append((dist2(from[i], to[j]), i, j))
            }
        }
        pairs.sort { a, b in
            if a.d != b.d { return a.d < b.d }
            if a.i != b.i { return a.i < b.i }
            return a.j < b.j
        }
        var usedF = [Bool](repeating: false, count: n)
        var usedT = [Bool](repeating: false, count: m)
        var out: [VSlot] = []
        out.reserveCapacity(max(n, m))
        let limit = min(n, m)
        for pair in pairs {
            if usedF[pair.i] || usedT[pair.j] { continue }
            usedF[pair.i] = true
            usedT[pair.j] = true
            out.append(VSlot(from: pair.i, to: pair.j, kind: .pair))
            if out.count == limit { break }
        }
        if n > m {
            for i in 0..<n where !usedF[i] {
                var best = 0
                var bestD = Double.greatestFiniteMagnitude
                for j in 0..<m {
                    let d = dist2(from[i], to[j])
                    if d < bestD {
                        bestD = d
                        best = j
                    }
                }
                out.append(VSlot(from: i, to: best, kind: .fadeOut))
            }
        } else if (m > n) {
            for j in 0..<m where !usedT[j] {
                var best = 0
                var bestD = Double.greatestFiniteMagnitude
                for i in 0..<n {
                    let d = dist2(from[i], to[j])
                    if d < bestD {
                        bestD = d
                        best = i
                    }
                }
                out.append(VSlot(from: best, to: j, kind: .fadeIn))
            }
        }
        return out
    }

    /// One cloud. Extra dots fade only when the two formations have different counts.
    static func rearrange(_ plan: VoiceRearrange, ease: Double, now: TimeInterval, spin: VoiceSpin? = nil) -> VoicePaint {
        let e = min(1, max(0, ease))
        let fromCloud = plan.pinned.map { VoiceCloud(dots: $0, lines: [], sparks: []) }
            ?? cloud(plan.fromForm, moving: plan.fromMoving, now: now, spin: spin)
        let toCloud = cloud(plan.toForm, moving: plan.toMoving, now: now, spin: spin)
        var dots: [VDot] = []
        dots.reserveCapacity(plan.slots.count + fromCloud.sparks.count + toCloud.sparks.count)
        var fromAt: [Int: VDot] = [:]
        var toAt: [Int: VDot] = [:]
        fromAt.reserveCapacity(plan.slots.count)
        toAt.reserveCapacity(plan.slots.count)
        for slot in plan.slots {
            guard slot.from < fromCloud.dots.count, slot.to < toCloud.dots.count else { continue }
            let a = fromCloud.dots[slot.from]
            let b = toCloud.dots[slot.to]
            let dot = VDot(
                x: lerp(a.x, b.x, e),
                y: lerp(a.y, b.y, e),
                z: lerp(a.z, b.z, e),
                r: lerp(a.r, b.r, e),
                white: lerp(a.white, b.white, e),
                a: slotAlpha(slot.kind, a.a, b.a, e)
            )
            dots.append(dot)
            if slot.kind != .fadeIn { fromAt[slot.from] = dot }
            if slot.kind != .fadeOut { toAt[slot.to] = dot }
        }
        var lines: [(x1: Double, y1: Double, x2: Double, y2: Double, white: Double, a: Double, w: Double)] = []
        if plan.pinned == nil, plan.fromForm == .web {
            appendWeb(fromCloud, anchors: fromAt, weight: 1 - e, dots: &dots, lines: &lines)
        }
        if plan.toForm == .web {
            appendWeb(toCloud, anchors: toAt, weight: e, dots: &dots, lines: &lines)
        }
        return VoicePaint(dots: dots, lines: lines)
    }
}

private func slotAlpha(_ kind: VSlotKind, _ from: Double, _ to: Double, _ e: Double) -> Double {
    switch kind {
    case .pair: return lerp(from, to, e)
    case .fadeOut: return from * (1 - e)
    case .fadeIn: return to * e
    }
}

private func appendWeb(
    _ cloud: VoiceCloud,
    anchors: [Int: VDot],
    weight: Double,
    dots: inout [VDot],
    lines: inout [(x1: Double, y1: Double, x2: Double, y2: Double, white: Double, a: Double, w: Double)]
) {
    guard weight >= 0.004 else { return }
    for line in cloud.lines {
        guard let p = anchors[line.i], let q = anchors[line.j] else { continue }
        let a = line.a * weight
        if a < 0.02 { continue }
        lines.append((p.x, p.y, q.x, q.y, line.white, a, line.w))
    }
    for spark in cloud.sparks {
        guard let p = anchors[spark.i], let q = anchors[spark.j] else { continue }
        let a = spark.a * weight
        if a < 0.02 { continue }
        dots.append(VDot(
            x: lerp(p.x, q.x, spark.f),
            y: lerp(p.y, q.y, spark.f),
            z: lerp(p.z, q.z, spark.f),
            r: spark.r,
            white: spark.white,
            a: a
        ))
    }
}

private func lerp(_ a: Double, _ b: Double, _ f: Double) -> Double { a + (b - a) * f }

private func dist2(_ a: VDot, _ b: VDot) -> Double {
    let dx = a.x - b.x
    let dy = a.y - b.y
    let dz = a.z - b.z
    return dx * dx + dy * dy + dz * dz
}

private func hashD(_ a: Double, _ b: Double) -> Double {
    let h = sin(a * 12.9898 + b * 78.233) * 43758.5453
    return h - floor(h)
}

private func vnoise(_ x: Double, _ y: Double) -> Double {
    let xi = floor(x)
    let yi = floor(y)
    var fx = x - xi
    var fy = y - yi
    fx = fx * fx * (3 - 2 * fx)
    fy = fy * fy * (3 - 2 * fy)
    let a = hashD(xi, yi)
    let b = hashD(xi + 1, yi)
    let c = hashD(xi, yi + 1)
    let d = hashD(xi + 1, yi + 1)
    return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy
}

private func fibDir(_ i: Int, _ n: Int) -> (Double, Double, Double) {
    let golden = Double.pi * (3 - (5.0).squareRoot())
    let y = 1 - (2 * (Double(i) + 0.5)) / Double(n)
    let rad = (1 - y * y).squareRoot()
    let a = Double(i) * golden
    return (rad * cos(a), y, rad * sin(a))
}

private func frac(_ x: Double) -> Double { x - floor(x) }

private func radiusScale(_ size: Double) -> Double {
    pow(size / 300, 0.6)
}

private func rounded(_ x: Double) -> Int {
    Int(x.rounded(.toNearestOrAwayFromZero))
}

private struct Projector {
    let st, ct, sy, cyw, cx, cy, scale: Double

    init(yaw: Double, tilt: Double, cx: Double, cy: Double, scale: Double) {
        st = sin(tilt)
        ct = cos(tilt)
        sy = sin(yaw)
        cyw = cos(yaw)
        self.cx = cx
        self.cy = cy
        self.scale = scale
    }

    func callAsFunction(_ x: Double, _ y: Double, _ z: Double) -> (Double, Double, Double) {
        let x1 = x * cyw + z * sy
        let z1 = -x * sy + z * cyw
        let y1 = y * ct - z1 * st
        let z2 = y * st + z1 * ct
        return (cx + x1 * scale, cy - y1 * scale, z2)
    }
}

private func frameWave(_ size: Double, _ t: Double, amp: Double, spatial: Double, yaw: Double? = nil) -> VoiceCloud {
    let cx = size / 2
    let cy = size / 2
    let r = (size / 2) * 0.874
    let pt = Projector(yaw: yaw ?? t * VoiceOrb.waveYaw, tilt: 0.38, cx: cx, cy: cy, scale: 1)
    let rs = radiusScale(size)
    var dots: [VDot] = []
    let rings = 9
    let lonDensity = 23.0
    for ri in 0...rings {
        let lat = -Double.pi / 2 + (Double(ri) / Double(rings)) * Double.pi
        let cosLat = cos(lat)
        let sinLat = sin(lat)
        let w = 0.62 * sin(t * 2.1 - Double(ri) * 0.52 * spatial)
            + 0.38 * sin(t * 1.27 + Double(ri) * 0.83 * spatial)
        let rr = r * (0.88 + 0.105 * amp * w)
        let lonCount = max(1, rounded(abs(cosLat) * lonDensity))
        for lj in 0..<lonCount {
            let lon = (Double(lj) / Double(lonCount)) * 2 * Double.pi
            let (px, py, z) = pt(cosLat * cos(lon) * rr, sinLat * rr, cosLat * sin(lon) * rr)
            let depth = (z / r + 1) / 2
            let crest = max(0, w) * amp
            dots.append(VDot(
                x: px, y: py, z: z,
                r: (0.6 + 1.7 * depth) * (1 + 0.4 * crest) * rs,
                white: 0.66 - 0.56 * depth - 0.1 * crest,
                a: 1
            ))
        }
    }
    clampRadii(&dots, 0.3)
    return VoiceCloud(dots: dots, lines: [], sparks: [])
}

private struct Move {
    var axis: Int
    var lo, hi, ang: Double
}

private func solveCycle(_ time: Double, _ count: Int) -> (amount: [Double], active: Int) {
    let slotDur = 0.42
    let rest = 1.2
    let cyc = 2 * Double(count) * slotDur + rest
    let tc = time.truncatingRemainder(dividingBy: cyc)
    var amount = [Double](repeating: 0, count: count)
    var active = -1
    if tc < 2 * Double(count) * slotDur {
        let slot = Int(floor(tc / slotDur))
        let p = (tc - Double(slot) * slotDur) / slotDur
        let cl = min(1, p / 0.7)
        let ep = 1 - pow(1 - cl, 3)
        if slot < count {
            for i in 0..<slot { amount[i] = 1 }
            amount[slot] = ep
            active = slot
        } else {
            let u = 2 * count - 1 - slot
            if u >= 0 {
                for i in 0..<u { amount[i] = 1 }
                amount[u] = 1 - ep
                active = u
            }
        }
    }
    return (amount, active)
}

private func applyMoves(_ pt: (Double, Double, Double), _ moves: [Move], _ amount: [Double], _ active: Int) -> (Double, Double, Double, Bool) {
    var x = pt.0
    var y = pt.1
    var z = pt.2
    var inActive = false
    for i in 0..<moves.count {
        if amount[i] <= 0 { continue }
        let mv = moves[i]
        let coord = mv.axis == 0 ? x : (mv.axis == 1 ? y : z)
        if coord < mv.lo || coord >= mv.hi { continue }
        if i == active { inActive = true }
        let a = mv.ang * amount[i]
        let ca = cos(a)
        let sa = sin(a)
        if mv.axis == 0 {
            let y2 = y * ca - z * sa
            z = y * sa + z * ca
            y = y2
        } else if mv.axis == 1 {
            let x2 = x * ca + z * sa
            z = -x * sa + z * ca
            x = x2
        } else {
            let x2 = x * ca - y * sa
            y = x * sa + y * ca
            x = x2
        }
    }
    return (x, y, z, inActive)
}

private func makeMoves(_ count: Int) -> [Move] {
    var moves: [Move] = []
    moves.reserveCapacity(count)
    for i in 0..<count {
        let axis = min(2, Int(floor(hashD(Double(i), 2.3) * 3)))
        let lo = -1 + 0.5 * Double(min(3, Int(floor(hashD(Double(i), 5.9) * 4))))
        let dir: Double = hashD(Double(i), 7.7) < 0.5 ? 1 : -1
        moves.append(Move(axis: axis, lo: lo, hi: lo + 0.5, ang: dir * Double.pi / 2))
    }
    return moves
}

private func frameRubik(_ size: Double, _ t: Double, yaw: Double? = nil) -> VoiceCloud {
    let cx = size / 2
    let cy = size / 2
    let r = (size / 2) * 0.82
    let pt = Projector(yaw: yaw ?? t * VoiceOrb.rubikYaw, tilt: 0.35 + 0.1 * sin(t * 0.9), cx: cx, cy: cy, scale: r)
    let rs = radiusScale(size)
    let moveCount = 14
    let moves = makeMoves(moveCount)
    let sc = solveCycle(t, moveCount)
    let rBase = 0.6 * 1.05
    let rDepth = 1.7 * 1.05
    let rActive = 0.3 * 1.05
    var dots: [VDot] = []
    let latRings = 9
    let lonDensity = 24.0
    for li in 0...latRings {
        let lat = -Double.pi / 2 + (Double(li) / Double(latRings)) * Double.pi
        let cosLat = cos(lat)
        let sinLat = sin(lat)
        let lonCount = max(1, rounded(abs(cosLat) * lonDensity))
        for lj in 0..<lonCount {
            let lon = (Double(lj) / Double(lonCount)) * 2 * Double.pi
            let moved = applyMoves((cosLat * cos(lon), sinLat, cosLat * sin(lon)), moves, sc.amount, sc.active)
            let (px, py, zr) = pt(moved.0, moved.1, moved.2)
            let depth = (zr + 1) / 2
            dots.append(VDot(
                x: px, y: py, z: zr,
                r: (rBase + rDepth * depth + (moved.3 ? rActive : 0)) * rs,
                white: 0.62 - 0.54 * depth - (moved.3 ? 0.14 : 0),
                a: 1
            ))
        }
    }
    clampRadii(&dots, 0.3)
    return VoiceCloud(dots: dots, lines: [], sparks: [])
}

private func frameWeb(_ size: Double, _ t: Double, yaw: Double? = nil) -> VoiceCloud {
    let cx = size / 2
    let cy = size / 2
    let r = (size / 2) * 0.8
    let pt = Projector(yaw: yaw ?? t * VoiceOrb.webYaw, tilt: 0.32, cx: cx, cy: cy, scale: r)
    let rs = radiusScale(size)
    let nodeN = 41
    let thr = 0.72
    let nodeR = 1.4 * 0.95
    let nodeRDepth = 1.8 * 0.95
    var nodes: [(Double, Double, Double)] = []
    nodes.reserveCapacity(nodeN)
    for i in 0..<nodeN {
        let d = fibDir(i, nodeN)
        let x = d.0 + 0.3 * (vnoise(Double(i) * 0.31 + 9, t * 0.24) - 0.5) * 2
        let y = d.1 + 0.3 * (vnoise(Double(i) * 0.53 + 27, t * 0.21) - 0.5) * 2
        let z = d.2 + 0.3 * (vnoise(Double(i) * 0.77 + 55, t * 0.27) - 0.5) * 2
        let len = (x * x + y * y + z * z).squareRoot()
        nodes.append((x / len, y / len, z / len))
    }
    var lines: [VLine] = []
    for i in 0..<nodeN {
        for j in (i + 1)..<nodeN {
            let dx = nodes[i].0 - nodes[j].0
            let dy = nodes[i].1 - nodes[j].1
            let dz = nodes[i].2 - nodes[j].2
            let dist = (dx * dx + dy * dy + dz * dz).squareRoot()
            if dist >= thr { continue }
            let p1 = pt(nodes[i].0, nodes[i].1, nodes[i].2)
            let p2 = pt(nodes[j].0, nodes[j].1, nodes[j].2)
            let depth = ((p1.2 + p2.2) / 2 + 1) / 2
            let a = (1 - dist / thr) * (0.3 + 0.55 * depth)
            if a < 0.02 { continue }
            lines.append(VLine(i: i, j: j, white: 0.42, a: a, w: max(0.6, 0.8 * rs)))
        }
    }
    var dots: [VDot] = []
    for i in 0..<nodeN {
        let p = pt(nodes[i].0, nodes[i].1, nodes[i].2)
        let depth = (p.2 + 1) / 2
        let pulse = 1 + 0.25 * sin(t * 1.4 + Double(i) * 2.7)
        dots.append(VDot(
            x: p.0, y: p.1, z: p.2,
            r: (nodeR + nodeRDepth * depth) * pulse * rs,
            white: 0.55 - 0.45 * depth,
            a: 1
        ))
    }
    var sparks: [VSpark] = []
    let signals = 7
    for s in 0..<signals {
        let seg = floor(t * 0.55 + Double(s) * 7.31)
        let a = Int(floor(hashD(seg, Double(s) * 3.1 + 1.7) * Double(nodeN)))
        let b = Int(floor(hashD(seg, Double(s) * 5.7 + 4.2) * Double(nodeN)))
        if a == b { continue }
        let f = frac(t * 0.55 + Double(s) * 7.31)
        let x = lerp(nodes[a].0, nodes[b].0, f)
        let y = lerp(nodes[a].1, nodes[b].1, f)
        let z = lerp(nodes[a].2, nodes[b].2, f)
        let len = max(1e-6, (x * x + y * y + z * z).squareRoot())
        let p = pt(x / len, y / len, z / len)
        let depth = (p.2 + 1) / 2
        sparks.append(VSpark(
            i: a, j: b, f: f,
            r: max(0.3, (nodeR * 1.5 + nodeRDepth * depth) * rs),
            white: 0.05,
            a: 0.5 + 0.5 * depth
        ))
    }
    clampRadii(&dots, 0.3)
    return VoiceCloud(dots: dots, lines: lines, sparks: sparks)
}

private func frameBraid(_ size: Double, _ t: Double, yaw: Double? = nil) -> VoiceCloud {
    let cx = size / 2
    let cy = size / 2
    let r = (size / 2) * 0.76
    let pt = Projector(yaw: yaw ?? t * VoiceOrb.braidYaw, tilt: 0.3, cx: cx, cy: cy, scale: 1)
    let rs = radiusScale(size)
    var dots: [VDot] = []
    let ghostN = 75
    for i in 0..<ghostN {
        let d = fibDir(i, ghostN)
        let p = pt(d.0 * r, d.1 * r, d.2 * r)
        let depth = (p.2 / r + 1) / 2
        dots.append(VDot(x: p.0, y: p.1, z: p.2, r: 0.8 * rs, white: 0.78, a: 0.1 + 0.22 * depth))
    }
    let strandN = 26
    let turns = 3.0
    for s in 0..<3 {
        let phase = (Double(s) / 3) * 2 * Double.pi
        for i in 0..<strandN {
            let u = (frac(Double(i) / Double(strandN) + t * 0.045) * 2 - 1) * 0.96
            let surf = max(0, 1 - u * u).squareRoot()
            let endFade = min(1, (1 - abs(u)) / 0.1)
            let a = u * Double.pi * turns + phase
            let weave = 1 + 0.075 * sin(u * Double.pi * turns * 2 + phase * 2 + t * 0.8)
            let rr = surf * r * weave
            let p = pt(cos(a) * rr, u * r * weave, sin(a) * rr)
            let depth = (p.2 / r + 1) / 2
            dots.append(VDot(
                x: p.0, y: p.1, z: p.2,
                r: (1.2 + 1.8 * depth) * rs,
                white: 0.55 - 0.45 * depth,
                a: endFade * (0.45 + 0.55 * depth)
            ))
        }
    }
    clampRadii(&dots, 0.3)
    return VoiceCloud(dots: dots, lines: [], sparks: [])
}

private func clampRadii(_ dots: inout [VDot], _ rMin: Double) {
    for i in dots.indices {
        dots[i].r = max(rMin, dots[i].r)
    }
}
