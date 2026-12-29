import SwiftUI
import ThinkingOrbsKit

/// ThinkingOrbs dots. Chat leaves the defaults, so that bubble stays the tinted moving working cloud.
/// Voice picks a drawing through `VoiceOrbDrawing`. The Watch uses that same view.
/// `calm` is idle: the listening grid, slower and less wavy, in gray.
struct YLTintedOrb: View {
    var state: OrbState = .working
    /// Second drawing, same weight as `state`. Nil keeps a single cloud.
    var companion: OrbState? = nil
    let size: CGFloat
    var tinted: Bool = true
    var moving: Bool = true
    /// Idle only. Chat never sets this.
    var calm: Bool = false
    /// Fewer, larger dots for a small box.
    var compact: Bool = false
    /// Nil is the chat color.
    var tint: Color? = nil

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.ylPalette) private var palette
    @ObservedObject private var capture: VoiceCapture

    init(
        state: OrbState = .working,
        companion: OrbState? = nil,
        size: CGFloat,
        tinted: Bool = true,
        moving: Bool = true,
        calm: Bool = false,
        compact: Bool = false,
        tint: Color? = nil
    ) {
        self.state = state
        self.companion = companion
        self.size = size
        self.tinted = tinted
        self.moving = moving
        self.calm = calm
        self.compact = compact
        self.tint = tint
        _capture = ObservedObject(wrappedValue: VoiceCapture.shared)
    }

    /// The face-on ring. Voice does not ask for this. A leftover rest state stays frozen.
    private var resting: Bool {
        state == .breathing && companion == nil && !capture.wantsMic && !capture.isListening
    }

    var body: some View {
        let shown = resting
            ? (state: OrbState.breathing, companion: Optional<OrbState>.none, tinted: false, moving: false, calm: false)
            : (state: state, companion: companion, tinted: tinted, moving: moving, calm: calm)
        VoiceOrbDrawing(
            state: shown.state,
            companion: shown.companion,
            size: size,
            tinted: shown.tinted,
            moving: shown.moving,
            calm: shown.calm,
            tint: tint ?? YLTheme.chatSend(colorScheme, palette: palette),
            compact: compact
        )
    }
}
