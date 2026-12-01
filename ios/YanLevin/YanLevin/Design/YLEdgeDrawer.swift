import SwiftUI

/// Finger-follow edge drawer rules shared by the Chat history drawer
/// (leading edge) and the Write agent panel (trailing edge). Reveal runs
/// 0 (closed) to 1 (open); translations and velocities are in points, with
/// positive x pointing right as UIKit and SwiftUI report them.
enum YLEdgeDrawer {
    enum Edge {
        case leading, trailing

        /// +1 when a rightward drag opens the drawer.
        var openSign: CGFloat { self == .leading ? 1 : -1 }
    }

    static let startDistance: CGFloat = 8
    static let directionRatio: CGFloat = 1.15
    static let velocityCommit: CGFloat = 520
    static let rubberBand: CGFloat = 0.22
    static let response: Double = 0.42
    static let dampingFraction: Double = 0.86
    static let spring = Animation.spring(response: response, dampingFraction: dampingFraction)

    /// The drag is far enough and horizontal enough to take over.
    static func isHorizontalStart(dx: CGFloat, dy: CGFloat, minimum: CGFloat = startDistance) -> Bool {
        abs(dx) > minimum && abs(dx) > abs(dy) * directionRatio
    }

    static func opens(_ edge: Edge, dx: CGFloat) -> Bool {
        dx * edge.openSign > 0
    }

    /// Fires the swipe-back start haptic and arms the halfway gate at `origin`.
    static func began(origin: CGFloat, gate: YLHalfwayHapticGate) {
        gate.reset()
        YLHaptics.swipeBackBegan()
        gate.handle(clamp(origin))
    }

    /// Reveal under the finger, rubber-banded past either end. Also feeds the
    /// halfway gate.
    static func reveal(
        _ edge: Edge,
        origin: CGFloat,
        dx: CGFloat,
        width: CGFloat,
        gate: YLHalfwayHapticGate
    ) -> CGFloat {
        let value = band(origin + edge.openSign * dx / max(width, 1))
        gate.handle(clamp(value))
        return value
    }

    /// A fling past `velocityCommit` decides, unless the drawer is nearly at
    /// that end already; otherwise the halfway point does.
    static func settlesOpen(_ edge: Edge, reveal: CGFloat, velocity vx: CGFloat) -> Bool {
        let v = vx * edge.openSign
        if v >= velocityCommit && reveal > 0.08 { return true }
        if v <= -velocityCommit && reveal < 0.92 { return false }
        return reveal >= 0.5
    }

    /// Reveal per second for a finger moving `vx` points per second over a
    /// drawer that slides `travel` points between closed and open.
    static func revealVelocity(_ edge: Edge, vx: CGFloat, travel: CGFloat) -> CGFloat {
        vx * edge.openSign / max(travel, 1)
    }

    /// `initialVelocity` for `interpolatingSpring`, which counts in lengths of
    /// the remaining move per second. Clamped so a release a hair from the end
    /// does not turn into a huge overshoot.
    static func springVelocity(from: CGFloat, to: CGFloat, revealVelocity: CGFloat) -> Double {
        let distance = to - from
        guard abs(distance) > 0.001 else { return 0 }
        return Double(min(max(revealVelocity / distance, -maxSpringVelocity), maxSpringVelocity))
    }

    static let maxSpringVelocity: CGFloat = 30

    /// Chat's spring, started at the finger's speed so a flick carries on
    /// instead of restarting from rest. With no velocity it is `spring`.
    static func settleAnimation(from: CGFloat, to: CGFloat, revealVelocity: CGFloat) -> Animation {
        let v = springVelocity(from: from, to: to, revealVelocity: revealVelocity)
        guard abs(v) > 0.01 else { return spring }
        return .interpolatingSpring(Spring(response: response, dampingRatio: dampingFraction), initialVelocity: v)
    }

    static func band(_ raw: CGFloat) -> CGFloat {
        if raw >= 0, raw <= 1 { return raw }
        if raw > 1 { return 1 + (raw - 1) * rubberBand }
        return raw * rubberBand
    }

    static func clamp(_ reveal: CGFloat) -> CGFloat {
        min(max(reveal, 0), 1)
    }
}
