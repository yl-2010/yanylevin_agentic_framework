import SwiftUI

/// Right-side agent panel. The two join corners (top and bottom, beside the
/// canvas) are each one continuous squircle. The frame carries `radius`
/// points of flare on its left, so the panel body starts at `rect.minX + radius`.
/// The gap between canvas and panel is layout, not part of this curve.
struct WriteAgentPanelShape: Shape {
    /// Display corner radius. Also the width of the flare on the left.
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
        let flare = min(max(radius, 0), min(rect.width, rect.height) / 2)
        let body = CGRect(
            x: rect.minX + flare,
            y: rect.minY,
            width: max(rect.width - flare, 0),
            height: rect.height
        )
        guard flare > 0.5, body.width > flare else {
            return RoundedRectangle(cornerRadius: flare, style: .continuous).path(in: body)
        }
        // A continuous corner runs about 1.53× its radius along the straight
        // edge before the tangent is flat. The flare is only `radius` wide, so
        // a corner of that radius cannot finish inside the frame. Subtracting
        // it from the outer squircle cuts the bend and leaves a 121° kink.
        // This corner uses the radius whose run equals the flare, so one
        // squircle meets the top or bottom edge flat and the body edge flat.
        let concave = flare / Self.continuousRunPerRadius
        guard let joined = Self.joinPath(rect: rect, flare: flare, concave: concave) else {
            return RoundedRectangle(cornerRadius: min(flare, body.width / 2), style: .continuous).path(in: body)
        }
        return joined
    }

    /// How far a continuous corner of radius 1 travels along the straight edge.
    private static let continuousRunPerRadius: CGFloat = {
        let side: CGFloat = 400
        let path = RoundedRectangle(cornerRadius: 1, style: .continuous).path(in: CGRect(x: 0, y: 0, width: side, height: side))
        var run = side / 2
        var current = CGPoint.zero
        path.cgPath.applyWithBlock { element in
            let e = element.pointee
            if e.type == .moveToPoint { current = e.points[0] }
            if e.type == .addLineToPoint {
                let end = e.points[0]
                if abs(current.y) < 0.01, abs(end.y) < 0.01 {
                    run = min(current.x, end.x)
                }
                current = end
            } else if e.type == .addCurveToPoint {
                current = e.points[2]
            }
        }
        return max(run, 1)
    }()

    /// Outer display-radius corners on the screen side, and one fitted
    /// squircle on each join. Nil if the rounded-rect elements are not the
    /// usual line-plus-three-cubics shape.
    private static func joinPath(rect: CGRect, flare: CGFloat, concave: CGFloat) -> Path? {
        let outer = pieces(RoundedRectangle(cornerRadius: flare, style: .continuous).path(in: rect))
        let cutRect = CGRect(x: rect.minX + flare - 1000, y: rect.minY, width: 1000, height: rect.height)
        let cut = pieces(RoundedRectangle(cornerRadius: concave, style: .continuous).path(in: cutRect))
        let bodyLeft = rect.minX + flare
        guard
            let rightTop = corner(beforeVerticalAt: rect.maxX, pieces: outer),
            let rightBottom = corner(afterVerticalAt: rect.maxX, pieces: outer),
            let joinTop = corner(beforeVerticalAt: bodyLeft, pieces: cut),
            let joinBottom = corner(afterVerticalAt: bodyLeft, pieces: cut),
            rightTop.count == 3, rightBottom.count == 3,
            joinTop.count == 3, joinBottom.count == 3
        else { return nil }

        var path = Path()
        path.move(to: rightTop[0].start)
        rightTop.forEach { append($0, to: &path) }
        path.addLine(to: rightBottom[0].start)
        rightBottom.forEach { append($0, to: &path) }
        path.addLine(to: joinBottom.last!.end)
        joinBottom.reversed().forEach { append($0.reversed(), to: &path) }
        path.addLine(to: joinTop.last!.end)
        joinTop.reversed().forEach { append($0.reversed(), to: &path) }
        path.closeSubpath()
        return path
    }

    private static func append(_ piece: Piece, to path: inout Path) {
        if piece.curve {
            path.addCurve(to: piece.end, control1: piece.c1, control2: piece.c2)
        } else {
            path.addLine(to: piece.end)
        }
    }

    private struct Piece {
        var start: CGPoint
        var c1: CGPoint
        var c2: CGPoint
        var end: CGPoint
        var curve: Bool

        func reversed() -> Piece {
            Piece(start: end, c1: c2, c2: c1, end: start, curve: curve)
        }
    }

    private static func pieces(_ path: Path) -> [Piece] {
        var out: [Piece] = []
        var current = CGPoint.zero
        var sub = CGPoint.zero
        path.cgPath.applyWithBlock { element in
            let e = element.pointee
            switch e.type {
            case .moveToPoint:
                current = e.points[0]
                sub = current
            case .addLineToPoint:
                out.append(Piece(start: current, c1: .zero, c2: .zero, end: e.points[0], curve: false))
                current = e.points[0]
            case .addCurveToPoint:
                out.append(Piece(start: current, c1: e.points[0], c2: e.points[1], end: e.points[2], curve: true))
                current = e.points[2]
            case .closeSubpath:
                if hypot(current.x - sub.x, current.y - sub.y) > 0.05 {
                    out.append(Piece(start: current, c1: .zero, c2: .zero, end: sub, curve: false))
                }
                current = sub
            default:
                break
            }
        }
        return out
    }

    /// The three cubics just before the straight edge at `x`, in path order.
    private static func corner(beforeVerticalAt x: CGFloat, pieces: [Piece]) -> [Piece]? {
        guard let edge = verticals(at: x, pieces: pieces).min(by: { pieces[$0].start.y < pieces[$1].start.y }) else {
            return nil
        }
        return cubics(endingAt: edge, pieces: pieces)
    }

    /// The three cubics just after the straight edge at `x`, in path order.
    private static func corner(afterVerticalAt x: CGFloat, pieces: [Piece]) -> [Piece]? {
        guard let edge = verticals(at: x, pieces: pieces).max(by: { pieces[$0].end.y < pieces[$1].end.y }) else {
            return nil
        }
        return cubics(startingAt: edge, pieces: pieces)
    }

    private static func verticals(at x: CGFloat, pieces: [Piece]) -> [Int] {
        pieces.enumerated().compactMap { index, piece in
            guard !piece.curve, abs(piece.start.x - x) < 0.8, abs(piece.end.x - x) < 0.8 else { return nil }
            return index
        }
    }

    private static func cubics(endingAt edge: Int, pieces: [Piece]) -> [Piece] {
        var found: [Piece] = []
        var index = (edge - 1 + pieces.count) % pieces.count
        while pieces[index].curve {
            found.insert(pieces[index], at: 0)
            index = (index - 1 + pieces.count) % pieces.count
        }
        return found
    }

    private static func cubics(startingAt edge: Int, pieces: [Piece]) -> [Piece] {
        var found: [Piece] = []
        var index = (edge + 1) % pieces.count
        while pieces[index].curve {
            found.append(pieces[index])
            index = (index + 1) % pieces.count
        }
        return found
    }
}

#if DEBUG
#Preview("Panel shape") {
    WriteAgentPanelShape(radius: 30, gap: 6)
        .fill(Color(red: 0.89, green: 0.91, blue: 0.94))
        .frame(width: 290, height: 420)
        .background(Color.white)
}
#endif
