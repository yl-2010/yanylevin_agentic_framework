import SwiftUI

/// Signed-out Voice is the Account sign-in cards. Signed-in Voice is the orb.
/// Idle is gray and still. A tap records. The next tap sends the file and the
/// orb goes gray again. Reply cards sit at the top.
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
        session.bind(token: auth.session?.token)
    }
}

/// Glass circle and the orb. Personal palette. iPhone landscape stays one
/// column. iPad uses a larger circle. Reply cards pin to the top. A temporary
/// state line and Reset sit under the orb.
struct VoiceStage: View {
    @ObservedObject var session: VoiceSession
    /// Preview-only. Nil follows the real device.
    var prefersPadLayout: Bool? = nil
    /// Preview-only. When set, a tap walks the idle and recording looks.
    var onOrbTap: (() -> Void)? = nil

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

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
            .safeAreaInset(edge: .bottom, spacing: 16) {
                testingControls
                    .frame(maxWidth: .infinity)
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

    /// Temporary. Recording or Idle, in gray, and a button that drops the
    /// local file without sending it.
    private var testingControls: some View {
        VStack(spacing: 12) {
            Text(session.debugStateLine)
                .font(.subheadline)
                .lineLimit(1)
                .minimumScaleFactor(0.75)
                .foregroundStyle(YLTheme.muted(colorScheme))
                .frame(maxWidth: .infinity)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(
                    .ultraThinMaterial,
                    in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                )
            Button("Reset") {
                session.resetCall()
            }
            .buttonStyle(.bordered)
            .disabled(onOrbTap != nil || !session.micEnabled)
        }
        .padding(.horizontal, 24)
        .padding(.bottom, 8)
        .frame(maxWidth: 420)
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
            .accessibilityLabel(orbAccessibility)
            .accessibilityAddTraits(session.orbIsControl || onOrbTap != nil ? .isButton : [])
    }

    private var orbAccessibility: String {
        if onOrbTap != nil { return session.debugStateLine }
        return session.orbAccessibilityLabel
    }

    /// Idle is the working dots, frozen and with the color pulled out.
    /// Recording is those same dots, in the chat tint, moving.
    /// The breathing ring stays off this screen.
    private var orbGlass: some View {
        YLTintedOrb(state: .working, size: orbPoints)
            .saturation(session.recording ? 1 : 0)
            .colorMultiply(session.recording ? Color.white : Color(white: 0.55))
            .environment(\.accessibilityReduceMotion, session.recording ? reduceMotion : true)
            .frame(width: circlePoints, height: circlePoints)
            .ylGlassRounded(
                cornerRadius: circlePoints / 2,
                interactive: session.orbIsControl || onOrbTap != nil,
                clear: true
            )
    }
}

/// Tinted liquid glass card. Tap plays while the orb is gray. Swipe either
/// way dismisses it, the way a notification leaves.
private struct VoiceReplyCard: View {
    let reply: VoiceReply
    let canPlay: Bool
    let onPlay: () -> Void
    let onDismiss: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @State private var offset: CGFloat = 0

    var body: some View {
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
            .offset(x: offset)
            .contentShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
            .highPriorityGesture(drag)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(reply.summary)
            .accessibilityAddTraits(canPlay ? .isButton : [])
            .accessibilityHint(canPlay ? "Plays the spoken reply" : "Recording")
            .accessibilityAction(named: "Dismiss") {
                onDismiss()
            }
    }

    private var drag: some Gesture {
        DragGesture(minimumDistance: 0, coordinateSpace: .local)
            .onChanged { value in
                offset = value.translation.width
            }
            .onEnded { value in
                let dx = value.translation.width
                let dy = value.translation.height
                if abs(dx) < 12 && abs(dy) < 12 {
                    offset = 0
                    if canPlay { onPlay() }
                    return
                }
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

/// Tap the orb to switch Idle and Recording. No mic. A sample card shows
/// the glass reply while the orb is gray.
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
