import SwiftUI
import ThinkingOrbsKit
#if os(watchOS)
import WatchKit
#endif

/// The five faces the phone and the Watch walk, in tap order.
/// Idle is a slow gray wave. Moving wave into moving rubik still crossfades.
/// Every other change sends the same dots into the next formation.
enum VoiceOrbPhase: Equatable, CaseIterable {
    case connecting
    case idle
    case listening
    case working
    case speaking

    var title: String {
        switch self {
        case .connecting: return "Connecting"
        case .idle: return "Idle"
        case .listening: return "Listening"
        case .working: return "Working"
        case .speaking: return "Speaking"
        }
    }

    /// `calm` is idle: the listening grid, run very slowly, with a smaller ripple, in gray.
    var drawing: (state: OrbState, companion: OrbState?, tinted: Bool, moving: Bool, calm: Bool) {
        switch self {
        case .connecting:
            return (.connecting, nil, true, true, false)
        case .listening:
            return (.listening, nil, true, true, false)
        case .working:
            return (.solving, nil, true, true, false)
        case .speaking:
            return (.weaving, nil, true, true, false)
        case .idle:
            return (.listening, nil, false, true, true)
        }
    }
}

/// Watch crown, read each frame. The phone never makes one.
/// `driving` is true from the first crown event until the crown settles.
/// The rate is radians per second. A stale rate holds, then drops, so a missed idle
/// callback still hands the yaw back to the form.
final class OrbCrownSpin {
    var radiansPerSecond: Double = 0
    var updatedAt: TimeInterval = 0
    var driving = false

    func rate(at wall: TimeInterval) -> Double? {
        guard driving else { return nil }
        let age = wall - updatedAt
        if age > 0.35 { return nil }
        if age > 0.12 { return 0 }
        return radiansPerSecond
    }
}

/// Yaw while the crown is driving, then the offset that keeps that angle
/// when the form's own spin takes over again.
private final class YawDrive {
    var engaged = false
    var yaw = 0.0
    var time = 0.0
    var rate = 0.0
    var offset = 0.0
}

/// ThinkingOrbs dots, shared by chat, Voice, and the Watch.
/// Chat leaves the defaults, so that bubble stays the tinted moving working cloud.
/// `calm` is idle. `tinted` false is flat gray. `moving` false holds one frame.
/// Moving wave into moving rubik, and the reverse, still crossfades. That is the blend to keep.
/// Every other change sends the same dots into the next formation. One frame does not start that.
struct VoiceOrbDrawing: View {
    var state: OrbState = .working
    /// Second drawing, same weight as `state`. Nil keeps a single cloud.
    var companion: OrbState? = nil
    let size: CGFloat
    var tinted: Bool = true
    var moving: Bool = true
    /// Idle only. Same dots as listening, a slower clock, and a gentler ripple.
    var calm: Bool = false
    var tint: Color
    /// Watch crown. Nil on the phone. The drawing reads the rate each frame.
    var crown: OrbCrownSpin? = nil
    /// Turns the clock on while the crown is driving a held frame.
    var crownActive: Bool = false
    /// The kit's drawing for tiny orbs: a few large dots, at half the frame rate.
    var compact: Bool = false

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    #if os(watchOS)
    @Environment(\.isLuminanceReduced) private var wristDown
    #endif
    @State private var mix: OrbMix
    @State private var yawDrive = YawDrive()
    /// Keeps the clock up while a fade lands on a still drawing.
    @State private var fadeClock = false

    private var tuned: OrbSize { compact ? .px20 : .px64 }
    /// ThinkingOrbsKit's reduced-motion instant (`OrbSpec.reducedMotionT`, internal).
    private static let reducedMotionT: Double = 0.6

    init(
        state: OrbState = .working,
        companion: OrbState? = nil,
        size: CGFloat,
        tinted: Bool = true,
        moving: Bool = true,
        calm: Bool = false,
        tint: Color,
        crown: OrbCrownSpin? = nil,
        crownActive: Bool = false,
        compact: Bool = false
    ) {
        self.state = state
        self.companion = companion
        self.size = size
        self.tinted = tinted
        self.moving = moving
        self.calm = calm
        self.tint = tint
        self.crown = crown
        self.crownActive = crownActive
        self.compact = compact
        _mix = State(initialValue: OrbMix(look: Self.look(
            state: state,
            companion: companion,
            tinted: tinted,
            moving: moving,
            calm: calm
        )))
    }

    private var look: OrbLook {
        Self.look(state: state, companion: companion, tinted: tinted, moving: moving, calm: calm)
    }

    private static func look(
        state: OrbState,
        companion: OrbState?,
        tinted: Bool,
        moving: Bool,
        calm: Bool
    ) -> OrbLook {
        if let companion {
            return OrbLook(parts: [
                OrbPart(state: state, weight: 0.5, tinted: tinted, moving: moving, calm: calm),
                OrbPart(state: companion, weight: 0.5, tinted: tinted, moving: moving, calm: false),
            ])
        }
        return OrbLook(parts: [
            OrbPart(state: state, weight: 1, tinted: tinted, moving: moving, calm: calm),
        ])
    }

    /// An animation timeline keeps updating after the scene leaves the foreground.
    /// On watchOS that includes Always On and the app sitting behind the watch face.
    /// The clock runs only while the scene is active and, on the watch, lit.
    private var clockLive: Bool {
        guard scenePhase == .active else { return false }
        #if os(watchOS)
        if wristDown { return false }
        if WKApplication.shared().applicationState != .active { return false }
        #endif
        return true
    }

    private var showsTimeline: Bool {
        guard clockLive else { return false }
        if crownActive { return true }
        if reduceMotion { return false }
        if look.anyMoving || fadeClock { return true }
        return !mix.fadeDone || mix.rendered != look
    }

    var body: some View {
        let dark = colorScheme == .dark
        let tint = Self.rgb(self.tint)
        let current = look
        Group {
            if showsTimeline {
                TimelineView(.animation(minimumInterval: compact ? 1.0 / 30 : nil)) { timeline in
                    let now = timeline.date.timeIntervalSinceReferenceDate
                    let spin = yawNow(wall: now, paintedNow: now)
                    let parts = mix.parts(toward: current, at: now, spin: spin)
                    drawing(parts, rearrange: mix.rearrangeFrame, now: now, tint: tint, dark: dark, spin: spin)
                        .background {
                            FadeClockStop(stop: fadeClock && !current.anyMoving && mix.fadeDone && !crownActive) {
                                fadeClock = false
                            }
                        }
                }
            } else {
                let wall = Date().timeIntervalSinceReferenceDate
                let spin = yawNow(wall: wall, paintedNow: Self.reducedMotionT)
                drawing(
                    mix.settledParts(toward: current),
                    rearrange: nil,
                    now: Self.reducedMotionT,
                    tint: tint,
                    dark: dark,
                    spin: spin
                )
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
        .onChange(of: current) { _, next in
            guard !reduceMotion, !next.anyMoving else { return }
            fadeClock = true
        }
        .onChange(of: reduceMotion) { _, reduce in
            if reduce { fadeClock = false }
        }
    }

    /// Crown rate for this frame. Nil is the form's own yaw.
    /// `paintedNow` is the clock the dots will actually sample, so letting go does not jump.
    private func yawNow(wall: TimeInterval, paintedNow: TimeInterval) -> VoiceSpin? {
        let rate = crown?.rate(at: wall)
        if rate == nil, !yawDrive.engaged, yawDrive.offset == 0 { return nil }
        let lead = Self.lead(look)
        func auto() -> Double {
            guard let lead else { return 0 }
            return VoiceOrb.automaticYaw(lead.form, moving: lead.moving, now: paintedNow)
        }
        if let rate {
            if !yawDrive.engaged || yawDrive.rate != rate {
                let current = yawDrive.engaged
                    ? yawDrive.yaw + yawDrive.rate * (wall - yawDrive.time)
                    : auto() + yawDrive.offset
                yawDrive.engaged = true
                yawDrive.yaw = current
                yawDrive.time = wall
                yawDrive.rate = rate
            }
            return VoiceSpin(angle: yawDrive.yaw + yawDrive.rate * (wall - yawDrive.time), offset: 0)
        }
        if yawDrive.engaged {
            let current = yawDrive.yaw + yawDrive.rate * (wall - yawDrive.time)
            yawDrive.offset = current - auto()
            yawDrive.engaged = false
            yawDrive.rate = 0
        }
        if yawDrive.offset == 0 { return nil }
        return VoiceSpin(angle: nil, offset: yawDrive.offset)
    }

    private static func lead(_ look: OrbLook) -> (form: VoiceForm, moving: Bool)? {
        guard let part = look.parts.max(by: { $0.weight < $1.weight }),
              let form = VoiceForm.from(state: part.state, calm: part.calm) else { return nil }
        return (form, part.moving)
    }

    private func drawing(
        _ parts: [PaintPart],
        rearrange: (paint: VoicePaint, color: Double)?,
        now: TimeInterval,
        tint: (r: Double, g: Double, b: Double),
        dark: Bool,
        spin: VoiceSpin?
    ) -> some View {
        Canvas(rendersAsynchronously: false) { context, _ in
            var context = context
            let base = Double(tuned.rawValue)
            let zoom = Double(size) / base
            if zoom != 1 { context.scaleBy(x: zoom, y: zoom) }
            if let rearrange {
                paint(rearrange.paint, into: &context, tint: tint, dark: dark, gain: 1, color: rearrange.color)
                return
            }
            for part in parts {
                guard part.gain > 0.004 else { continue }
                if let form = VoiceForm.from(state: part.state, calm: part.calm) {
                    let cloud = VoiceOrb.cloud(form, moving: part.moving, now: now, spin: spin)
                    paint(cloud, into: &context, tint: tint, dark: dark, gain: part.gain, color: part.color)
                    continue
                }
                let preset = resolvePreset(part.state, tuned)
                let sample = part.moving ? now : Self.reducedMotionT
                let frame = orbFrame(preset, size: base, t: sample * preset.speed)
                paint(frame, into: &context, tint: tint, dark: dark, gain: part.gain, color: part.color)
            }
        }
    }

    private func paint(
        _ frame: OrbFrame,
        into context: inout GraphicsContext,
        tint: (r: Double, g: Double, b: Double),
        dark: Bool,
        gain: Double,
        color: Double
    ) {
        for l in frame.lines {
            var path = Path()
            path.move(to: CGPoint(x: l.x1, y: l.y1))
            path.addLine(to: CGPoint(x: l.x2, y: l.y2))
            let ink = Self.mixed(l.white, l.a * gain, tint: tint, dark: dark, color: color)
            context.stroke(path, with: .color(ink), lineWidth: l.w)
        }
        for d in frame.dots {
            let rect = CGRect(x: d.x - d.r, y: d.y - d.r, width: d.r * 2, height: d.r * 2)
            let ink = Self.mixed(d.white, d.a * gain, tint: tint, dark: dark, color: color)
            context.fill(Path(ellipseIn: rect), with: .color(ink))
        }
    }

    private func paint(
        _ cloud: VoiceCloud,
        into context: inout GraphicsContext,
        tint: (r: Double, g: Double, b: Double),
        dark: Bool,
        gain: Double,
        color: Double
    ) {
        var lines: [(x1: Double, y1: Double, x2: Double, y2: Double, white: Double, a: Double, w: Double)] = []
        lines.reserveCapacity(cloud.lines.count)
        for line in cloud.lines {
            guard let p = Self.dot(cloud.dots, line.i), let q = Self.dot(cloud.dots, line.j) else { continue }
            lines.append((p.x, p.y, q.x, q.y, line.white, line.a, line.w))
        }
        var dots = cloud.dots
        for spark in cloud.sparks {
            guard let p = Self.dot(cloud.dots, spark.i), let q = Self.dot(cloud.dots, spark.j) else { continue }
            dots.append(VDot(
                x: p.x + (q.x - p.x) * spark.f,
                y: p.y + (q.y - p.y) * spark.f,
                z: p.z + (q.z - p.z) * spark.f,
                r: spark.r,
                white: spark.white,
                a: spark.a
            ))
        }
        paint(VoicePaint(dots: dots, lines: lines), into: &context, tint: tint, dark: dark, gain: gain, color: color)
    }

    private static func dot(_ dots: [VDot], _ index: Int) -> VDot? {
        guard dots.indices.contains(index) else { return nil }
        return dots[index]
    }

    private func paint(
        _ paint: VoicePaint,
        into context: inout GraphicsContext,
        tint: (r: Double, g: Double, b: Double),
        dark: Bool,
        gain: Double,
        color: Double
    ) {
        for l in paint.lines {
            let alpha = l.a * gain
            guard alpha >= 0.02 else { continue }
            var path = Path()
            path.move(to: CGPoint(x: l.x1, y: l.y1))
            path.addLine(to: CGPoint(x: l.x2, y: l.y2))
            let ink = Self.mixed(l.white, alpha, tint: tint, dark: dark, color: color)
            context.stroke(path, with: .color(ink), lineWidth: l.w)
        }
        let ordered = paint.dots.enumerated().sorted { a, b in
            if a.element.z != b.element.z { return a.element.z < b.element.z }
            return a.offset < b.offset
        }
        for item in ordered {
            let d = item.element
            let alpha = d.a * gain
            guard alpha >= 0.02 else { continue }
            let rect = CGRect(x: d.x - d.r, y: d.y - d.r, width: d.r * 2, height: d.r * 2)
            let ink = Self.mixed(d.white, alpha, tint: tint, dark: dark, color: color)
            context.fill(Path(ellipseIn: rect), with: .color(ink))
        }
    }

    /// Flat gray, so rest does not look like the orange chat tint turned down.
    private static func grayLevel(dark: Bool) -> Double {
        dark ? 0.72 : 0.38
    }

    private static func coloredRGB(
        _ white: Double,
        tint: (r: Double, g: Double, b: Double),
        dark: Bool
    ) -> (r: Double, g: Double, b: Double) {
        let w = min(1, max(0, white))
        func ramp(_ c: Double) -> Double {
            let v = dark ? c * (1 - w) : c + (1 - c) * w
            return (v * 255).rounded(.toNearestOrAwayFromZero) / 255
        }
        return (ramp(tint.r), ramp(tint.g), ramp(tint.b))
    }

    /// `color` 1 is the chat tint. 0 is flat gray. Values between are the fade.
    private static func mixed(
        _ white: Double,
        _ alpha: Double,
        tint: (r: Double, g: Double, b: Double),
        dark: Bool,
        color: Double
    ) -> Color {
        let amount = min(1, max(0, color))
        let rgb = coloredRGB(white, tint: tint, dark: dark)
        if amount >= 0.999 {
            return Color(.sRGB, red: rgb.r, green: rgb.g, blue: rgb.b, opacity: alpha)
        }
        let gray = grayLevel(dark: dark)
        if amount <= 0.001 {
            return Color(.sRGB, red: gray, green: gray, blue: gray, opacity: alpha)
        }
        let r = gray + (rgb.r - gray) * amount
        let g = gray + (rgb.g - gray) * amount
        let b = gray + (rgb.b - gray) * amount
        return Color(.sRGB, red: r, green: g, blue: b, opacity: alpha)
    }

    private static func rgb(_ color: Color) -> (r: Double, g: Double, b: Double) {
        var env = EnvironmentValues()
        let resolved = color.resolve(in: env)
        return (Double(resolved.red), Double(resolved.green), Double(resolved.blue))
    }
}

/// One drawing inside a fade. `color` is 0 gray through 1 tinted.
private struct PaintPart {
    var state: OrbState
    var gain: Double
    var color: Double
    var moving: Bool
    var calm: Bool
}

private struct OrbPart: Equatable {
    var state: OrbState
    var weight: Double
    var tinted: Bool
    var moving: Bool
    var calm: Bool
}

private struct OrbLook: Equatable {
    var parts: [OrbPart]

    var anyMoving: Bool {
        parts.contains { $0.moving && $0.weight > 0.004 }
    }

    /// Gray face-on ring. Leaving it replaces the drawing outright.
    var isBreathingRest: Bool {
        guard parts.count == 1, let only = parts.first else { return false }
        return only.state == .breathing && !only.tinted && !only.moving
    }
}

/// Two looks, faded by a clock the timeline already owns.
/// The next look has to sit still for a moment before it becomes the one on screen,
/// so a single published frame cannot pop a different animation.
private final class OrbMix {
    fileprivate private(set) var rendered: OrbLook
    fileprivate private(set) var fadeDone = true
    /// Set for the frame being drawn. Nil means paint `parts` as layers.
    fileprivate var rearrangeFrame: (paint: VoicePaint, color: Double)?

    private var previous: OrbLook
    private var fadeStart: TimeInterval?
    private var candidate: OrbLook
    private var candidateSince: TimeInterval?
    /// Nil keeps the opacity blend. The moving wave and moving rubik pair uses that.
    private var plan: VoiceRearrange?

    /// Long enough that one frame is ignored, short enough that a real change still starts.
    private static let settle: TimeInterval = 0.09
    private static let blendDuration: TimeInterval = 0.45

    init(look: OrbLook) {
        previous = look
        rendered = look
        candidate = look
    }

    func parts(toward target: OrbLook, at now: TimeInterval, spin: VoiceSpin? = nil) -> [PaintPart] {
        if rendered.isBreathingRest, previous.isBreathingRest, fadeStart == nil, !target.isBreathingRest {
            snap(to: target)
        }
        advance(toward: target, now: now, spin: spin)
        if let plan {
            let ease = progress(at: now)
            if ease >= 0.999 {
                self.plan = nil
                previous = rendered
                fadeStart = nil
                rearrangeFrame = nil
            } else {
                let color = plan.fromColor + (plan.toColor - plan.fromColor) * ease
                rearrangeFrame = (VoiceOrb.rearrange(plan, ease: ease, now: now, spin: spin), color)
            }
        } else {
            rearrangeFrame = nil
        }
        fadeDone = self.plan == nil && rendered == target && progress(at: now) >= 0.999
        return painted(at: now)
    }

    /// End state for the frozen canvas, after the fade clock stops.
    func settledParts(toward target: OrbLook) -> [PaintPart] {
        snap(to: target)
        return painted(at: 0)
    }

    func snap(to look: OrbLook) {
        previous = look
        rendered = look
        candidate = look
        candidateSince = nil
        fadeStart = nil
        plan = nil
        rearrangeFrame = nil
        fadeDone = true
    }

    func advance(toward target: OrbLook, now: TimeInterval, spin: VoiceSpin?) {
        if target != candidate {
            candidate = target
            candidateSince = now
        }
        guard target != rendered else { return }
        guard let since = candidateSince, now - since >= Self.settle else { return }
        let shown = dominant(at: now)
        if shown == target {
            previous = target
            rendered = target
            fadeStart = nil
            plan = nil
            return
        }
        let leaving = plan
        let easeNow = progress(at: now)
        previous = shown
        rendered = target
        fadeStart = now
        if let leaving, easeNow < 0.999 {
            plan = pin(leaving, ease: easeNow, now: now, toward: target, spin: spin)
        } else {
            plan = makePlan(from: shown, to: target, now: now, spin: spin)
        }
    }

    /// Moving colored wave and moving colored rubik. Opacity blend, both directions.
    private static func likedBlend(_ a: OrbPart, _ b: OrbPart) -> Bool {
        guard a.moving, b.moving, a.tinted, b.tinted, !a.calm, !b.calm, a.weight > 0.9, b.weight > 0.9 else {
            return false
        }
        return Set([a.state, b.state]) == [.listening, .solving]
    }

    private func makePlan(from: OrbLook, to: OrbLook, now: TimeInterval, spin: VoiceSpin?) -> VoiceRearrange? {
        guard from.parts.count == 1, to.parts.count == 1,
              let a = from.parts.first, let b = to.parts.first,
              let fromForm = VoiceForm.from(state: a.state, calm: a.calm),
              let toForm = VoiceForm.from(state: b.state, calm: b.calm) else { return nil }
        if Self.likedBlend(a, b) { return nil }
        let fromCloud = VoiceOrb.cloud(fromForm, moving: a.moving, now: now, spin: spin)
        let toCloud = VoiceOrb.cloud(toForm, moving: b.moving, now: now, spin: spin)
        let aligned = VoiceOrb.indexAligned(fromForm, toForm, fromCloud.dots.count, toCloud.dots.count)
        return VoiceRearrange(
            fromForm: fromForm,
            toForm: toForm,
            fromMoving: a.moving,
            toMoving: b.moving,
            fromColor: a.tinted ? 1 : 0,
            toColor: b.tinted ? 1 : 0,
            pinned: nil,
            slots: VoiceOrb.slots(fromCloud.dots, toCloud.dots, aligned: aligned)
        )
    }

    /// A second change lands while dots are still traveling. Keep the dots on screen as the start.
    private func pin(_ old: VoiceRearrange, ease: Double, now: TimeInterval, toward target: OrbLook, spin: VoiceSpin?) -> VoiceRearrange? {
        guard target.parts.count == 1, let part = target.parts.first,
              let toForm = VoiceForm.from(state: part.state, calm: part.calm) else { return nil }
        let visual = VoiceOrb.rearrange(old, ease: ease, now: now, spin: spin)
        let toCloud = VoiceOrb.cloud(toForm, moving: part.moving, now: now, spin: spin)
        return VoiceRearrange(
            fromForm: old.toForm,
            toForm: toForm,
            fromMoving: false,
            toMoving: part.moving,
            fromColor: old.fromColor + (old.toColor - old.fromColor) * ease,
            toColor: part.tinted ? 1 : 0,
            pinned: visual.dots,
            slots: VoiceOrb.slots(visual.dots, toCloud.dots, aligned: false)
        )
    }

    private func painted(at now: TimeInterval) -> [PaintPart] {
        let fade = progress(at: now)
        if fade >= 0.999 || previous == rendered {
            return rendered.parts.map(Self.paint)
        }
        if fade <= 0.001 {
            return previous.parts.map(Self.paint)
        }
        var out: [PaintPart] = []
        out.reserveCapacity(previous.parts.count + rendered.parts.count)
        for part in previous.parts {
            var paint = Self.paint(part)
            paint.gain *= 1 - fade
            out.append(paint)
        }
        for part in rendered.parts {
            var paint = Self.paint(part)
            paint.gain *= fade
            out.append(paint)
        }
        return out
    }

    private static func paint(_ part: OrbPart) -> PaintPart {
        PaintPart(
            state: part.state,
            gain: part.weight,
            color: part.tinted ? 1 : 0,
            moving: part.moving,
            calm: part.calm
        )
    }

    private func dominant(at now: TimeInterval) -> OrbLook {
        progress(at: now) >= 0.5 ? rendered : previous
    }

    private func progress(at now: TimeInterval) -> Double {
        guard previous != rendered, let fadeStart else { return 1 }
        let span = plan == nil ? Self.blendDuration : VoiceOrb.rearrangeDuration
        let raw = min(1, max(0, (now - fadeStart) / span))
        return raw * raw * (3 - 2 * raw)
    }
}

/// Fires once when a fade into a still drawing has finished, so the timeline can stop.
private struct FadeClockStop: View {
    var stop: Bool
    var done: () -> Void

    var body: some View {
        Color.clear
            .frame(width: 0, height: 0)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
            .task(id: stop) {
                guard stop else { return }
                done()
            }
    }
}
