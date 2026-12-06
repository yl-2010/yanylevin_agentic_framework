import SwiftUI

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

/// Tinted liquid glass card. A tap plays the whole Mac file while the mic is
/// closed. A sideways swipe dismisses it, the way a notification leaves.
private struct VoiceReplyCard: View {
    let reply: VoiceReply
    let canPlay: Bool
    let onPlay: () -> Void
    let onDismiss: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @State private var offset: CGFloat = 0
    /// A swipe claimed this touch. The button must not also start playback.
    @State private var swipeOwnsTouch = false

    var body: some View {
        Button(action: tapped) {
            Text(reply.summary)
                .font(.subheadline)
                .foregroundStyle(YLTheme.fg(colorScheme))
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, minHeight: 24, alignment: .leading)
                .padding(.horizontal, 16)
                .padding(.vertical, 14)
                .ylGlassRounded(
                    cornerRadius: 22,
                    tint: YLTheme.chatSend(colorScheme, palette: .standard).opacity(0.34),
                    interactive: false,
                    clear: true
                )
                .contentShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
        }
        .buttonStyle(.plain)
        .offset(x: offset)
        .simultaneousGesture(drag)
        .accessibilityLabel(reply.summary)
        .accessibilityHint(canPlay ? "Plays the spoken reply" : "Recording")
        .accessibilityAction(named: "Dismiss") {
            onDismiss()
        }
    }

    private func tapped() {
        if swipeOwnsTouch || abs(offset) > 18 {
            swipeOwnsTouch = false
            return
        }
        guard canPlay else { return }
        onPlay()
    }

    private var drag: some Gesture {
        DragGesture(minimumDistance: 28, coordinateSpace: .local)
            .onChanged { value in
                swipeOwnsTouch = true
                let dx = value.translation.width
                let dy = value.translation.height
                guard abs(dx) >= abs(dy) else { return }
                offset = dx
            }
            .onEnded { value in
                let dx = value.translation.width
                let dy = value.translation.height
                let predicted = value.predictedEndTranslation.width
                let horizontal = abs(dx) >= abs(dy)
                let far = abs(dx) > 72 || abs(predicted) > 180
                if horizontal && far {
                    let direction: CGFloat = dx >= 0 ? 1 : -1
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
                Task { @MainActor in
                    swipeOwnsTouch = false
                }
            }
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
