import SwiftUI
import UIKit

/// Signed-out Voice is the Account sign-in cards. Signed-in Voice is the dots.
/// Idle is gray and still. A tap records. The next tap sends the file.
/// Reply cards sit at the top. A tap plays the Mac file. A swipe dismisses one.
struct VoiceView: View {
    @EnvironmentObject private var auth: AuthStore
    @EnvironmentObject private var nav: AppNavigationStore
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var session = VoiceSession()

    var body: some View {
        Group {
            if auth.isAuthenticated {
                VoiceStage(session: session)
            } else {
                AccountView()
            }
        }
        .environment(\.ylPalette, .standard)
        .onAppear { syncPresence() }
        .onChange(of: auth.session?.token) { _, token in
            session.bind(token: token)
        }
        .onChange(of: auth.hasFullAccess) { _, allowed in
            session.micEnabled = allowed
        }
        .onChange(of: auth.isAuthenticated) { _, signedIn in
            if !signedIn {
                session.goDormant()
            }
        }
        .onChange(of: scenePhase) { _, _ in
            syncPresence()
        }
        .onChange(of: nav.selectedTab) { _, _ in
            syncPresence()
        }
        .onDisappear {
            session.isForeground = false
        }
    }

    /// Poll and record only while Voice is the tab on screen.
    private func syncPresence() {
        let onVoice = nav.selectedTab == .voice
        session.isForeground = onVoice && scenePhase != .background
        session.micEnabled = auth.hasFullAccess
        if onVoice { VoiceCapture.shared.prepare() }
        session.bind(token: auth.session?.token)
    }
}

/// Glass circle and the working dots. Personal palette. iPhone landscape stays
/// one column. iPad uses a larger circle. Reply cards pin to the top.
struct VoiceStage: View {
    @ObservedObject var session: VoiceSession
    /// Preview-only. Nil follows the real device.
    var prefersPadLayout: Bool? = nil
    /// Preview-only. When set, a tap walks the idle and recording looks.
    var onOrbTap: (() -> Void)? = nil

    @Environment(\.colorScheme) private var colorScheme

    private var isPad: Bool {
        prefersPadLayout ?? AdaptiveLayout.isPad
    }

    /// Library geometry is drawn at 160 on iPhone and 200 on iPad, then
    /// scaled inside the canvas. The glass circle uses the same padding as
    /// the 48 point orb inside the 60 point Working square.
    private var orbPoints: CGFloat {
        isPad ? 200 : 160
    }

    private var circlePoints: CGFloat {
        orbPoints * 60 / 48
    }

    var body: some View {
        orbControl
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .overlay(alignment: .top) {
                replyStack
                    .fixedSize(horizontal: false, vertical: true)
            }
            .background {
                YLTheme.pageFill(colorScheme, palette: .standard)
                    .ignoresSafeArea()
            }
            .environment(\.ylPalette, .standard)
    }

    private var replyStack: some View {
        VStack(spacing: 8) {
            ForEach(session.replies) { reply in
                VoiceReplyCard(
                    reply: reply,
                    canPlay: !session.recording,
                    onPlay: { session.playReply(reply) },
                    onDismiss: { session.dismissReply(reply.id) }
                )
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .frame(maxWidth: 420)
        .animation(.spring(response: 0.35, dampingFraction: 0.86), value: session.replies.map(\.id))
    }

    private var orbControl: some View {
        orbGlass
            .contentShape(Circle())
            .onTapGesture {
                guard session.orbIsControl || onOrbTap != nil else { return }
                if let onOrbTap {
                    onOrbTap()
                } else {
                    session.tapOrb()
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(session.orbAccessibilityLabel)
            .accessibilityAddTraits(session.orbIsControl || onOrbTap != nil ? .isButton : [])
    }

    /// Same working dots as the chat bubble. Idle holds a gray frame.
    /// The open mic tints them and lets them move. The desk, mic closed, moves
    /// them in gray. Playback holds a tinted frame.
    private var orbGlass: some View {
        YLTintedOrb(state: .working, size: orbPoints, tinted: session.orbTinted, moving: session.orbMoving)
            .frame(width: circlePoints, height: circlePoints)
            .ylGlassRounded(
                cornerRadius: circlePoints / 2,
                interactive: session.orbIsControl || onOrbTap != nil,
                clear: true
            )
    }
}

/// Interactive liquid glass card. The plate draws the summary and takes the
/// touch. While it sits, the glass breathes. A tap plays the whole Mac file
/// while the mic is closed. A sideways swipe dismisses the card.
private struct VoiceReplyCard: View {
    let reply: VoiceReply
    let canPlay: Bool
    let onPlay: () -> Void
    let onDismiss: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @State private var offset: CGFloat = 0

    var body: some View {
        VoiceReplyPlate(
            text: reply.summary,
            textColor: UIColor(YLTheme.fg(colorScheme)),
            tint: UIColor(YLTheme.chatSend(colorScheme, palette: .standard).opacity(0.34)),
            onTap: { play() },
            onMove: { dx in
                offset = dx
            },
            onFinish: { dx, velocity, spring in
                finishDrag(dx, velocityX: velocity, spring: spring)
            }
        )
        .offset(x: offset)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(reply.summary)
        .accessibilityHint(canPlay ? "Plays the spoken reply" : "Recording")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { play() }
        .accessibilityAction(named: "Dismiss") {
            onDismiss()
        }
    }

    private func play() {
        guard canPlay else { return }
        onPlay()
    }

    /// `spring` means the touch was cut off. The card returns. It does not leave.
    private func finishDrag(_ dx: CGFloat, velocityX: CGFloat, spring: Bool) {
        let predicted = dx + velocityX * 0.22
        let far = !spring && (abs(dx) > 72 || abs(predicted) > 180)
        if far {
            let direction: CGFloat = (abs(dx) >= 8 ? dx : velocityX) >= 0 ? 1 : -1
            withAnimation(.easeIn(duration: 0.16)) {
                offset = direction * 520
            } completion: {
                onDismiss()
            }
        } else {
            withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                offset = 0
            }
        }
    }
}

/// Clear interactive `UIGlassEffect`, with the summary drawn in the plate.
private struct VoiceReplyPlate: UIViewRepresentable {
    var text: String
    var textColor: UIColor
    var tint: UIColor
    var onTap: () -> Void
    var onMove: (CGFloat) -> Void
    var onFinish: (CGFloat, CGFloat, Bool) -> Void

    func sizeThatFits(
        _ proposal: ProposedViewSize,
        uiView: VoiceReplyPlateView,
        context: Context
    ) -> CGSize? {
        let width = proposal.width ?? uiView.bounds.width
        guard width > 1 else { return nil }
        return CGSize(width: width, height: uiView.fittingHeight(for: width))
    }

    func makeUIView(context: Context) -> VoiceReplyPlateView {
        let view = VoiceReplyPlateView()
        view.apply(text: text, textColor: textColor, tint: tint)
        view.onTap = onTap
        view.onMove = onMove
        view.onFinish = onFinish
        return view
    }

    func updateUIView(_ uiView: VoiceReplyPlateView, context: Context) {
        uiView.apply(text: text, textColor: textColor, tint: tint)
        uiView.onTap = onTap
        uiView.onMove = onMove
        uiView.onFinish = onFinish
    }
}

/// The frame stays still, so the tap and the sideways swipe keep the touch.
/// The glass inside breathes with the site's rectangle squish: scaleX and
/// scaleY, corners staying square. A finger settles it. Audio session changes stay in
/// `VoiceSpeaker`.
private final class VoiceReplyPlateView: UIView, UIGestureRecognizerDelegate {
    var onTap: () -> Void = {}
    var onMove: (CGFloat) -> Void = { _ in }
    var onFinish: (CGFloat, CGFloat, Bool) -> Void = { _, _, _ in }

    private let glass = UIVisualEffectView(effect: nil)
    private let summary = UILabel()
    private let touch = VoiceReplyTouchRecognizer()
    private var appliedTint: UIColor?
    private var appliedText: String?
    private var appliedTextColor: UIColor?
    private var link: CADisplayLink?
    private var holding = false
    private var ramp: CGFloat = 1
    private let phase = Double.random(in: 0...(2 * .pi))
    private var motionObserver: NSObjectProtocol?

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = true
        isAccessibilityElement = false
        clipsToBounds = false
        backgroundColor = .clear
        glass.clipsToBounds = false
        glass.isUserInteractionEnabled = false
        glass.backgroundColor = .clear
        addSubview(glass)
        summary.numberOfLines = 0
        summary.textAlignment = .left
        summary.lineBreakMode = .byWordWrapping
        summary.isAccessibilityElement = false
        summary.backgroundColor = .clear
        glass.contentView.addSubview(summary)
        glass.contentView.isUserInteractionEnabled = false
        touch.cancelsTouchesInView = false
        touch.delaysTouchesBegan = false
        touch.delaysTouchesEnded = false
        touch.delegate = self
        touch.onTap = { [weak self] in self?.onTap() }
        touch.onMove = { [weak self] dx in self?.onMove(dx) }
        touch.onFinish = { [weak self] dx, velocity, spring in
            self?.onFinish(dx, velocity, spring)
        }
        touch.onHold = { [weak self] held in
            self?.setHeld(held)
        }
        addGestureRecognizer(touch)
        applyShape()
        motionObserver = NotificationCenter.default.addObserver(
            forName: UIAccessibility.reduceMotionStatusDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.syncWiggle()
        }
    }

    deinit {
        link?.invalidate()
        if let motionObserver {
            NotificationCenter.default.removeObserver(motionObserver)
        }
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        syncWiggle()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not used")
    }

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard bounds.contains(point), isUserInteractionEnabled, !isHidden, alpha > 0.01 else { return nil }
        return self
    }

    func apply(text: String, textColor: UIColor, tint: UIColor) {
        let font = UIFont.preferredFont(forTextStyle: .subheadline, compatibleWith: traitCollection)
        if !summary.font.isEqual(font) {
            summary.font = font
            invalidateIntrinsicContentSize()
        }
        if appliedText != text {
            appliedText = text
            summary.text = text
            invalidateIntrinsicContentSize()
        }
        if appliedTextColor?.isEqual(textColor) != true {
            appliedTextColor = textColor
            summary.textColor = textColor
        }
        guard appliedTint?.isEqual(tint) != true || glass.effect == nil else { return }
        appliedTint = tint
        if #available(iOS 26, *) {
            glass.effect = Self.makeGlass(tint: tint)
            glass.layer.borderWidth = 0
            glass.backgroundColor = .clear
        } else {
            glass.effect = UIBlurEffect(style: .systemUltraThinMaterial)
            glass.backgroundColor = tint
            glass.layer.borderWidth = 0.5
            glass.layer.borderColor = UIColor.white.withAlphaComponent(0.22).cgColor
        }
    }

    func fittingHeight(for width: CGFloat) -> CGFloat {
        let textWidth = max(width - 32, 0)
        let font = summary.font ?? UIFont.preferredFont(forTextStyle: .subheadline)
        let bounds = (summary.text ?? "").boundingRect(
            with: CGSize(width: textWidth, height: .greatestFiniteMagnitude),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: [.font: font],
            context: nil
        )
        return max(24, ceil(bounds.height)) + 28
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        glass.bounds = bounds
        glass.center = CGPoint(x: bounds.midX, y: bounds.midY)
        summary.frame = glass.contentView.bounds.insetBy(dx: 16, dy: 14)
    }

    /// A finger owns the card. The glass returns to rest so the swipe offset
    /// is the only motion. Lift starts the breath again from still.
    private func setHeld(_ held: Bool) {
        if held {
            holding = true
            ramp = 0
            UIView.animate(
                withDuration: 0.16,
                delay: 0,
                options: [.beginFromCurrentState, .allowUserInteraction, .curveEaseOut]
            ) { [weak self] in
                self?.glass.transform = .identity
            }
        } else {
            holding = false
            ramp = 0
            glass.layer.removeAllAnimations()
            glass.transform = .identity
        }
    }

    private func syncWiggle() {
        let allow = window != nil && !UIAccessibility.isReduceMotionEnabled
        if allow {
            startLink()
        } else {
            stopLink()
            glass.transform = .identity
        }
    }

    private func startLink() {
        guard link == nil else { return }
        let next = CADisplayLink(target: self, selector: #selector(tick))
        next.preferredFramesPerSecond = 30
        next.add(to: .main, forMode: .common)
        link = next
    }

    private func stopLink() {
        link?.invalidate()
        link = nil
    }

    @objc private func tick() {
        if UIAccessibility.isReduceMotionEnabled || holding {
            return
        }
        ramp = min(1, ramp + 0.045)
        let t = CACurrentMediaTime() + phase
        let width = max(bounds.width, 1)
        let height = max(bounds.height, 1)
        let sx = Self.cappedScale(1 + 0.06 * CGFloat(sin(t * 1.35)), size: width)
        let sy = Self.cappedScale(1 + 0.08 * CGFloat(sin(t * 1.35 + .pi / 2)), size: height)
        let tx = 4.5 * CGFloat(sin(t * 0.9))
        let ty = 3.2 * CGFloat(sin(t * 0.66 + 1.2))
        let amp = ramp
        var transform = CGAffineTransform.identity
        transform = transform.translatedBy(x: tx * amp, y: ty * amp)
        transform = transform.scaledBy(x: 1 + (sx - 1) * amp, y: 1 + (sy - 1) * amp)
        glass.transform = transform
    }

    /// Pixel cap from the site's rectangle squish, so a wide card does not balloon.
    private static func cappedScale(_ scale: CGFloat, size: CGFloat) -> CGFloat {
        let maxGrow: CGFloat = 5
        let grow = abs(scale - 1) * size * 0.5
        if grow <= maxGrow { return scale }
        let delta = (2 * maxGrow) / max(size, 1)
        return scale >= 1 ? 1 + delta : 1 - delta
    }

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer
    ) -> Bool {
        true
    }

    private func applyShape() {
        let selector = NSSelectorFromString("setCornerConfiguration:")
        if #available(iOS 26, *), UIVisualEffectView.instancesRespond(to: selector) {
            glass.cornerConfiguration = .corners(radius: 22)
            glass.clipsToBounds = false
            glass.layer.cornerRadius = 0
        } else {
            glass.layer.cornerCurve = .continuous
            glass.layer.cornerRadius = 22
            glass.clipsToBounds = true
        }
    }

    @available(iOS 26, *)
    private static func makeGlass(tint: UIColor) -> UIGlassEffect {
        let effect = makeGlassEffect()
        effect.isInteractive = true
        effect.tintColor = tint
        return effect
    }

    /// Same creation path as the other glass views. Early iOS 26 only has plain init.
    @available(iOS 26, *)
    private static func makeGlassEffect() -> UIGlassEffect {
        let styleSelector = NSSelectorFromString("effectWithStyle:")
        if UIGlassEffect.responds(to: styleSelector) {
            return UIGlassEffect(style: .clear)
        }
        return (UIGlassEffect.self as NSObject.Type).init() as! UIGlassEffect
    }
}

/// Tracks the finger in window coordinates. The glass keeps receiving the
/// touch. A lift before a sideways swipe plays the file. A parent recognizer
/// leaves this one running.
private final class VoiceReplyTouchRecognizer: UIGestureRecognizer {
    var onTap: () -> Void = {}
    var onMove: (CGFloat) -> Void = { _ in }
    var onFinish: (CGFloat, CGFloat, Bool) -> Void = { _, _, _ in }
    var onHold: ((Bool) -> Void)?

    private var origin = CGPoint.zero
    private var last = CGPoint.zero
    private var lastTime: TimeInterval = 0
    private var velocityX: CGFloat = 0
    private var tracking = false
    private var swiping = false
    private var abandoned = false
    private var delivered = false

    override func canPrevent(_ preventedGestureRecognizer: UIGestureRecognizer) -> Bool { false }

    override func canBePrevented(by preventingGestureRecognizer: UIGestureRecognizer) -> Bool { false }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesBegan(touches, with: event)
        guard !tracking, let touch = touches.first else { return }
        let point = Self.location(touch)
        origin = point
        last = point
        lastTime = touch.timestamp
        velocityX = 0
        tracking = true
        swiping = false
        abandoned = false
        delivered = false
        onHold?(true)
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesMoved(touches, with: event)
        guard tracking, let touch = touches.first else { return }
        let point = Self.location(touch)
        let dt = touch.timestamp - lastTime
        if dt > 0.0001 {
            velocityX = (point.x - last.x) / CGFloat(dt)
        }
        last = point
        lastTime = touch.timestamp
        let dx = point.x - origin.x
        let dy = point.y - origin.y
        if !swiping && !abandoned {
            if hypot(dx, dy) < 28 { return }
            if abs(dy) > abs(dx) {
                abandoned = true
                return
            }
            swiping = true
            state = .began
            onMove(dx)
            return
        }
        guard swiping else { return }
        state = .changed
        onMove(dx)
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesEnded(touches, with: event)
        guard tracking else { return }
        let point = touches.first.map(Self.location) ?? last
        end(at: point, spring: false)
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesCancelled(touches, with: event)
        guard tracking else { return }
        let point = touches.first.map(Self.location) ?? last
        if swiping {
            end(at: point, spring: true)
        } else if !abandoned {
            fireTap()
            state = .failed
            clear()
        } else {
            state = .failed
            clear()
        }
    }

    override func reset() {
        super.reset()
        clear()
    }

    private func end(at point: CGPoint, spring: Bool) {
        if swiping {
            if !delivered {
                delivered = true
                onFinish(point.x - origin.x, velocityX, spring)
            }
            state = spring ? .cancelled : .ended
        } else if !abandoned {
            fireTap()
            state = .ended
        } else {
            state = .failed
        }
        clear()
    }

    private func fireTap() {
        guard !delivered else { return }
        delivered = true
        onTap()
    }

    private func clear() {
        let wasTracking = tracking
        tracking = false
        swiping = false
        abandoned = false
        if wasTracking { onHold?(false) }
    }

    private static func location(_ touch: UITouch) -> CGPoint {
        touch.location(in: nil)
    }
}

#Preview("Session") {
    VoicePreviewHost()
}

#Preview("States") {
    VoiceStateBrowser()
}

#Preview("Dark") {
    VoiceStateBrowser()
        .preferredColorScheme(.dark)
}

#Preview("Landscape", traits: .landscapeLeft) {
    VoiceStateBrowser()
}

#Preview("iPad") {
    VoiceStateBrowser(prefersPadLayout: true)
}

private struct VoicePreviewHost: View {
    @StateObject private var session = VoiceSession(micEnabled: true)

    var body: some View {
        VoiceStage(session: session)
    }
}

/// Tap the orb to switch the still gray dots and the moving colored ones.
/// No mic. A sample card shows the glass reply while the dots are gray.
private struct VoiceStateBrowser: View {
    var prefersPadLayout: Bool? = nil

    @StateObject private var session = VoiceSession(micEnabled: true)
    @State private var recording = false

    private var sample: VoiceReply {
        VoiceReply(
            id: "preview",
            summary: "Thursday's calc homework is in the notebook.",
            audioUrl: ""
        )
    }

    var body: some View {
        VoiceStage(session: session, prefersPadLayout: prefersPadLayout, onOrbTap: { advance() })
            .onAppear { show(false) }
    }

    private func advance() {
        show(!recording)
    }

    private func show(_ next: Bool) {
        recording = next
        session.preview(recording: next, replies: next ? [] : [sample])
    }
}
