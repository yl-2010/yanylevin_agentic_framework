import UIKit

/// Above the ink, in canvas points: agent draw-on and glow, dashed ghosts of
/// Yan's ink the agent moved or erased, the last-edit dot, and the open
/// agentic batch glow. Never takes touches.
@MainActor
final class WriteAgentEffectsView: UIView {
    private let dot = CAShapeLayer()
    private let batchGlow = CAShapeLayer()

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        backgroundColor = .clear
        batchGlow.fillColor = nil
        batchGlow.lineCap = .round
        batchGlow.lineJoin = .round
        batchGlow.shadowOffset = .zero
        batchGlow.shadowRadius = 5
        batchGlow.shadowOpacity = 0.7
        layer.addSublayer(batchGlow)
        dot.isHidden = true
        layer.addSublayer(dot)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    static func path(_ o: WriteObject, origin: CGPoint) -> UIBezierPath? {
        guard let pts = o.pts, let first = pts.first, first.count >= 2 else { return nil }
        let p = UIBezierPath()
        p.move(to: CGPoint(x: first[0] - origin.x, y: first[1] - origin.y))
        for q in pts.dropFirst() where q.count >= 2 {
            p.addLine(to: CGPoint(x: q[0] - origin.x, y: q[1] - origin.y))
        }
        if pts.count == 1 { p.addLine(to: CGPoint(x: first[0] - origin.x + 0.1, y: first[1] - origin.y)) }
        return p
    }

    /// Draws a stroke along its points over `duration`, then fades the copy as
    /// the real stroke lands underneath. The glow lingers 3 seconds.
    func drawOn(_ o: WriteObject, origin: CGPoint, duration: TimeInterval, glow: UIColor) {
        guard let path = Self.path(o, origin: origin) else { return }
        let color = WriteDrawingConverter.color(o.color)
        let line = CAShapeLayer()
        line.path = path.cgPath
        line.fillColor = nil
        line.strokeColor = color.cgColor
        line.lineWidth = CGFloat(o.width ?? 2)
        line.lineCap = .round
        line.lineJoin = .round
        layer.insertSublayer(line, below: batchGlow)
        let grow = CABasicAnimation(keyPath: "strokeEnd")
        grow.fromValue = 0
        grow.toValue = 1
        grow.duration = duration
        grow.timingFunction = CAMediaTimingFunction(name: .easeOut)
        line.add(grow, forKey: "drawOn")

        let halo = CAShapeLayer()
        halo.path = path.cgPath
        halo.fillColor = nil
        halo.strokeColor = glow.withAlphaComponent(0.35).cgColor
        halo.lineWidth = CGFloat(o.width ?? 2) + 6
        halo.lineCap = .round
        halo.lineJoin = .round
        halo.shadowColor = glow.cgColor
        halo.shadowRadius = 8
        halo.shadowOpacity = 0.9
        halo.shadowOffset = .zero
        layer.insertSublayer(halo, below: line)
        halo.add(grow, forKey: "drawOn")

        DispatchQueue.main.asyncAfter(deadline: .now() + duration + 0.05) {
            line.removeFromSuperlayer()
        }
        fadeOut(halo, after: 3)
    }

    /// Dashed outline of where Yan's stroke was.
    func ghost(_ old: WriteObject, origin: CGPoint, seconds: TimeInterval) {
        guard let path = Self.path(old, origin: origin) else { return }
        let g = CAShapeLayer()
        g.path = path.cgPath
        g.fillColor = nil
        g.strokeColor = WriteDrawingConverter.color(old.color).withAlphaComponent(0.55).cgColor
        g.lineWidth = max(CGFloat(old.width ?? 2), 1.5)
        g.lineDashPattern = [6, 5]
        g.lineCap = .round
        layer.addSublayer(g)
        fadeOut(g, after: seconds)
    }

    /// Small dot at the last agent edit. Stays until the next one.
    func markAgentEdit(at p: CGPoint, color: UIColor, zoom: CGFloat) {
        let r: CGFloat = 5 / max(zoom, 0.25)
        dot.path = UIBezierPath(ovalIn: CGRect(x: p.x - r, y: p.y - r, width: r * 2, height: r * 2)).cgPath
        dot.fillColor = color.cgColor
        dot.strokeColor = UIColor.white.cgColor
        dot.lineWidth = 1.5 / max(zoom, 0.25)
        dot.isHidden = false
        dot.removeFromSuperlayer()
        layer.addSublayer(dot)
    }

    func clearAgentEdit() {
        dot.isHidden = true
    }

    /// Soft glow on the open agentic batch until Ask agent or dismiss.
    func setBatchGlow(ids: [String], objects: [String: WriteObject], origin: CGPoint, color: UIColor) {
        let p = UIBezierPath()
        var width: CGFloat = 2.5
        for id in ids {
            guard let o = objects[id], let sp = Self.path(o, origin: origin) else { continue }
            p.append(sp)
            width = CGFloat(o.width ?? 2.5)
        }
        batchGlow.path = ids.isEmpty ? nil : p.cgPath
        batchGlow.lineWidth = width + 5
        batchGlow.strokeColor = color.withAlphaComponent(0.22).cgColor
        batchGlow.shadowColor = color.cgColor
    }

    func clearBatchGlow() {
        batchGlow.path = nil
    }

    /// Content grew left or top: every layer moves with the ink.
    func shift(dx: CGFloat, dy: CGFloat) {
        let t = CGAffineTransform(translationX: dx, y: dy)
        for case let s as CAShapeLayer in layer.sublayers ?? [] {
            guard let path = s.path else { continue }
            var tt = t
            s.path = path.copy(using: &tt)
        }
    }

    private func fadeOut(_ l: CALayer, after seconds: TimeInterval) {
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds) {
            CATransaction.begin()
            CATransaction.setAnimationDuration(0.5)
            CATransaction.setCompletionBlock { l.removeFromSuperlayer() }
            l.opacity = 0
            CATransaction.commit()
        }
    }
}
