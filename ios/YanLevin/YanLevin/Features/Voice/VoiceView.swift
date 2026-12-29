import SwiftUI
import UIKit

/// Signed-out Voice is the Account sign-in cards. Signed-in Voice is the dots.
/// Connecting is the moving colored web. Idle is a slow gray wave.
/// A tap records. The next tap sends the file.
/// Reply cards sit at the top. A tap plays the Mac file. A swipe up or sideways dismisses one.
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
            reloadModels()
        }
        .onChange(of: auth.hasFullAccess) { _, allowed in
            session.micEnabled = allowed
            reloadModels()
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
        .onChange(of: session.serverReached) { _, _ in
            if session.modelStore.lacksOptions { reloadModels() }
        }
        .onReceive(session.modelStore.$trayOpen.removeDuplicates()) { open in
            // A limit can start or end while the tab sits open.
            if open { reloadModels() }
        }
        .onChange(of: session.orbPhase, initial: true) { _, phase in
            publishBeam(phase)
        }
        .onChange(of: auth.isAuthenticated) { _, _ in
            publishBeam(session.orbPhase)
        }
        .onDisappear {
            session.isForeground = false
            if nav.voiceWorking { nav.voiceWorking = false }
        }
    }

    /// Same screen beam as Chat. On while the orb is in the working state.
    private func publishBeam(_ phase: VoiceOrbPhase) {
        let active = auth.isAuthenticated && phase == .working
        if nav.voiceWorking != active { nav.voiceWorking = active }
    }

    /// Poll and record only while Voice is the tab on screen.
    private func syncPresence() {
        let onVoice = nav.selectedTab == .voice
        let arrived = !session.isForeground
        session.isForeground = onVoice && scenePhase != .background
        session.micEnabled = auth.hasFullAccess
        if onVoice { VoiceCapture.shared.prepare() }
        session.bind(token: auth.session?.token)
        if arrived, session.isForeground { reloadModels() }
    }

    private func reloadModels() {
        guard auth.hasFullAccess else { return }
        session.reloadModelOptions(email: auth.session?.email, token: auth.session?.token)
    }
}

/// Glass circle and the working dots. Personal palette. iPhone landscape stays
/// one column. iPad uses a larger circle. The chat's model button is at the top,
/// and reply cards pin under it.
struct VoiceStage: View {
    @ObservedObject var session: VoiceSession
    /// Preview-only. Nil follows the real device.
    var prefersPadLayout: Bool? = nil
    /// Preview-only. When set, a tap walks the idle and recording looks.
    var onOrbTap: (() -> Void)? = nil

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    /// The model button is up, so the cards start under it.
    @State private var showsModels = false
    /// The open tray covers the cards. Their color would show through its glass.
    @State private var hidesCards = false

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

    private var landscapePhone: Bool { verticalSizeClass == .compact }

    /// Where the chat's bar puts the same button. A phone on its side has no
    /// status bar above it.
    private var barTop: CGFloat { landscapePhone ? 24 : 0 }

    private var barBottom: CGFloat { showsModels ? barTop + ModelSelector.barHeight : 0 }

    var body: some View {
        orbControl
            // On its side the phone is too short for the orb and a card in the middle.
            .padding(.top, landscapePhone && showsModels ? barBottom + 8 : 0)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .overlay(alignment: .top) {
                replyStack
                    .fixedSize(horizontal: false, vertical: true)
                    .opacity(hidesCards ? 0 : 1)
                    .animation(.easeOut(duration: 0.2), value: hidesCards)
            }
            .contentShape(Rectangle())
            .simultaneousGesture(TapGesture().onEnded {
                if session.modelStore.trayOpen { session.modelStore.trayOpen = false }
            })
            .overlay {
                ModelSelector(store: session.modelStore, palette: .standard, anchor: .zero)
                    .equatable()
                    .padding(.top, barTop)
            }
            .onReceive(session.modelStore.$shown) { shown in
                if showsModels != shown { showsModels = shown }
            }
            .onReceive(session.modelStore.$trayOpen) { open in
                if hidesCards != open { hidesCards = open }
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
                    onDismiss: { session.dismissReply(reply.id) },
                    onLaidOut: { session.noteReplyShown(reply.id, shown: $0) }
                )
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, barBottom + 8)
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

    /// Web while the first poll is out. Idle is a slow gray wave, quieter than listening.
    /// The open mic is the moving colored wave. Sending, or a running turn, blends
    /// into the moving colored rubik. Playback moves the same dots into the braid.
    private var orbGlass: some View {
        YLTintedOrb(
            state: session.orbPhase.drawing.state,
            companion: session.orbPhase.drawing.companion,
            size: orbPoints,
            tinted: session.orbPhase.drawing.tinted,
            moving: session.orbPhase.drawing.moving,
            calm: session.orbPhase.drawing.calm
        )
        .frame(width: circlePoints, height: circlePoints)
        .ylGlassRounded(
            cornerRadius: circlePoints / 2,
            interactive: session.orbIsControl || onOrbTap != nil,
            clear: true
        )
    }
}

/// Interactive liquid glass card. The plate draws the summary and takes the
/// touch. A tap plays the whole Mac file while the mic is closed. A swipe
/// up or to either side dismisses the card.
private struct VoiceReplyCard: View {
    let reply: VoiceReply
    let canPlay: Bool
    let onPlay: () -> Void
    let onDismiss: () -> Void
    /// True once the card is in the top stack. False once it leaves.
    let onLaidOut: (Bool) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @State private var drag = CGSize.zero

    var body: some View {
        VoiceReplyPlate(
            text: reply.summary,
            textColor: UIColor(YLTheme.fg(colorScheme)),
            tint: UIColor(YLTheme.chatSend(colorScheme, palette: .standard).opacity(0.34)),
            onTap: { play() },
            onMove: { drag = $0 },
            onFinish: { translation, velocity, spring in
                finishDrag(translation, velocity: velocity, spring: spring)
            }
        )
        .offset(drag)
        .onAppear { onLaidOut(true) }
        .onDisappear { onLaidOut(false) }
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
    /// Up uses the same 72 point travel and 180 point flick as a sideways swipe.
    private func finishDrag(_ translation: CGSize, velocity: CGSize, spring: Bool) {
        let horizontal = abs(translation.width) >= abs(translation.height)
        if horizontal {
            let predicted = translation.width + velocity.width * 0.22
            let far = !spring && (abs(translation.width) > 72 || abs(predicted) > 180)
            if far {
                let direction: CGFloat = (abs(translation.width) >= 8 ? translation.width : velocity.width) >= 0 ? 1 : -1
                withAnimation(.easeIn(duration: 0.16)) {
                    drag = CGSize(width: direction * 520, height: 0)
                } completion: {
                    onDismiss()
                }
            } else {
                withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                    drag = .zero
                }
            }
            return
        }
        let predicted = translation.height + velocity.height * 0.22
        let far = !spring && (translation.height < -72 || predicted < -180)
        if far {
            withAnimation(.easeIn(duration: 0.16)) {
                drag = CGSize(width: 0, height: -520)
            } completion: {
                onDismiss()
            }
        } else {
            withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                drag = .zero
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
    var onMove: (CGSize) -> Void
    var onFinish: (CGSize, CGSize, Bool) -> Void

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

/// The glass view is the control. Interactive liquid glass highlights it and
/// shifts with the finger. A lift before a swipe plays the file. Audio session
/// changes stay in `VoiceSpeaker`.
private final class VoiceReplyPlateView: UIVisualEffectView, UIGestureRecognizerDelegate {
    var onTap: () -> Void = {}
    var onMove: (CGSize) -> Void = { _ in }
    var onFinish: (CGSize, CGSize, Bool) -> Void = { _, _, _ in }

    private let summary = UILabel()
    private let touch = VoiceReplyTouchRecognizer()
    private var appliedTint: UIColor?
    private var appliedText: String?
    private var appliedTextColor: UIColor?

    override init(effect: UIVisualEffect?) {
        super.init(effect: effect)
        isUserInteractionEnabled = true
        isAccessibilityElement = false
        backgroundColor = .clear
        summary.numberOfLines = 0
        summary.textAlignment = .left
        summary.lineBreakMode = .byWordWrapping
        summary.isAccessibilityElement = false
        summary.backgroundColor = .clear
        contentView.addSubview(summary)
        contentView.isUserInteractionEnabled = false
        touch.cancelsTouchesInView = false
        touch.delaysTouchesBegan = false
        touch.delaysTouchesEnded = false
        touch.delegate = self
        touch.onTap = { [weak self] in self?.onTap() }
        touch.onMove = { [weak self] translation in self?.onMove(translation) }
        touch.onFinish = { [weak self] translation, velocity, spring in
            self?.onFinish(translation, velocity, spring)
        }
        addGestureRecognizer(touch)
        applyShape()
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
        guard appliedTint?.isEqual(tint) != true || effect == nil else { return }
        appliedTint = tint
        if #available(iOS 26, *) {
            effect = Self.makeGlass(tint: tint)
            layer.borderWidth = 0
            backgroundColor = .clear
        } else {
            effect = UIBlurEffect(style: .systemUltraThinMaterial)
            backgroundColor = tint
            layer.borderWidth = 0.5
            layer.borderColor = UIColor.white.withAlphaComponent(0.22).cgColor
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
        summary.frame = contentView.bounds.insetBy(dx: 16, dy: 14)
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
            cornerConfiguration = .corners(radius: 22)
            clipsToBounds = false
            layer.cornerRadius = 0
        } else {
            layer.cornerCurve = .continuous
            layer.cornerRadius = 22
            clipsToBounds = true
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
/// touch. A lift before a swipe plays the file. A parent recognizer leaves
/// this one running.
private final class VoiceReplyTouchRecognizer: UIGestureRecognizer {
    var onTap: () -> Void = {}
    var onMove: (CGSize) -> Void = { _ in }
    var onFinish: (CGSize, CGSize, Bool) -> Void = { _, _, _ in }

    private enum Axis {
        case side
        case up
    }

    private var origin = CGPoint.zero
    private var last = CGPoint.zero
    private var lastTime: TimeInterval = 0
    private var velocityX: CGFloat = 0
    private var velocityY: CGFloat = 0
    private var tracking = false
    private var swiping = false
    private var abandoned = false
    private var delivered = false
    private var axis: Axis = .side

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
        velocityY = 0
        tracking = true
        swiping = false
        abandoned = false
        delivered = false
        axis = .side
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesMoved(touches, with: event)
        guard tracking, let touch = touches.first else { return }
        let point = Self.location(touch)
        let dt = touch.timestamp - lastTime
        if dt > 0.0001 {
            velocityX = (point.x - last.x) / CGFloat(dt)
            velocityY = (point.y - last.y) / CGFloat(dt)
        }
        last = point
        lastTime = touch.timestamp
        let dx = point.x - origin.x
        let dy = point.y - origin.y
        if !swiping && !abandoned {
            if hypot(dx, dy) < 28 { return }
            if abs(dy) > abs(dx) {
                if dy >= 0 {
                    abandoned = true
                    return
                }
                axis = .up
            } else {
                axis = .side
            }
            swiping = true
            state = .began
            onMove(translation(dx: dx, dy: dy))
            return
        }
        guard swiping else { return }
        state = .changed
        onMove(translation(dx: dx, dy: dy))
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
                let dx = point.x - origin.x
                let dy = point.y - origin.y
                onFinish(translation(dx: dx, dy: dy), velocity(), spring)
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
        tracking = false
        swiping = false
        abandoned = false
        axis = .side
    }

    /// Sideways motion stays on x. An upward push stays on y.
    private func translation(dx: CGFloat, dy: CGFloat) -> CGSize {
        switch axis {
        case .side:
            return CGSize(width: dx, height: 0)
        case .up:
            return CGSize(width: 0, height: dy)
        }
    }

    private func velocity() -> CGSize {
        switch axis {
        case .side:
            return CGSize(width: velocityX, height: 0)
        case .up:
            return CGSize(width: 0, height: velocityY)
        }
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
    @StateObject private var session = VoiceSession(micEnabled: true, connected: true)

    var body: some View {
        VoiceStage(session: session)
    }
}

/// Tap the orb to switch the slow gray wave and the moving colored wave.
/// No mic. A sample card shows the glass reply while the dots are gray.
private struct VoiceStateBrowser: View {
    var prefersPadLayout: Bool? = nil

    @StateObject private var session = VoiceSession(micEnabled: true, connected: true)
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
