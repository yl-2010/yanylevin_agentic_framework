import SwiftUI

/// Right-side agent panel whose two left corners are concave and concentric
/// with the canvas panel's convex right corners.
///
/// The frame carries `radius` points of flare room on its left, so the panel
/// body starts at `rect.minX + radius` and the canvas's right edge sits at
/// `rect.minX + radius - gap`. Pair it with a canvas drawn as
/// `RoundedRectangle(cornerRadius: radius, style: .circular)`; a continuous
/// corner would not match the circular concave arc at the seam.
/// Needs `rect.width >= 2 * radius + gap`.
struct WriteAgentPanelShape: Shape {
    /// Display corner radius; also the canvas panel's corner radius.
    var radius: CGFloat
    /// Space between the canvas panel's right edge and this panel's body.
    var gap: CGFloat = 6

    var animatableData: AnimatablePair<CGFloat, CGFloat> {
        get { AnimatablePair(radius, gap) }
        set {
            radius = newValue.first
            gap = newValue.second
        }
    }

    func path(in rect: CGRect) -> Path {
        let R = radius
        let r = R + gap
        let canvasRight = rect.minX + R - gap
        let bodyLeft = canvasRight + gap
        let cx = canvasRight - R
        let dx = (r * r - R * R).squareRoot()
        let top = rect.minY, bottom = rect.maxY, right = rect.maxX
        // Angle where the offset circle meets the top and bottom edges.
        let edgeAngle = Angle(radians: atan2(R, dx))

        var p = Path()
        p.move(to: CGPoint(x: cx + dx, y: top))
        p.addLine(to: CGPoint(x: right - R, y: top))
        p.addArc(tangent1End: CGPoint(x: right, y: top),
                 tangent2End: CGPoint(x: right, y: top + R), radius: R)
        p.addLine(to: CGPoint(x: right, y: bottom - R))
        p.addArc(tangent1End: CGPoint(x: right, y: bottom),
                 tangent2End: CGPoint(x: right - R, y: bottom), radius: R)
        p.addLine(to: CGPoint(x: cx + dx, y: bottom))
        // SwiftUI angles grow clockwise on screen (y down), and `clockwise: true`
        // draws counterclockwise on screen: larger angle to smaller, short way.
        p.addArc(center: CGPoint(x: cx, y: bottom - R), radius: r,
                 startAngle: edgeAngle, endAngle: .zero, clockwise: true)
        p.addLine(to: CGPoint(x: bodyLeft, y: top + R))
        p.addArc(center: CGPoint(x: cx, y: top + R), radius: r,
                 startAngle: .zero, endAngle: -edgeAngle, clockwise: true)
        p.closeSubpath()
        return p
    }
}

#if DEBUG
private struct WriteAgentPanelShapePreview: View {
    var gap: CGFloat
    private let R: CGFloat = 30

    var body: some View {
        HStack(spacing: gap - R) {
            RoundedRectangle(cornerRadius: R, style: .circular)
                .fill(Color.white)
            WriteAgentPanelShape(radius: R, gap: gap)
                .fill(Color.orange.opacity(0.85))
                .frame(width: 260 + R)
        }
        .frame(width: 700, height: 420)
        .background(Color.teal.opacity(0.4))
    }
}

#Preview("Panel shape, gap 0") { WriteAgentPanelShapePreview(gap: 0) }
#Preview("Panel shape, gap 6") { WriteAgentPanelShapePreview(gap: 6) }
#endif
