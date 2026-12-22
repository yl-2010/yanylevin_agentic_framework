import SwiftUI
import UIKit

/// Apple's segmented control, alone. The lens, its lift, stretch, bending and
/// settle, and the fading of the tint are all the system's. On iOS 26 this class
/// does two small things: it drops the grey track, and it keeps every label
/// readable by giving it the on-tint colour only while there is enough tint behind it.
///
/// It looks inside the control for three things, by plain UIKit type and by
/// colour, never by private class name: the track's image views, the tinted fill
/// and the title labels. If the track is drawn some other way, the stock track
/// shows. If the fill or the labels cannot be found, the label under the lens
/// follows the touch through the public title attributes instead.
final class ModelLensControl: UISegmentedControl {
    struct Look: Equatable {
        var size: CGFloat = 17
        var tint = UIColor.orange, normal = UIColor.label, onTint = UIColor.white
    }
    struct Content: Equatable {
        var titles: [String] = []
        var index = 0
        /// Segments that cannot be picked. The selected one always can.
        var off: Set<Int> = []
        var look = Look()
    }

    private var content = Content()
    /// Arrived under a finger. Shown when it lifts, so nothing moves mid-drag.
    private var waiting: Content?
    /// What the control itself is told to use for the selected title. While labels
    /// are coloured directly this stays on the normal colour, so a title UIKit
    /// resets on its own, mid-move, lands on the readable one.
    private var clear = false
    private var fontSize: CGFloat = 17
    private var link: UIUpdateLink?, now: CFTimeInterval = 0, idle = 0
    private var touching = false, lastTouch: CFTimeInterval = 0, moving = false
    private weak var fill: UIView?
    private typealias Seen = (t: CFTimeInterval, r: CGRect, o: CGFloat)
    private var seen: Seen = (0, .zero, 1), before: Seen = (0, .zero, 1)

    /// Older iOS has no lens. The stock control, track and all, is right there.
    private static let hasLens: Bool = { if #available(iOS 26, *) { true } else { false } }()

    func show(_ next: Content) {
        if touching { waiting = next; return }
        waiting = nil
        guard next != content else { return }
        let old = content
        content = next
        if next.titles != old.titles {
            removeAllSegments()
            for (i, title) in next.titles.enumerated() { insertSegment(withTitle: title, at: i, animated: false) }
        }
        for i in next.titles.indices {
            let on = i == next.index || !next.off.contains(i)
            if isEnabledForSegment(at: i) != on { setEnabled(on, forSegmentAt: i) }
        }
        if selectedSegmentIndex != next.index { selectedSegmentIndex = next.index }
        if next.look != old.look || next.titles != old.titles { fit(); apply(force: true) }
        watch()
    }

    private func apply(force: Bool = false, clear on: Bool? = nil) {
        guard force || on != nil && on != clear else { return }
        if let on { clear = on }
        let look = content.look
        if force {
            selectedSegmentTintColor = look.tint
            let plain = UIFont.systemFont(ofSize: fontSize)
            for state in [State.normal, .highlighted] {
                setTitleTextAttributes([.font: plain, .foregroundColor: look.normal], for: state)
            }
            setTitleTextAttributes([.font: plain, .foregroundColor: dimmed], for: .disabled)
        }
        for state in [State.selected, [.selected, .highlighted]] {
            setTitleTextAttributes([
                .font: UIFont.systemFont(ofSize: fontSize, weight: .semibold),
                .foregroundColor: clear ? look.normal : look.onTint,
            ], for: state)
        }
    }

    private var dimmed: UIColor { content.look.normal.withAlphaComponent(0.36) }

    /// The largest size up to the one asked for at which every title fits.
    private func fit() {
        guard bounds.width > 0, !content.titles.isEmpty else { return }
        let room = bounds.width / CGFloat(content.titles.count) - 10
        let font = UIFont.systemFont(ofSize: 17, weight: .semibold)
        let widest = content.titles.map { ($0 as NSString).size(withAttributes: [.font: font]).width }.max() ?? 0
        let next = max(11, min(content.look.size, (17 * room / max(widest, 1) * 2).rounded(.down) / 2))
        guard next != fontSize else { return }
        fontSize = next
        apply(force: true)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        fit()
        guard Self.hasLens else { return }
        for case let track as UIImageView in subviews { track.alpha = 0 }
        color()
    }

    // MARK: following the tint

    private func findFill(_ view: UIView) -> UIView? {
        let tint = content.look.tint.resolvedColor(with: traitCollection).cgColor
        if view !== self, let color = view.backgroundColor, color.resolvedColor(with: traitCollection).cgColor == tint { return view }
        for sub in view.subviews { if let found = findFill(sub) { return found } }
        return nil
    }

    private func findLabels(_ view: UIView) -> [UILabel] {
        view.subviews.flatMap { ($0 as? UILabel).map { [$0] } ?? findLabels($0) }
    }

    private func watch() {
        guard Self.hasLens else { return }
        idle = 0
        if link == nil, window != nil {
            let next = UIUpdateLink(view: self)
            // The last moment before a frame is sent: after touches and UIKit's own changes.
            next.addAction(to: .beforeCATransactionCommit) { [weak self] _, info in
                self?.now = info.modelTime
                self?.tick()
            }
            next.isEnabled = true
            link = next
        }
        link?.requiresContinuousUpdates = true
    }

    /// True when the labels were coloured by what is behind them.
    @discardableResult private func color() -> Bool {
        if fill?.window == nil { fill = findFill(self) }
        guard let fill, let shown = fill.layer.presentation(), let me = layer.presentation() else { return false }
        let labels = findLabels(self)
        guard labels.count == numberOfSegments else { return false }
        var rect = me.convert(shown.bounds, from: shown), opacity = CGFloat(shown.opacity)
        // That is the frame already on screen. Look one ahead, once per frame.
        if now != seen.t { (before, seen) = (seen, (now, rect, opacity)) }
        if seen.t - before.t < 0.05 {
            let k = min(1.5, 0.0167 / max(0.004, seen.t - before.t))
            rect = rect.offsetBy(dx: (seen.r.midX - before.r.midX) * k, dy: 0)
            opacity += (seen.o - before.o) * k
        }
        let slot = bounds.width / CGFloat(max(1, numberOfSegments))
        let enough = opacity >= Self.swap(content.look, traitCollection)
        for label in labels {
            let x = label.convert(CGPoint(x: label.bounds.midX, y: 0), to: self).x
            let index = min(max(0, Int(x / slot)), numberOfSegments - 1)
            let next = enough && rect.minX < x && x < rect.maxX
                ? content.look.onTint
                : isEnabledForSegment(at: index) ? content.look.normal : dimmed
            if label.textColor != next { label.textColor = next }
            // At once: a cross-fade between the two passes through a colour nobody can read.
            if label.layer.animation(forKey: "contents") != nil { label.layer.removeAnimation(forKey: "contents") }
        }
        moving = !enough || abs(rect.midX - slot * (CGFloat(max(0, selectedSegmentIndex)) + 0.5)) > 1
        return true
    }

    private func tick() {
        layoutIfNeeded()
        if color() {
            apply(clear: true)
            color()
        } else {
            moving = touching || CACurrentMediaTime() - lastTouch < 0.3
            apply(clear: moving)
        }
        idle = moving || touching ? 0 : idle + 1
        if idle > 60 {
            if !color() { apply(clear: false) }
            link?.requiresContinuousUpdates = false
        }
    }

    /// How much tint must be left for the on-tint label to be the easier one to read.
    private static func swap(_ look: Look, _ traits: UITraitCollection) -> CGFloat {
        typealias RGB = (r: CGFloat, g: CGFloat, b: CGFloat)
        func rgb(_ color: UIColor) -> RGB {
            var r = CGFloat(0), g = r, b = r, a = r
            color.resolvedColor(with: traits).getRed(&r, green: &g, blue: &b, alpha: &a)
            return (r, g, b)
        }
        func ratio(_ a: CGFloat, _ b: CGFloat) -> CGFloat { (max(a, b) + 0.05) / (min(a, b) + 0.05) }
        let tint = rgb(look.tint), back: CGFloat = traits.userInterfaceStyle == .dark ? 0.32 : 0.95
        let normal = look.normal.luminance(traits), onTint = look.onTint.luminance(traits)
        for i in stride(from: 98, to: 5, by: -2) {
            let a = CGFloat(i) / 100 * look.tint.cgColor.alpha
            let mixed = UIColor(red: tint.r * a + back * (1 - a), green: tint.g * a + back * (1 - a), blue: tint.b * a + back * (1 - a), alpha: 1)
            let behind = mixed.luminance(traits)
            if ratio(normal, behind) > ratio(onTint, behind) { return CGFloat(i) / 100 }
        }
        return 0.05
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        touching = true
        super.touchesBegan(touches, with: event)
        watch()
    }
    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        super.touchesEnded(touches, with: event)
        done()
    }
    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
        super.touchesCancelled(touches, with: event)
        done()
    }
    private func done() {
        touching = false
        lastTouch = CACurrentMediaTime()
        watch()
        // Late enough for the pick this touch made to bring newer content first.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { [weak self] in
            guard let self, !self.touching, let waiting = self.waiting else { return }
            self.show(waiting)
        }
    }
    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window == nil {
            link?.isEnabled = false
            link = nil
        } else {
            watch()
        }
    }
}

extension UIColor {
    func luminance(_ traits: UITraitCollection = .current) -> CGFloat {
        var r = CGFloat(0), g = r, b = r, a = r
        resolvedColor(with: traits).getRed(&r, green: &g, blue: &b, alpha: &a)
        func lin(_ v: CGFloat) -> CGFloat { v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4) }
        return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
    }
}

struct ModelLensRow: UIViewRepresentable {
    let label: String
    let content: ModelLensControl.Content
    let shown: Bool
    let pick: (Int) -> Void

    final class Box { var pick: (Int) -> Void = { _ in } }
    func makeCoordinator() -> Box { Box() }

    func makeUIView(context: Context) -> ModelLensControl {
        let view = ModelLensControl(items: nil), box = context.coordinator
        view.backgroundColor = .clear
        view.accessibilityLabel = label
        view.alpha = 0
        view.addAction(UIAction { [weak view] _ in
            if let view { box.pick(view.selectedSegmentIndex) }
        }, for: .valueChanged)
        return view
    }

    func updateUIView(_ view: ModelLensControl, context: Context) {
        context.coordinator.pick = pick
        view.show(content)
        view.accessibilityElementsHidden = !shown
        let alpha: CGFloat = shown ? 1 : 0
        if view.alpha != alpha {
            UIView.animate(withDuration: shown ? 0.3 : 0.14) { view.alpha = alpha }
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: ModelLensControl, context: Context) -> CGSize? {
        CGSize(width: proposal.width ?? 300, height: 48)
    }
}
