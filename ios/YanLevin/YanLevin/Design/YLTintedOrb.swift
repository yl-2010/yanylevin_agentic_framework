import SwiftUI
import ThinkingOrbsKit
import UIKit

/// ThinkingOrbs dots. Chat leaves the defaults, so that bubble stays the tinted moving working cloud.
/// Voice picks a drawing. `companion` is a second drawing at half weight, so idle can hold rubik and wave together.
/// `tinted` false is flat gray. `moving` false holds one frame.
/// A real change fades. One frame does not start that fade.
/// The gray breathing ring still snaps away. Voice does not use that ring.
struct YLTintedOrb: View {
    var state: OrbState = .working
    /// Second drawing, same weight as `state`. Nil keeps a single cloud.
    var companion: OrbState? = nil
    let size: CGFloat
    var tinted: Bool = true
    var moving: Bool = true

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.ylPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ObservedObject private var capture: VoiceCapture
    @State private var mix: OrbMix
    /// Keeps the clock up while a fade lands on a still drawing.
    @State private var fadeClock = false

    private static let tuned: OrbSize = .px64
    /// ThinkingOrbsKit's reduced-motion instant (`OrbSpec.reducedMotionT`, internal).
    private static let reducedMotionT: Double = 0.6

    init(
        state: OrbState = .working,
        companion: OrbState? = nil,
        size: CGFloat,
        tinted: Bool = true,
        moving: Bool = true
    ) {
        self.state = state
        self.companion = companion
        self.size = size
        self.tinted = tinted
        self.moving = moving
        let capture = VoiceCapture.shared
        _capture = ObservedObject(wrappedValue: capture)
        let atRest = state == .breathing && companion == nil && !capture.wantsMic && !capture.isListening
        _mix = State(initialValue: OrbMix(look: Self.look(
            state: atRest ? .breathing : state,
            companion: atRest ? nil : companion,
            tinted: atRest ? false : tinted,
            moving: atRest ? false : moving
        )))
    }

    /// The face-on ring. Voice does not ask for this. A leftover rest state stays frozen.
    private var resting: Bool {
        state == .breathing && companion == nil && !capture.wantsMic && !capture.isListening
    }

    private var look: OrbLook {
        if resting {
            return Self.look(state: .breathing, companion: nil, tinted: false, moving: false)
        }
        return Self.look(state: state, companion: companion, tinted: tinted, moving: moving)
    }

    private static func look(
        state: OrbState,
        companion: OrbState?,
        tinted: Bool,
        moving: Bool
    ) -> OrbLook {
        if let companion {
            return OrbLook(parts: [
                OrbPart(state: state, weight: 0.5, tinted: tinted, moving: moving),
                OrbPart(state: companion, weight: 0.5, tinted: tinted, moving: moving),
            ])
        }
        return OrbLook(parts: [
            OrbPart(state: state, weight: 1, tinted: tinted, moving: moving),
        ])
    }

    private var showsTimeline: Bool {
        if reduceMotion { return false }
        if look.anyMoving || fadeClock { return true }
        return !mix.fadeDone || mix.rendered != look
    }

    var body: some View {
        let dark = colorScheme == .dark
        let tint = Self.rgb(YLTheme.chatSend(colorScheme, palette: palette))
        let current = look
        Group {
            if showsTimeline {
                TimelineView(.animation) { timeline in
                    let now = timeline.date.timeIntervalSinceReferenceDate
                    let parts = mix.parts(toward: current, at: now)
                    drawing(parts, now: now, tint: tint, dark: dark)
                        .background {
                            FadeClockStop(stop: fadeClock && !current.anyMoving && mix.fadeDone) {
                                fadeClock = false
                            }
                        }
                }
            } else {
                drawing(
                    mix.settledParts(toward: current),
                    now: Self.reducedMotionT,
                    tint: tint,
                    dark: dark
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

    private func drawing(
        _ parts: [PaintPart],
        now: TimeInterval,
        tint: (r: Double, g: Double, b: Double),
        dark: Bool
    ) -> some View {
        Canvas(rendersAsynchronously: false) { context, _ in
            var context = context
            let base = Double(Self.tuned.rawValue)
            let zoom = Double(size) / base
            if zoom != 1 { context.scaleBy(x: zoom, y: zoom) }
            for part in parts {
                guard part.gain > 0.004 else { continue }
                let preset = resolvePreset(part.state, Self.tuned)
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
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        UIColor(color).getRed(&r, green: &g, blue: &b, alpha: &a)
        return (Double(r), Double(g), Double(b))
    }
}

/// One drawing inside a fade. `color` is 0 gray through 1 tinted.
private struct PaintPart {
    var state: OrbState
    var gain: Double
    var color: Double
    var moving: Bool
}

private struct OrbPart: Equatable {
    var state: OrbState
    var weight: Double
    var tinted: Bool
    var moving: Bool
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

    private var previous: OrbLook
    private var fadeStart: TimeInterval?
    private var candidate: OrbLook
    private var candidateSince: TimeInterval?

    /// Long enough that one frame is ignored, short enough that a real change still starts.
    private static let settle: TimeInterval = 0.09
    private static let duration: TimeInterval = 0.45

    init(look: OrbLook) {
        previous = look
        rendered = look
        candidate = look
    }

    func parts(toward target: OrbLook, at now: TimeInterval) -> [PaintPart] {
        if rendered.isBreathingRest, previous.isBreathingRest, fadeStart == nil, !target.isBreathingRest {
            snap(to: target)
        }
        advance(toward: target, now: now)
        fadeDone = rendered == target && progress(at: now) >= 0.999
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
        fadeDone = true
    }

    func advance(toward target: OrbLook, now: TimeInterval) {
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
            return
        }
        previous = shown
        rendered = target
        fadeStart = now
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
            moving: part.moving
        )
    }

    private func dominant(at now: TimeInterval) -> OrbLook {
        progress(at: now) >= 0.5 ? rendered : previous
    }

    private func progress(at now: TimeInterval) -> Double {
        guard previous != rendered, let fadeStart else { return 1 }
        let raw = min(1, max(0, (now - fadeStart) / Self.duration))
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
