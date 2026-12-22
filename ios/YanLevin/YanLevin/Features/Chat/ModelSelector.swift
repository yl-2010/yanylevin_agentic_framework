import SwiftUI

/// Names, levels and reset times as the bar, the tray and VoiceOver say them.
enum ModelWords {
    static func effort(_ key: String) -> String {
        key == "xhigh" ? "XHigh" : key.prefix(1).uppercased() + key.dropFirst()
    }

    /// Five levels share the row with Fast, so Medium is short there.
    static func shortEffort(_ key: String, of count: Int) -> String {
        key == "medium" && count > 3 ? "Med" : effort(key)
    }

    /// "Fable is out until 3:30 pm tomorrow". Models that return together share a line.
    static func limits(_ models: [AgentModelOption], now: Date = Date(), use24Hour: Bool = false) -> [String] {
        var order: [String] = [], names: [String: [String]] = [:]
        for model in models where model.isLimited(now: now) {
            let when = model.resetDate.map { back($0, use24Hour: use24Hour) } ?? ""
            if names[when] == nil { order.append(when) }
            names[when, default: []].append(model.name)
        }
        return order.map { when in
            let list = names[when] ?? []
            let subject = list.formatted(.list(type: .and).locale(Locale(identifier: "en_US")))
            let verb = list.count == 1 ? "is" : "are"
            return when.isEmpty ? "\(subject) \(verb) unavailable" : "\(subject) \(verb) out until \(when)"
        }
    }

    private static func back(_ date: Date, use24Hour: Bool) -> String {
        let c = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute], from: date)
        return NaturalWhen.format(
            date: String(format: "%04d-%02d-%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0),
            time: String(format: "%02d:%02d", c.hour ?? 0, c.minute ?? 0),
            use24Hour: use24Hour
        )
    }
}

/// The model button in the chat's top bar, and the glass tray that grows out of it.
/// Drawn over the navigation bar, centred on `anchor` (the bar's title slot).
///
/// Equatable, and it watches only `store`, so a streaming reply that redraws the
/// chat does not come through here.
struct ModelSelector: View, Equatable {
    @ObservedObject var store: AgentModelStore
    let palette: YLPalette
    /// The title slot, in window space.
    let anchor: CGRect
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var listOpen = false

    nonisolated static func == (a: ModelSelector, b: ModelSelector) -> Bool {
        a.store === b.store && a.palette == b.palette && a.anchor == b.anchor
    }

    var body: some View {
        GeometryReader { geo in
            if store.shown, let choice = store.choice, let option = store.option {
                let frame = geo.frame(in: .global)
                let middle = anchor.width > 0 ? anchor.midY - frame.minY : 22
                ModelBar(
                    store: store,
                    choice: choice,
                    option: option,
                    palette: palette,
                    width: geo.size.width,
                    asList: typeSize.isAccessibilitySize,
                    listOpen: $listOpen
                )
                .offset(y: middle - ModelBar.height / 2)
                .transition(.opacity)
            }
        }
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .sheet(isPresented: $listOpen) {
            ModelList(store: store, palette: palette)
        }
        .onChange(of: typeSize) { _, size in
            if size.isAccessibilitySize { store.trayOpen = false }
        }
    }
}

private struct ModelBar: View {
    static let height: CGFloat = 44
    @ObservedObject var store: AgentModelStore
    let choice: AgentModelChoice
    let option: AgentModelOption
    let palette: YLPalette
    let width: CGFloat
    /// Accessibility text sizes get the list instead of the tray.
    let asList: Bool
    @Binding var listOpen: Bool

    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var p: CGFloat = 0
    @State private var press: CGFloat = 0
    @State private var showTray = false
    @State private var barWidth: CGFloat = 200

    private var limits: [String] { ModelWords.limits(store.models, use24Hour: AppGroupStore.use24Hour) }

    /// Clear of the buttons on both sides of the bar.
    private var room: CGFloat { max(150, width - 2 * 68) }

    var body: some View {
        let limits = limits
        ZStack(alignment: .top) {
            ModelGlass(
                p: p,
                press: press,
                barWidth: barWidth,
                trayWidth: min(width - 32, 460),
                trayHeight: ModelTray.height(limits: limits.count)
            ) {
                ModelTray(store: store, choice: choice, palette: palette, limits: limits, shown: showTray)
                    .allowsHitTesting(showTray)
                    .accessibilityHidden(!showTray)
            }
            label
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { barWidth = $0 }
                .contentShape(Capsule())
                .gesture(tap)
                .accessibilityElement(children: .ignore)
                .accessibilityIdentifier("chat-model-button")
                .accessibilityLabel("Model")
                .accessibilityValue(spoken)
                .accessibilityAddTraits(.isButton)
                .accessibilityHint(store.trayOpen ? "Closes the model tray" : "Changes the model for this chat")
                .accessibilityAction { toggle() }
                .frame(maxWidth: room)
        }
        .frame(maxWidth: .infinity)
        .animation(reduceMotion ? nil : .snappy, value: barWidth)
        .accessibilityElement(children: .contain)
        .accessibilityAction(.escape) { store.trayOpen = false }
        .onChange(of: store.trayOpen) { _, open in move(open) }
        .onDisappear { store.trayOpen = false }
    }

    private var label: some View {
        HStack(spacing: 6) {
            ZStack {
                Text(option.fullName).id(choice.model).transition(swap)
            }
            .fontWeight(.semibold)
            .foregroundStyle(option.isLimited() ? YLTheme.muted(scheme) : YLTheme.fg(scheme))
            Text("·").foregroundStyle(YLTheme.muted(scheme))
            ZStack {
                Text(ModelWords.effort(choice.effort)).id(choice.effort).transition(swap)
            }
            .foregroundStyle(option.isLimited() ? YLTheme.muted(scheme) : YLTheme.fg(scheme))
            if choice.fast {
                Image(systemName: "bolt.fill")
                    .font(.system(size: 14, weight: .bold))
                    .foregroundStyle(YLTheme.chatSend(scheme, palette: palette))
                    .transition(reduceMotion ? .opacity : .scale(scale: 0.3).combined(with: .opacity))
            }
            Image(systemName: "chevron.down")
                .font(.system(size: 11, weight: .bold))
                .foregroundStyle(YLTheme.muted(scheme))
                .rotationEffect(.degrees(store.trayOpen ? 180 : 0))
                .padding(.leading, 1)
        }
        .font(.body)
        .lineLimit(1)
        .minimumScaleFactor(0.6)
        .opacity(store.loading ? 0.45 : 1)
        .padding(.horizontal, 18)
        .frame(height: Self.height)
        .animation(reduceMotion ? .easeOut(duration: 0.2) : .snappy, value: choice)
    }

    private var swap: AnyTransition {
        reduceMotion ? .opacity : AnyTransition(.blurReplace)
    }

    private var spoken: String {
        var parts = [option.fullName, ModelWords.effort(choice.effort)]
        if choice.fast { parts.append("Fast") }
        if option.isLimited() { parts += ModelWords.limits([option], use24Hour: AppGroupStore.use24Hour) }
        return parts.joined(separator: ", ")
    }

    private var tap: some Gesture {
        DragGesture(minimumDistance: 0)
            .onChanged { _ in
                guard press == 0, !reduceMotion else { return }
                withAnimation(.spring(response: 0.22, dampingFraction: 0.6)) { press = 1 }
            }
            .onEnded { value in
                withAnimation(.spring(response: 0.35, dampingFraction: 0.7)) { press = 0 }
                if abs(value.translation.width) < 40, abs(value.translation.height) < 60 { toggle() }
            }
    }

    private func toggle() {
        guard !store.loading else { return }
        YLHaptics.tap()
        // Five levels cannot fit across a phone at these sizes. A list can.
        if asList { listOpen = true } else { store.trayOpen.toggle() }
    }

    private func move(_ open: Bool) {
        if reduceMotion {
            withAnimation(.easeOut(duration: 0.2)) {
                p = open ? 1 : 0
                showTray = open
            }
            return
        }
        withAnimation(open ? .spring(response: 0.50, dampingFraction: 0.76) : .spring(response: 0.42, dampingFraction: 0.86)) {
            p = open ? 1 : 0
        }
        withAnimation(.easeOut(duration: open ? 0.26 : 0.13).delay(open ? 0.12 : 0)) { showTray = open }
    }
}

/// The button and its tray are two shapes in one glass container. Closed they are
/// the same capsule. Opening pulls the tray down out of it: the system melts them
/// into one piece until the neck lets go, and again on the way back. With Reduce
/// Motion, and before iOS 26, the tray fades in where it belongs.
private struct ModelGlass<Rows: View>: View, Animatable {
    var p: CGFloat
    var press: CGFloat
    var barWidth: CGFloat
    let trayWidth: CGFloat
    var trayHeight: CGFloat
    @ViewBuilder let rows: () -> Rows
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private static var trayTop: CGFloat { ModelBar.height + 10 }

    var animatableData: AnimatablePair<AnimatablePair<CGFloat, CGFloat>, AnimatablePair<CGFloat, CGFloat>> {
        get { .init(.init(p, press), .init(barWidth, trayHeight)) }
        set {
            (p, press) = (newValue.first.first, newValue.first.second)
            (barWidth, trayHeight) = (newValue.second.first, newValue.second.second)
        }
    }

    private var melts: Bool {
        if #available(iOS 26, *) { return !reduceMotion }
        return false
    }

    private func mix(_ a: CGFloat, _ b: CGFloat, _ t: CGFloat) -> CGFloat { a + (b - a) * t }

    var body: some View {
        let melts = melts
        let down = melts ? max(0, p) : 1                                    // bottom edge, free to overshoot
        let side = melts ? (p > 1 ? 1 + (p - 1) * 0.25 : max(0, p)) : 1     // sides barely overshoot
        let drop = melts ? (p > 1 ? p : max(0, (p - 0.22) / 0.78)) : 1      // top edge lets go late
        let g = press * 2
        let top = mix(0, Self.trayTop, drop)
        let bottom = mix(ModelBar.height, Self.trayTop + trayHeight, down)
        let size = CGSize(width: mix(barWidth, trayWidth, side), height: max(0, bottom - top))
        let shape = RoundedRectangle(cornerRadius: 36, style: .continuous)

        YLGlassEffectContainer(spacing: 9) {
            ZStack(alignment: .top) {
                Color.clear
                    .frame(width: barWidth + 2 * g, height: ModelBar.height + 2 * g)
                    .ylGlassRounded(cornerRadius: 36, interactive: false)
                    .offset(y: -g)
                if melts || p > 0 {
                    Color.clear
                        .frame(width: size.width, height: size.height)
                        .contentShape(shape)
                        .ylGlassRounded(cornerRadius: 36, interactive: false)
                        .opacity(melts ? 1 : p)
                        .offset(y: top)
                        .allowsHitTesting(p > 0.5)
                }
            }
            .frame(width: trayWidth, height: ModelBar.height, alignment: .top)
        }
        .overlay(alignment: .top) {
            rows()
                .frame(width: trayWidth, height: trayHeight)
                .mask(alignment: .bottom) { shape.frame(width: size.width, height: size.height) }
                .offset(y: bottom - trayHeight)
        }
    }
}

private struct ModelTray: View {
    @ObservedObject var store: AgentModelStore
    let choice: AgentModelChoice
    let palette: YLPalette
    let limits: [String]
    let shown: Bool
    @Environment(\.colorScheme) private var scheme
    @ScaledMetric(relativeTo: .body) private var modelSize: CGFloat = 17
    @ScaledMetric(relativeTo: .body) private var effortSize: CGFloat = 15

    private static let limitLine: CGFloat = 20
    static func height(limits: Int) -> CGFloat {
        130 + (limits == 0 ? 0 : CGFloat(limits) * limitLine + 6)
    }

    private var tint: Color {
        YLTheme.chatSend(scheme, palette: palette).opacity(scheme == .dark ? 0.96 : 0.9)
    }

    /// The send arrow's colour, unless a word in it would be too faint to read.
    private var onTint: Color {
        let glyph = UIColor(YLTheme.chatSendGlyph(scheme, palette: palette))
        let back = UIColor(YLTheme.chatSend(scheme, palette: palette)).luminance()
        let front = glyph.luminance()
        let ratio = (max(front, back) + 0.05) / (min(front, back) + 0.05)
        return ratio < 3 ? (front > back ? .black : .white) : Color(glyph)
    }

    private func look(_ size: CGFloat) -> ModelLensControl.Look {
        .init(size: size, tint: UIColor(tint), normal: UIColor(YLTheme.fg(scheme)), onTint: UIColor(onTint))
    }

    var body: some View {
        let models = store.models
        let efforts = store.option?.efforts ?? []
        VStack(spacing: 10) {
            ModelLensRow(
                label: "Model",
                content: .init(
                    titles: models.map(\.name),
                    index: models.firstIndex { $0.key == choice.model } ?? 0,
                    off: Set(models.indices.filter { models[$0].isLimited() }),
                    look: look(modelSize)
                ),
                shown: shown
            ) { store.pick(model: models[$0].key) }
            .frame(height: 48)
            // Room for the lifted lens at the last level, so it never bends Fast.
            HStack(spacing: 17) {
                ModelLensRow(
                    label: "Reasoning",
                    content: .init(
                        titles: efforts.map { ModelWords.shortEffort($0, of: efforts.count) },
                        index: efforts.firstIndex(of: choice.effort) ?? 0,
                        look: look(effortSize)
                    ),
                    shown: shown
                ) { store.pick(effort: efforts[$0]) }
                .frame(height: 48)
                if store.offersFast {
                    fast.opacity(shown ? 1 : 0)
                }
            }
            if !limits.isEmpty {
                VStack(spacing: 0) {
                    ForEach(limits, id: \.self) { line in
                        Text(line)
                            .font(.footnote)
                            .foregroundStyle(YLTheme.muted(scheme))
                            .lineLimit(1)
                            .minimumScaleFactor(0.7)
                            .frame(height: Self.limitLine)
                    }
                }
                .padding(.top, -4)
                .opacity(shown ? 1 : 0)
            }
        }
        .padding(12)
    }

    private var fast: some View {
        let has = store.option?.fast == true, on = choice.fast
        return Button {
            YLHaptics.tap()
            store.toggleFast()
        } label: {
            Image(systemName: has ? "bolt.fill" : "bolt.slash.fill")
                .font(.system(size: 18, weight: .semibold))
                .foregroundStyle(on ? onTint : has ? YLTheme.fg(scheme) : YLTheme.muted(scheme).opacity(0.6))
                .frame(width: 44, height: 44)
                .contentShape(Circle())
                // On, one piece of tinted glass. Off, the bolt sits straight on the tray.
                .background { if on { Color.clear.glassCircle(tint: tint).transition(.opacity) } }
        }
        .buttonStyle(.plain)
        .disabled(!has)
        .padding(2)
        .animation(.easeInOut(duration: 0.25), value: choice)
        .accessibilityLabel("Fast")
        .accessibilityValue(!has ? "Not available on \(store.option?.name ?? "this model")" : on ? "On" : "Off")
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

/// The same choices as a plain list, for the accessibility text sizes.
private struct ModelList: View {
    @ObservedObject var store: AgentModelStore
    let palette: YLPalette
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section("Model") {
                    ForEach(store.models) { model in
                        row(
                            model.fullName,
                            note: ModelWords.limits([model], use24Hour: AppGroupStore.use24Hour).first,
                            on: model.key == store.choice?.model
                        ) { store.pick(model: model.key) }
                        .disabled(model.isLimited())
                    }
                }
                Section("Reasoning") {
                    ForEach(store.option?.efforts ?? [], id: \.self) { effort in
                        row(ModelWords.effort(effort), on: effort == store.choice?.effort) { store.pick(effort: effort) }
                    }
                }
                if store.option?.fast == true {
                    Toggle("Fast", isOn: Binding(get: { store.choice?.fast == true }, set: { _ in store.toggleFast() }))
                }
            }
            .navigationTitle("Model")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
        .tint(YLTheme.chatSend(scheme, palette: palette))
    }

    private func row(_ title: String, note: String? = nil, on: Bool, pick: @escaping () -> Void) -> some View {
        Button(action: pick) {
            HStack {
                VStack(alignment: .leading) {
                    Text(title).foregroundStyle(note == nil ? YLTheme.fg(scheme) : YLTheme.muted(scheme))
                    if let note { Text(note).font(.footnote).foregroundStyle(YLTheme.muted(scheme)) }
                }
                Spacer()
                if on { Image(systemName: "checkmark").fontWeight(.semibold) }
            }
        }
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}
