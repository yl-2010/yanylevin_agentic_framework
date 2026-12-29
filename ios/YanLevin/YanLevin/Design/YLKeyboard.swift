import ObjectiveC
import SwiftUI
import UIKit

// MARK: - Keyboard reserved height (composer + lift)

private struct YLKeyboardReservedBottomKey: EnvironmentKey {
    static let defaultValue: CGFloat = 0
}

private struct YLKeyboardLiftKey: EnvironmentKey {
    static let defaultValue: CGFloat = 0
}

extension EnvironmentValues {
    /// Height reserved for `ylKeyboardAccessory` (composer bar + keyboard lift).
    var ylKeyboardReservedBottom: CGFloat {
        get { self[YLKeyboardReservedBottomKey.self] }
        set { self[YLKeyboardReservedBottomKey.self] = newValue }
    }

    /// How far the keyboard rises above its resting home-indicator inset. 0 when the keys are down.
    var ylKeyboardLift: CGFloat {
        get { self[YLKeyboardLiftKey.self] }
        set { self[YLKeyboardLiftKey.self] = newValue }
    }
}

// MARK: - Public API

/// SwiftUI `TextField` (especially `axis: .vertical`) keeps a UIKit editing
/// session while focused. Assigning the bound string to `""` updates SwiftUI
/// state, but the on-screen field can keep the old text — the usual failure
/// when queueing a chat turn with the keyboard still up.
enum YLComposerInput {
    @MainActor
    static func clearFocusedText() {
        guard let responder = firstResponderView() else { return }
        if clearText(in: responder) { return }
        var ancestor: UIView? = responder.superview
        while let view = ancestor {
            if clearText(in: view) { return }
            ancestor = view.superview
        }
        _ = clearTextInDescendants(of: responder)
    }

    /// Shift+Return. Insert at the caret and leave the field focused.
    /// An ignored Return is what moves focus out of a vertical `TextField`.
    @discardableResult
    static func insertNewlineAtCaret(preferring field: UIView? = nil) -> Bool {
        if let field, insertNewline(in: field) { return true }
        guard let responder = firstResponderView() else { return false }
        if insertNewline(in: responder) { return true }
        var ancestor: UIView? = responder.superview
        var hops = 0
        while let view = ancestor, hops < 8 {
            if insertNewline(in: view) { return true }
            ancestor = view.superview
            hops += 1
        }
        return false
    }

    private static func firstResponderView() -> UIView? {
        for scene in UIApplication.shared.connectedScenes {
            guard let windowScene = scene as? UIWindowScene else { continue }
            for window in windowScene.windows {
                if let found = findFirstResponder(in: window) { return found }
            }
        }
        return nil
    }

    private static func findFirstResponder(in view: UIView) -> UIView? {
        if view.isFirstResponder { return view }
        for sub in view.subviews {
            if let found = findFirstResponder(in: sub) { return found }
        }
        return nil
    }

    @discardableResult
    private static func insertNewline(in view: UIView) -> Bool {
        guard let input = view as? UIKeyInput else { return false }
        input.insertText("\n")
        return true
    }

    @discardableResult
    private static func clearText(in view: UIView) -> Bool {
        if let textView = view as? UITextView {
            guard !textView.text.isEmpty else { return true }
            textView.text = ""
            textView.delegate?.textViewDidChange?(textView)
            return true
        }
        if let field = view as? UITextField {
            guard !(field.text ?? "").isEmpty else { return true }
            field.text = ""
            field.sendActions(for: .editingChanged)
            return true
        }
        guard let input = view as? any UITextInput,
              let range = input.textRange(
                from: input.beginningOfDocument,
                to: input.endOfDocument
              )
        else { return false }
        guard !(input.text(in: range) ?? "").isEmpty else { return true }
        input.replace(range, withText: "")
        return true
    }

    @discardableResult
    private static func clearTextInDescendants(of view: UIView) -> Bool {
        for sub in view.subviews {
            if clearText(in: sub) || clearTextInDescendants(of: sub) { return true }
        }
        return false
    }
}

// MARK: - Hardware Return (Mac keyboard on iPad)

/// Hardware Return sends. Shift+Return inserts a newline.
/// The on-screen key still inserts a newline, because that path never arrives as a press.
extension View {
    func ylHardwareReturn(
        text: Binding<String>,
        onReturn: @escaping () -> Void
    ) -> some View {
        modifier(YLHardwareReturnModifier(text: text, onReturn: onReturn))
    }
}

private struct YLHardwareReturnModifier: ViewModifier {
    @Binding var text: String
    var onReturn: () -> Void
    /// Hardware Return just fired. If the field still grows a blank line, pull it.
    @State private var eatNewline = false
    /// Same key can hit both the press hook and `onKeyPress`. The second one bails.
    @State private var firing = false

    func body(content: Content) -> some View {
        content
            .onKeyPress(keys: [.return], phases: .down) { press in
                // Return confirming marked text stays with the IME.
                if YLHardwareReturnDispatch.passThroughReturn {
                    return .ignored
                }
                // Ignored Shift+Return submits the field and focus leaves it.
                if press.modifiers.contains(.shift) {
                    YLHardwareReturnDispatch.insertShiftNewline()
                    return .handled
                }
                fire()
                return .handled
            }
            .onChange(of: text) { _, new in
                guard eatNewline else { return }
                guard new == "\n" || new == "\r" || new == "\r\n" else { return }
                text = ""
                YLComposerInput.clearFocusedText()
            }
            .background {
                YLHardwareReturnAnchor { fire() }
            }
    }

    private func fire() {
        if firing { return }
        firing = true
        eatNewline = true
        onReturn()
        // Newline insertion, when it happens, is in this turn. A later Shift+Return must stick.
        DispatchQueue.main.async {
            firing = false
            eatNewline = false
        }
    }
}

private struct YLHardwareReturnAnchor: UIViewRepresentable {
    var onReturn: () -> Void

    func makeUIView(context: Context) -> YLHardwareReturnProbe {
        let view = YLHardwareReturnProbe()
        view.onReturn = onReturn
        return view
    }

    func updateUIView(_ uiView: YLHardwareReturnProbe, context: Context) {
        uiView.onReturn = onReturn
        uiView.attach()
    }

    static func dismantleUIView(_ uiView: YLHardwareReturnProbe, coordinator: ()) {
        uiView.releaseField()
    }
}

private final class YLHardwareReturnProbe: UIView {
    var onReturn: () -> Void = {}
    private weak var bound: UIView?

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        isAccessibilityElement = false
        backgroundColor = .clear
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        attach()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        attach()
    }

    func attach() {
        let limit = enclosingControllerRoot()
        var node: UIView? = superview
        var hops = 0
        while let current = node, hops < 20 {
            if let field = ylNearestInputField(in: current) {
                bind(field)
                return
            }
            if let limit, current === limit { return }
            node = current.superview
            hops += 1
        }
    }

    /// Accessory host root. Searching past it can grab a text view in the transcript.
    private func enclosingControllerRoot() -> UIView? {
        var responder: UIResponder? = self
        while let current = responder {
            if let controller = current as? UIViewController {
                return controller.view
            }
            responder = current.next
        }
        return nil
    }

    func releaseField() {
        guard let field = bound else { return }
        bound = nil
        let owner = objc_getAssociatedObject(field, &YLReturnAssoc.owner) as? YLHardwareReturnProbe
        guard owner == nil || owner === self else { return }
        field.ylHardwareReturn = nil
        objc_setAssociatedObject(field, &YLReturnAssoc.owner, nil, .OBJC_ASSOCIATION_ASSIGN)
    }

    private func bind(_ field: UIView) {
        if bound !== field {
            releaseField()
            bound = field
            YLHardwareReturnDispatch.install()
        }
        objc_setAssociatedObject(field, &YLReturnAssoc.owner, self, .OBJC_ASSOCIATION_ASSIGN)
        field.ylHardwareReturn = { [weak self] shift in
            guard let self, !shift else { return false }
            self.onReturn()
            return true
        }
    }

    deinit {
        releaseField()
    }
}

private func ylNearestInputField(in root: UIView) -> UIView? {
    if let textView = ylFind(UITextView.self, in: root, depth: 0) { return textView }
    return ylFind(UITextField.self, in: root, depth: 0)
}

private func ylFind<T: UIView>(_ type: T.Type, in view: UIView, depth: Int) -> T? {
    if depth > 24 { return nil }
    if let match = view as? T { return match }
    for sub in view.subviews {
        if let found = ylFind(type, in: sub, depth: depth + 1) { return found }
    }
    return nil
}

private enum YLReturnAssoc {
    static var handler: UInt8 = 0
    static var owner: UInt8 = 0
}

private final class YLReturnHandlerBox: NSObject {
    var handler: ((Bool) -> Bool)?
}

extension UIView {
    fileprivate var ylHardwareReturn: ((Bool) -> Bool)? {
        get { (objc_getAssociatedObject(self, &YLReturnAssoc.handler) as? YLReturnHandlerBox)?.handler }
        set {
            if let handler = newValue {
                let box = (objc_getAssociatedObject(self, &YLReturnAssoc.handler) as? YLReturnHandlerBox)
                    ?? YLReturnHandlerBox()
                box.handler = handler
                objc_setAssociatedObject(self, &YLReturnAssoc.handler, box, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
            } else {
                objc_setAssociatedObject(self, &YLReturnAssoc.handler, nil, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
            }
        }
    }
}

/// Sees the key in `sendEvent`, before the field inserts a newline.
/// On-screen Return never shows up here.
private enum YLHardwareReturnDispatch {
    static var installed = false
    /// Return while IME text is marked. `onKeyPress` must not send.
    static var passThroughReturn = false
    /// Shift+Return already inserted its newline this turn. The press hook and `onKeyPress` both see the key.
    static var insertedShiftNewline = false

    static func insertShiftNewline(into field: UIView? = nil) {
        if insertedShiftNewline { return }
        guard YLComposerInput.insertNewlineAtCaret(preferring: field) else { return }
        insertedShiftNewline = true
        DispatchQueue.main.async { insertedShiftNewline = false }
    }

    static func install() {
        guard !installed else { return }
        let cls: AnyClass = UIWindow.self
        let original = #selector(UIWindow.sendEvent(_:))
        let swizzled = #selector(UIWindow.yl_sendEvent(_:))
        guard let first = class_getInstanceMethod(cls, original),
              let second = class_getInstanceMethod(cls, swizzled) else { return }
        method_exchangeImplementations(first, second)
        installed = true
    }

    static func consume(_ event: UIEvent) -> Bool {
        guard let presses = event as? UIPressesEvent else { return false }
        let began = presses.allPresses.filter { $0.phase == .began }
        guard began.count == 1, let press = began.first, let key = press.key else { return false }
        guard ylIsHardwareReturn(key) else { return false }
        guard let field = focusedComposerField(), field.ylHardwareReturn != nil else { return false }
        let composing = (field as? UITextInput)?.markedTextRange != nil
        if composing {
            passThroughReturn = true
            DispatchQueue.main.async { passThroughReturn = false }
            return false
        }
        if key.modifierFlags.contains(.shift) {
            insertShiftNewline(into: field)
            return true
        }
        return field.ylHardwareReturn?(false) ?? false
    }

    private static func focusedComposerField() -> UIView? {
        for scene in UIApplication.shared.connectedScenes {
            guard let windowScene = scene as? UIWindowScene else { continue }
            for window in windowScene.windows {
                guard let responder = ylFindFirstResponder(in: window) else { continue }
                var node: UIView? = responder
                while let current = node {
                    if current.ylHardwareReturn != nil { return current }
                    node = current.superview
                }
            }
        }
        return nil
    }
}

private func ylIsHardwareReturn(_ key: UIKey) -> Bool {
    switch key.keyCode {
    case .keyboardReturnOrEnter, .keypadEnter:
        return true
    default:
        let chars = key.charactersIgnoringModifiers
        return chars == "\r" || chars == "\n"
    }
}

private func ylFindFirstResponder(in view: UIView) -> UIView? {
    if view.isFirstResponder { return view }
    for sub in view.subviews {
        if let found = ylFindFirstResponder(in: sub) { return found }
    }
    return nil
}

extension UIWindow {
    @objc func yl_sendEvent(_ event: UIEvent) {
        if YLHardwareReturnDispatch.consume(event) { return }
        yl_sendEvent(event)
    }
}

extension View {
    /// Pins `accessory` to the keyboard via UIKit `keyboardLayoutGuide`.
    /// Position is owned by Auto Layout (tracks interactive dismiss). The
    /// accessory must own `@FocusState` inside its tree (`YLHostedFocus`).
    /// With `isActive` false it takes no touches and VoiceOver skips it. Hiding the
    /// SwiftUI content alone leaves its text field in the way of what is below.
    func ylKeyboardAccessory<Accessory: View>(
        isActive: Bool = true,
        @ViewBuilder accessory: @escaping () -> Accessory
    ) -> some View {
        modifier(YLKeyboardAccessoryModifier(isActive: isActive, accessory: accessory, above: { EmptyView() }))
    }

    /// Same, plus `above`: a view riding directly on the accessory's top edge.
    /// It is hosted in its OWN hosting controller pinned to the bar with rigid
    /// Auto Layout (bottom == bar.top) — never inside the accessory's hosting
    /// controller, and never positioned from per-frame SwiftUI state. Both of
    /// those couplings wedged the main thread on focus (Fitness chips).
    func ylKeyboardAccessory<Accessory: View, Above: View>(
        @ViewBuilder accessory: @escaping () -> Accessory,
        @ViewBuilder above: @escaping () -> Above
    ) -> some View {
        modifier(YLKeyboardAccessoryModifier(accessory: accessory, above: above))
    }
}

// MARK: - Leftover keyboard inset

/// When an iPad turns to portrait with the keys up, iPadOS takes the keyboard away.
/// The end frame it gives is the bottom of the landscape screen, which is well above
/// the bottom in portrait. SwiftUI keeps the rest free until the keyboard shows again.
/// This says when to ignore that.
@MainActor @Observable
final class YLLeftoverKeyboard {
    static let shared = YLLeftoverKeyboard()
    private(set) var isLeft = false
    /// The small keyboard that hovers over the page. SwiftUI keeps room for it at the
    /// bottom as for a docked one.
    private(set) var isFloating = false

    private init() {
        let center = NotificationCenter.default
        for name in [UIResponder.keyboardWillHideNotification, UIResponder.keyboardDidHideNotification] {
            center.addObserver(self, selector: #selector(hide), name: name, object: nil)
        }
        center.addObserver(self, selector: #selector(show), name: UIResponder.keyboardWillShowNotification, object: nil)
        center.addObserver(self, selector: #selector(move), name: UIResponder.keyboardWillChangeFrameNotification, object: nil)
    }

    @objc private func move(_ note: Notification) {
        guard let end = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect, end.width > 1 else { return }
        let next = end.width < (note.object as? UIScreen ?? .main).bounds.width - 1
        if next != isFloating { isFloating = next }
    }

    @objc private func hide(_ note: Notification) {
        guard let end = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect else { return }
        set(end.minY < (note.object as? UIScreen ?? .main).bounds.maxY - 1, note)
    }

    @objc private func show(_ note: Notification) { set(false, note) }

    private func set(_ next: Bool, _ note: Notification) {
        guard next != isLeft else { return }
        let duration = note.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double ?? 0
        withAnimation(duration > 0.01 ? .easeOut(duration: duration) : nil) { isLeft = next }
        guard next else { return }
        // Once the turn is over.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
            for scene in UIApplication.shared.connectedScenes {
                (scene as? UIWindowScene)?.windows.forEach(Self.pullBack)
            }
        }
    }

    /// The room under a list shrank with the keyboard. A list that was at its end is
    /// now past it, and UIKit leaves it there until the next touch.
    private static func pullBack(in view: UIView) {
        if let list = view as? UIScrollView, !list.isTracking, !list.isDecelerating {
            let inset = list.adjustedContentInset
            let end = max(-inset.top, list.contentSize.height + inset.bottom - list.bounds.height)
            if list.contentOffset.y > end + 1 {
                list.setContentOffset(CGPoint(x: list.contentOffset.x, y: end), animated: true)
            }
        }
        view.subviews.forEach(pullBack)
    }
}

private struct YLLeftoverKeyboardModifier: ViewModifier {
    func body(content: Content) -> some View {
        content.ignoresSafeArea(YLLeftoverKeyboard.shared.isLeft ? .keyboard : [], edges: .bottom)
    }
}

extension View {
    /// For the root of each hosting view that a keyboard can shrink. `ylKeyboardAccessory` has it.
    func ylIgnoresLeftoverKeyboard() -> some View { modifier(YLLeftoverKeyboardModifier()) }
}

// MARK: - Modifier

private struct YLKeyboardAccessoryModifier: ViewModifier {
    private let isActive: Bool
    private let accessoryBuilder: () -> AnyView
    /// nil when `Above == EmptyView` (Chat's single-argument call) — the
    /// representable and chrome then skip every above-host code path, so that
    /// configuration is behaviorally identical to the original modifier.
    private let aboveBuilder: (() -> AnyView)?
    @State private var reservedBottom: CGFloat = 0
    @State private var keyboardLift: CGFloat = 0

    init<Accessory: View, Above: View>(
        isActive: Bool = true,
        @ViewBuilder accessory: @escaping () -> Accessory,
        @ViewBuilder above: @escaping () -> Above
    ) {
        self.isActive = isActive
        accessoryBuilder = { AnyView(accessory()) }
        aboveBuilder = Above.self == EmptyView.self ? nil : { AnyView(above()) }
    }

    func body(content: Content) -> some View {
        // No fill here — parent `.ylPageBackground()` (or tab wash) must show
        // through so floating glass controls aren't sitting on a second slab.
        ZStack(alignment: .bottom) {
            content
                .safeAreaPadding(.bottom, reservedBottom)
                // The padding can be more than the room above landscape keys, and would
                // push the whole page out of place.
                .frame(minHeight: 0, maxHeight: .infinity, alignment: .top)
                .ignoresSafeArea(.keyboard, edges: .bottom)
                .zIndex(0)

            YLKeyboardAccessoryRepresentable(
                isActive: isActive,
                accessory: accessoryBuilder,
                above: aboveBuilder,
                onReservedBottomChange: { next, lift in
                    if abs(next - reservedBottom) > 1 {
                        reservedBottom = next
                    }
                    if abs(lift - keyboardLift) > 1 {
                        keyboardLift = lift
                    }
                }
            )
            // Keep the composer (and Liquid Glass finger warp) above the
            // scroll/page slab so stretch isn't clipped under a solid block.
            .zIndex(1_000)
        }
        .ylIgnoresLeftoverKeyboard()
        .environment(\.ylKeyboardReservedBottom, reservedBottom)
        .environment(\.ylKeyboardLift, keyboardLift)
    }
}

// MARK: - Size reporting (ground truth for multi-line TextField)

private struct AccessoryHeightKey: PreferenceKey {
    static var defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = max(value, nextValue())
    }
}

/// Reports the laid-out SwiftUI height so UIKit can match it. Without this, a
/// vertical `TextField` + `fixedSize` draws taller than the host and spills
/// under the keyboard once it passes ~3–4 lines.
struct SizeReportingAccessory: View {
    var onHeight: (CGFloat) -> Void
    var content: AnyView

    var body: some View {
        content
            .fixedSize(horizontal: false, vertical: true)
            .background {
                GeometryReader { geo in
                    Color.clear.preference(key: AccessoryHeightKey.self, value: geo.size.height)
                }
            }
            .onPreferenceChange(AccessoryHeightKey.self, perform: onHeight)
    }
}

// MARK: - Representable

private struct YLKeyboardAccessoryRepresentable: UIViewRepresentable {
    var isActive: Bool
    var accessory: () -> AnyView
    var above: (() -> AnyView)?
    var onReservedBottomChange: (CGFloat, CGFloat) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onReservedBottomChange: onReservedBottomChange)
    }

    func makeUIView(context: Context) -> YLKeyboardAccessoryChrome {
        let chrome = YLKeyboardAccessoryChrome()
        chrome.isOpaque = false
        chrome.backgroundColor = .clear
        chrome.clipsToBounds = false
        chrome.layer.masksToBounds = false

        let host = UIHostingController(rootView: sizedRoot(chrome: chrome))
        host.view.isOpaque = false
        host.view.backgroundColor = .clear
        host.view.clipsToBounds = false
        host.view.layer.masksToBounds = false
        host.safeAreaRegions = []
        // Still enable intrinsic updates as a fallback; explicit height comes
        // from SizeReportingAccessory → applyContentHeight.
        host.sizingOptions = .intrinsicContentSize
        context.coordinator.host = host
        chrome.install(host: host)
        chrome.isActive = isActive

        if let above {
            // Own hosting controller pinned above the bar — its SwiftUI layout
            // can never dirty the focused field's tree, and its position is
            // owned by Auto Layout (no per-frame SwiftUI state).
            let aboveHost = UIHostingController(rootView: above())
            aboveHost.view.isOpaque = false
            aboveHost.view.backgroundColor = .clear
            aboveHost.view.clipsToBounds = false
            aboveHost.view.layer.masksToBounds = false
            aboveHost.safeAreaRegions = []
            aboveHost.sizingOptions = .intrinsicContentSize
            context.coordinator.aboveHost = aboveHost
            chrome.installAbove(host: aboveHost)
        }

        chrome.onReservedBottomChange = { [weak coordinator = context.coordinator] reserved, lift in
            coordinator?.onReservedBottomChange(reserved, lift)
        }
        return chrome
    }

    func updateUIView(_ uiView: YLKeyboardAccessoryChrome, context: Context) {
        context.coordinator.onReservedBottomChange = onReservedBottomChange
        uiView.onReservedBottomChange = { [weak coordinator = context.coordinator] reserved, lift in
            coordinator?.onReservedBottomChange(reserved, lift)
        }
        uiView.isActive = isActive
        context.coordinator.host?.rootView = sizedRoot(chrome: uiView)
        // UIHostingController can re-enable clipping when the root view updates.
        if let bar = context.coordinator.host?.view {
            bar.clipsToBounds = false
            bar.layer.masksToBounds = false
        }
        if let above, let aboveHost = context.coordinator.aboveHost {
            aboveHost.rootView = above()
            aboveHost.view.clipsToBounds = false
            aboveHost.view.layer.masksToBounds = false
        }
        uiView.clipsToBounds = false
        uiView.layer.masksToBounds = false
    }

    func sizeThatFits(
        _ proposal: ProposedViewSize,
        uiView: YLKeyboardAccessoryChrome,
        context: Context
    ) -> CGSize? {
        let width = proposal.width ?? UIScreen.main.bounds.width
        // Fill the ZStack so keyboardLayoutGuide shares screen coordinates and
        // hit-testing can reach a bar that floats above the keyboard. Never
        // invent a taller-than-parent size — that extends under the tab bar.
        if let h = proposal.height, h.isFinite, h > 1 {
            return CGSize(width: width, height: h)
        }
        let fallback = uiView.bounds.height
        return CGSize(width: width, height: fallback > 1 ? fallback : 1)
    }

    private func sizedRoot(chrome: YLKeyboardAccessoryChrome) -> SizeReportingAccessory {
        SizeReportingAccessory(
            onHeight: { [weak chrome] height in
                chrome?.applyContentHeight(height)
            },
            content: accessory()
        )
    }

    final class Coordinator {
        var onReservedBottomChange: (CGFloat, CGFloat) -> Void
        var host: UIHostingController<SizeReportingAccessory>?
        var aboveHost: UIHostingController<AnyView>?

        init(onReservedBottomChange: @escaping (CGFloat, CGFloat) -> Void) {
            self.onReservedBottomChange = onReservedBottomChange
        }
    }
}

// MARK: - Chrome (UIKit pin)

/// Pins the hosted accessory bottom to `keyboardLayoutGuide.top` — this is what
/// makes interactive dismiss track the finger. SwiftUI never owns vertical motion.
final class YLKeyboardAccessoryChrome: UIView {
    var onReservedBottomChange: ((CGFloat, CGFloat) -> Void)?
    var isActive = true {
        didSet {
            isUserInteractionEnabled = isActive
            accessibilityElementsHidden = !isActive
            // The one that covered this one took its place there.
            if isActive, !oldValue, window != nil { YLKeyboardScrub.register(self) }
        }
    }

    private var host: UIHostingController<SizeReportingAccessory>?
    private var aboveHost: UIHostingController<AnyView>?
    private var aboveConstraints: [NSLayoutConstraint] = []
    private var widthConstraints: [NSLayoutConstraint] = []
    private var verticalConstraints: [NSLayoutConstraint] = []
    private var heightConstraint: NSLayoutConstraint?
    private var keyboardPin: NSLayoutConstraint?
    private var restEqual: NSLayoutConstraint?
    private var restFloor: NSLayoutConstraint?
    /// Landscape-only: keeps the bar above the real keyboard when
    /// `keyboardLayoutGuide` stays at rest. Inactive in portrait.
    private var landscapeKeyboardFloor: NSLayoutConstraint?
    private var tokens: [NSObjectProtocol] = []
    private var displayLink: CADisplayLink?
    private var foregroundDisplayLink: CADisplayLink?
    private var foregroundRepinUntil: TimeInterval = 0
    private weak var cachedTabBar: UIView?
    private var restGap: CGFloat = 0
    private var restingGap: CGFloat = 0
    private var notificationCoverage: CGFloat = 0
    private var lastReserved: CGFloat = -1
    private var contentHeight: CGFloat = 56
    private var isScrubbing = false
    private var scrubLift: CGFloat = 0
    private var scrubProgress: CGFloat = 0
    private var scrubReservedFull: CGFloat = 0
    private var scrubReservedRest: CGFloat = 0
    private var lastKeyboardScreenFrame: CGRect = .zero
    /// Last orientation the vertical pins were built for. Rotation rebuilds them.
    private var lastInstalledLandscape: Bool?

    override init(frame: CGRect) {
        super.init(frame: frame)
        isOpaque = false
        backgroundColor = .clear
        clipsToBounds = false
        layer.masksToBounds = false
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    deinit {
        displayLink?.invalidate()
        foregroundDisplayLink?.invalidate()
        tokens.forEach(NotificationCenter.default.removeObserver)
        detachHost()
    }

    func install(host: UIHostingController<SizeReportingAccessory>) {
        detachHost()
        self.host?.view.removeFromSuperview()
        self.host = host

        let bar = host.view!
        bar.translatesAutoresizingMaskIntoConstraints = false
        bar.isOpaque = false
        bar.backgroundColor = .clear
        // Must stay unclipped: interactive Liquid Glass on attach/send/field
        // stretches outside the control bounds. Height is owned by
        // SizeReportingAccessory → applyContentHeight (no paint spill needed).
        bar.clipsToBounds = false
        bar.layer.masksToBounds = false
        // Keep glass warp above sibling scroll content / page fill.
        bar.layer.zPosition = 1_000
        bar.setContentHuggingPriority(.required, for: .vertical)
        bar.setContentCompressionResistancePriority(.required, for: .vertical)
        addSubview(bar)

        NSLayoutConstraint.deactivate(widthConstraints)
        widthConstraints = [
            bar.leadingAnchor.constraint(equalTo: leadingAnchor),
            bar.trailingAnchor.constraint(equalTo: trailingAnchor),
        ]
        NSLayoutConstraint.activate(widthConstraints)

        let height = bar.heightAnchor.constraint(equalToConstant: contentHeight)
        height.priority = .required
        heightConstraint = height
        height.isActive = true

        attachHostIfPossible()
        installVerticalConstraints()
        publishReserved(animated: false, duration: 0)
    }

    /// Pins `host` directly above the bar: bottom == bar.top, full width.
    /// Rigid Auto Layout — it rides the keyboard exactly like the bar, with
    /// no SwiftUI state feeding its position (that coupling wedged focus).
    func installAbove(host: UIHostingController<AnyView>) {
        aboveHost?.willMove(toParent: nil)
        aboveHost?.removeFromParent()
        aboveHost?.view.removeFromSuperview()
        aboveHost = host
        guard let bar = self.host?.view, let float = host.view else { return }

        float.translatesAutoresizingMaskIntoConstraints = false
        float.isOpaque = false
        float.backgroundColor = .clear
        float.clipsToBounds = false
        float.layer.masksToBounds = false
        // Purely visual (chips) — never intercept touches meant for content.
        float.isUserInteractionEnabled = false
        // Paint above the bar so overlap during insert transitions reads right.
        float.layer.zPosition = 1_001
        addSubview(float)

        NSLayoutConstraint.deactivate(aboveConstraints)
        aboveConstraints = [
            float.leadingAnchor.constraint(equalTo: leadingAnchor),
            float.trailingAnchor.constraint(equalTo: trailingAnchor),
            float.bottomAnchor.constraint(equalTo: bar.topAnchor),
        ]
        NSLayoutConstraint.activate(aboveConstraints)
        attachHostIfPossible()
    }

    /// Called from SwiftUI when the composer’s laid-out height changes.
    func applyContentHeight(_ height: CGFloat) {
        let next = max(height.rounded(.up), 56)
        guard abs(contentHeight - next) > 0.5 else { return }
        contentHeight = next
        if let heightConstraint, abs(heightConstraint.constant - next) > 0.5 {
            heightConstraint.constant = next
        }
        keyboardLayoutGuide.keyboardDismissPadding = next
        // Keep reserved padding in sync so scroll content clears the taller bar.
        publishReserved(animated: false, duration: 0)
        setNeedsLayout()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        attachHostIfPossible()
        installNotifications()
        captureRestingIfNeeded()
        if window != nil {
            YLKeyboardScrub.register(self)
            scheduleForegroundRepin()
        } else {
            YLKeyboardScrub.unregister(self)
            foregroundDisplayLink?.invalidate()
            foregroundDisplayLink = nil
            cachedTabBar = nil
            installVerticalConstraints()
            publishReserved(animated: false, duration: 0)
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        keyboardLayoutGuide.keyboardDismissPadding = max(contentHeight, 56)
        captureRestingIfNeeded()
        updateRestGap()
        if isScrubbing {
            publishReserved(animated: false, duration: 0)
            return
        }
        let landscape = isLandscapeInterface
        if lastInstalledLandscape != landscape {
            installVerticalConstraints()
            publishReserved(animated: false, duration: 0)
            return
        }
        syncLandscapeKeyboardFloor()
        let barH = max(contentHeight, heightConstraint?.constant ?? 0, 56)
        let lift = keyboardLift()
        let pinGap = keyboardPinGap(lift: lift)
        let next = barH + lift - pinGap
        guard abs(next - lastReserved) > 1 else { return }
        publishReserved(animated: false, duration: 0)
    }

    override func safeAreaInsetsDidChange() {
        super.safeAreaInsetsDidChange()
        installVerticalConstraints()
        publishReserved(animated: false, duration: 0)
    }

    /// Bar often sits above this view’s bottom (over the keyboard). Accept hits
    /// anywhere on the bar, not only inside the chrome’s layout bounds.
    override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
        guard isActive, let bar = host?.view else { return false }
        return bar.point(inside: convert(point, to: bar), with: event)
    }

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard isActive, let bar = host?.view else { return nil }
        return bar.hitTest(convert(point, to: bar), with: event)
    }

    private func detachHost() {
        host?.willMove(toParent: nil)
        host?.removeFromParent()
        aboveHost?.willMove(toParent: nil)
        aboveHost?.removeFromParent()
    }

    private func attachHostIfPossible() {
        var responder: UIResponder? = self
        while let current = responder {
            if let vc = current as? UIViewController {
                for child in [host as UIViewController?, aboveHost].compactMap({ $0 })
                where child.parent == nil {
                    vc.addChild(child)
                    child.didMove(toParent: vc)
                }
                return
            }
            responder = current.next
        }
    }

    private func installVerticalConstraints() {
        NSLayoutConstraint.deactivate(verticalConstraints)
        verticalConstraints = []
        restEqual = nil
        restFloor = nil
        keyboardPin = nil
        landscapeKeyboardFloor?.isActive = false
        landscapeKeyboardFloor = nil
        guard let bar = host?.view else { return }

        let landscape = isLandscapeInterface
        lastInstalledLandscape = landscape
        // Portrait keeps the safe-area rest so the bar sits above the home
        // indicator. Landscape with this on is the case where the guide
        // never leaves rest and the keys cover the composer.
        keyboardLayoutGuide.usesBottomSafeArea = !landscape
        keyboardLayoutGuide.followsUndockedKeyboard = landscape

        // High, not required: a stale guide (lock-screen Control, passcode
        // keyboard) can sit at the screen bottom. The rest floor below keeps
        // the composer above the tab bar in that case.
        let toKeyboard = bar.bottomAnchor.constraint(
            equalTo: keyboardLayoutGuide.topAnchor,
            constant: 0
        )
        toKeyboard.priority = .defaultHigh
        keyboardPin = toKeyboard

        let gap = measuredRestGap()
        restGap = gap

        let toRest = bar.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -gap)
        toRest.priority = .defaultLow
        restEqual = toRest

        let floorChrome = bar.bottomAnchor.constraint(lessThanOrEqualTo: bottomAnchor)
        floorChrome.priority = .required

        let floorRest = bar.bottomAnchor.constraint(
            lessThanOrEqualTo: bottomAnchor,
            constant: -gap
        )
        floorRest.priority = .required
        restFloor = floorRest

        var next: [NSLayoutConstraint] = [toKeyboard, toRest, floorChrome, floorRest]
        if let tabBar = visibleTabBar(), Self.shareSuperviewHierarchy(bar, tabBar) {
            let floorTab = bar.bottomAnchor.constraint(
                lessThanOrEqualTo: tabBar.topAnchor,
                constant: -8
            )
            floorTab.priority = .required
            next.append(floorTab)
        }
        verticalConstraints = next
        NSLayoutConstraint.activate(verticalConstraints)
        syncLandscapeKeyboardFloor()
    }

    private var isLandscapeInterface: Bool {
        let size = window?.bounds.size ?? bounds.size
        return size.width > size.height + 1
    }

    /// Portrait nestles 10pt into the guide (autocomplete gap). Landscape
    /// stays flush above the keys so that inset cannot bury the field.
    private func keyboardPinGap(lift: CGFloat) -> CGFloat {
        guard lift > 0.5 else { return 0 }
        return isLandscapeInterface ? 0 : -10
    }

    /// How far the keyboard overlaps this chrome, in chrome-local points.
    /// 0 when the keys are down or the window is portrait.
    private func landscapeKeyboardOverlap() -> CGFloat {
        guard isLandscapeInterface, let window, bounds.height > 1 else { return 0 }
        let coverage = landscapeKeyboardCoverage()
        // Home indicator is ~21–34pt. A real keyboard (or iPad shortcuts
        // bar) is taller. Do not lift the rest position.
        guard coverage > 40 else { return 0 }
        let keyboardTop = window.bounds.maxY - coverage
        let chromeBottom = convert(CGPoint(x: 0, y: bounds.maxY), to: window).y
        return max(0, chromeBottom - keyboardTop)
    }

    /// Keyboard height covering the window, preferring the scene's screen
    /// coordinate space. Portrait `notificationCoverage` is left alone.
    private func landscapeKeyboardCoverage() -> CGFloat {
        guard let window else { return 0 }
        let guideCoverage = guideCoverage(in: window)
        var notified: CGFloat = 0
        if lastKeyboardScreenFrame.height > 1 {
            let frame: CGRect
            if let screen = window.windowScene?.screen {
                frame = window.convert(lastKeyboardScreenFrame, from: screen.coordinateSpace)
            } else {
                frame = window.convert(lastKeyboardScreenFrame, from: nil)
            }
            if frame.minY < window.bounds.maxY - 0.5 {
                notified = max(0, window.bounds.maxY - frame.minY)
            }
        }
        return max(guideCoverage, notified, notificationCoverage)
    }

    /// Required floor so a stale `keyboardLayoutGuide` cannot leave the bar
    /// in the keys. No-op in portrait (constraint off).
    private func syncLandscapeKeyboardFloor() {
        guard let bar = host?.view else { return }
        let landscape = isLandscapeInterface
        keyboardLayoutGuide.usesBottomSafeArea = !landscape
        keyboardLayoutGuide.followsUndockedKeyboard = landscape
        keyboardPin?.isActive = window.map { !guideIsStale(in: $0) } ?? true
        if !landscape {
            landscapeKeyboardFloor?.isActive = false
            return
        }
        let overlap = landscapeKeyboardOverlap()
        let nextConstant = -overlap
        if let floor = landscapeKeyboardFloor, floor.isActive,
           abs(floor.constant - nextConstant) <= 0.5
        {
            return
        }
        if landscapeKeyboardFloor == nil {
            let floor = bar.bottomAnchor.constraint(
                lessThanOrEqualTo: bottomAnchor,
                constant: nextConstant
            )
            floor.priority = .required
            floor.identifier = "yl.landscapeKeyboardFloor"
            landscapeKeyboardFloor = floor
        }
        landscapeKeyboardFloor?.constant = nextConstant
        landscapeKeyboardFloor?.isActive = true
    }

    /// Distance the chrome extends below where the composer should rest
    /// (tab-bar top, or a guessed tab bar + home indicator on first layout).
    private func measuredRestGap() -> CGFloat {
        guard let window, bounds.height > 1 else {
            return traitCollection.userInterfaceIdiom == .pad ? CGFloat(0) : 49
        }
        let chromeBottom = convert(CGPoint(x: 0, y: bounds.maxY), to: window).y
        let limitY: CGFloat
        if let tabBar = cachedTabBar, tabBar.window === window, !tabBar.isHidden, tabBar.bounds.height > 8 {
            let top = tabBar.convert(CGPoint(x: 0, y: 0), to: window).y
            limitY = top - 8
        } else if let tab = nearestTabBarController() {
            let bar = tab.tabBar
            if bar.window === window, !bar.isHidden, bar.bounds.height > 8 {
                cachedTabBar = bar
                let top = bar.convert(CGPoint(x: 0, y: 0), to: window).y
                limitY = top - 8
            } else {
                let inset = tab.view.safeAreaInsets.bottom
                if inset > window.safeAreaInsets.bottom + 8 {
                    limitY = window.bounds.maxY - inset
                } else {
                    let guessed: CGFloat = traitCollection.userInterfaceIdiom == .pad ? 0 : 49
                    limitY = window.bounds.maxY - window.safeAreaInsets.bottom - guessed
                }
            }
        } else {
            let guessed: CGFloat = traitCollection.userInterfaceIdiom == .pad ? 0 : 49
            limitY = window.bounds.maxY - window.safeAreaInsets.bottom - guessed
        }
        return max(0, chromeBottom - limitY)
    }

    private func updateRestGap() {
        let gap = measuredRestGap()
        guard abs(gap - restGap) > 0.5 else { return }
        restGap = gap
        restFloor?.constant = -gap
        restEqual?.constant = -gap
    }

    /// Same-window is not enough. SwiftUI hosts the composer and the tab bar
    /// in different UIKit trees; pinning across them throws and kills launch.
    private static func shareSuperviewHierarchy(_ a: UIView, _ b: UIView) -> Bool {
        var seen = Set<ObjectIdentifier>()
        var view: UIView? = a
        while let current = view {
            seen.insert(ObjectIdentifier(current))
            view = current.superview
        }
        view = b
        while let current = view {
            if seen.contains(ObjectIdentifier(current)) { return true }
            view = current.superview
        }
        return false
    }

    /// Only ever returns a tab bar in the SAME window as this chrome.
    /// Constraining against a bar in another window/scene (Lock Screen
    /// Control chat, mid-transition detach) throws "no common ancestor"
    /// and kills the app.
    private func visibleTabBar() -> UIView? {
        guard let window else {
            cachedTabBar = nil
            return nil
        }
        if let cached = cachedTabBar, cached.window === window, !cached.isHidden, cached.bounds.height > 8 {
            return cached
        }
        cachedTabBar = nil
        if let tab = nearestTabBarController() {
            let bar = tab.tabBar
            if bar.window === window, !bar.isHidden, bar.alpha > 0.01, bar.bounds.height > 8 {
                cachedTabBar = bar
                return bar
            }
        }
        if let found = findTabBar(in: window) {
            cachedTabBar = found
            return found
        }
        return nil
    }

    private func findTabBar(in view: UIView) -> UITabBar? {
        if let bar = view as? UITabBar, bar.window != nil, !bar.isHidden, bar.bounds.height > 8 {
            return bar
        }
        for sub in view.subviews {
            if let found = findTabBar(in: sub) { return found }
        }
        return nil
    }

    /// Bottom of the tab content safe area (above the tab bar). Nil on iPad
    /// sidebar layouts or before the UIKit tab controller is in the window.
    private func nearestTabBarController() -> UITabBarController? {
        var responder: UIResponder? = self
        while let current = responder {
            if let tab = current as? UITabBarController { return tab }
            if let vc = current as? UIViewController, let tab = vc.tabBarController {
                return tab
            }
            responder = current.next
        }
        guard let root = window?.rootViewController else { return nil }
        return findTabBarController(from: root)
    }

    private func findTabBarController(from vc: UIViewController) -> UITabBarController? {
        if let tab = vc as? UITabBarController { return tab }
        if let tab = vc.tabBarController { return tab }
        if let presented = vc.presentedViewController,
           let tab = findTabBarController(from: presented)
        {
            return tab
        }
        for child in vc.children {
            if let tab = findTabBarController(from: child) { return tab }
        }
        return nil
    }

    /// Re-pin through the lock-screen unlock animation. Tab bar and safe area
    /// often arrive a beat late; a single delayed pass is not enough.
    private func scheduleForegroundRepin() {
        cachedTabBar = nil
        installVerticalConstraints()
        updateRestGap()
        publishReserved(animated: false, duration: 0)
        foregroundRepinUntil = ProcessInfo.processInfo.systemUptime + 1.25
        if foregroundDisplayLink == nil {
            let link = CADisplayLink(target: self, selector: #selector(foregroundTick))
            link.add(to: .main, forMode: .common)
            foregroundDisplayLink = link
        }
    }

    @objc private func foregroundTick() {
        if cachedTabBar == nil {
            _ = visibleTabBar()
            if cachedTabBar != nil {
                installVerticalConstraints()
            }
        }
        updateRestGap()
        setNeedsLayout()
        publishReserved(animated: false, duration: 0)
        if ProcessInfo.processInfo.systemUptime >= foregroundRepinUntil {
            foregroundDisplayLink?.invalidate()
            foregroundDisplayLink = nil
        }
    }

    private func installNotifications() {
        tokens.forEach(NotificationCenter.default.removeObserver)
        tokens = []
        let center = NotificationCenter.default
        for name in [
            UIResponder.keyboardWillChangeFrameNotification,
            UIResponder.keyboardDidChangeFrameNotification,
            UIResponder.keyboardWillHideNotification,
            UIResponder.keyboardDidHideNotification,
            UIScene.didActivateNotification,
            UIApplication.willEnterForegroundNotification,
            UIApplication.didBecomeActiveNotification,
        ] as [Notification.Name] {
            tokens.append(
                center.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                    self?.handle(note)
                }
            )
        }
    }

    private func handle(_ notification: Notification) {
        if isScrubbing { return }
        switch notification.name {
        case UIResponder.keyboardWillHideNotification, UIResponder.keyboardDidHideNotification:
            notificationCoverage = 0
            lastKeyboardScreenFrame = .zero
            stopDisplayLink()
            captureRestingIfNeeded()
            installVerticalConstraints()
        case UIScene.didActivateNotification,
             UIApplication.willEnterForegroundNotification,
             UIApplication.didBecomeActiveNotification:
            notificationCoverage = 0
            stopDisplayLink()
            captureRestingIfNeeded()
            scheduleForegroundRepin()
            return
        default:
            updateNotificationCoverage(from: notification)
            if notificationCoverage < 0.5 {
                captureRestingIfNeeded()
                stopDisplayLink()
            } else {
                startDisplayLink()
            }
        }
        syncLandscapeKeyboardFloor()
        let duration = (notification.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double) ?? 0
        publishReserved(animated: duration > 0.01, duration: duration)
    }

    private func startDisplayLink() {
        guard displayLink == nil else { return }
        let link = CADisplayLink(target: self, selector: #selector(tick))
        link.add(to: .main, forMode: .common)
        displayLink = link
    }

    private func stopDisplayLink() {
        displayLink?.invalidate()
        displayLink = nil
    }

    @objc private func tick() {
        publishReserved(animated: false, duration: 0)
        if notificationCoverage < 0.5, keyboardLift() < 0.5 {
            stopDisplayLink()
        }
    }

    private func updateNotificationCoverage(from notification: Notification) {
        guard let window else {
            if notification.name == UIResponder.keyboardDidHideNotification {
                notificationCoverage = 0
            }
            return
        }
        if let endFrame = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect {
            lastKeyboardScreenFrame = endFrame
            let frame = window.convert(endFrame, from: nil)
            notificationCoverage = frame.minY >= window.bounds.maxY - 0.5
                ? 0
                : max(0, window.bounds.maxY - frame.minY)
            return
        }
        if notification.name == UIResponder.keyboardDidHideNotification {
            notificationCoverage = 0
        }
    }

    private func captureRestingIfNeeded() {
        guard notificationCoverage < 0.5 else { return }
        guard let window else { return }
        let safeBottom = (window.rootViewController?.view ?? window).safeAreaInsets.bottom
        if safeBottom > 0.5, safeBottom < 160 {
            restingGap = safeBottom
            return
        }
        let frame = convert(bounds, to: window)
        let bottomY = max(frame.maxY, frame.minY)
        if bottomY > 1 {
            let gap = max(0, window.bounds.maxY - bottomY)
            if gap > 0.5, gap < 160 {
                restingGap = gap
            }
        }
    }

    /// How much of the window the system's guide says the keyboard covers.
    private func guideCoverage(in window: UIWindow) -> CGFloat {
        guard !guideIsStale(in: window) else { return 0 }
        let guideRect = convert(keyboardLayoutGuide.layoutFrame, to: window)
        return max(0, window.bounds.maxY - guideRect.minY)
    }

    /// After two rotations the guide can keep the frame of the portrait keyboard, though
    /// that one left. Then nothing has the focus, and the last notice said it is gone.
    /// In portrait, a composer made after the turn starts with the leftover keyboard.
    /// With the keys up in landscape, the guide can sit well above them when the page
    /// itself got shorter. It would lift the composer a second time.
    private func guideIsStale(in window: UIWindow) -> Bool {
        guard isLandscapeInterface || YLLeftoverKeyboard.shared.isLeft else { return false }
        let coverage = window.bounds.maxY - convert(keyboardLayoutGuide.layoutFrame, to: window).minY
        if notificationCoverage > 0.5 { return isLandscapeInterface && coverage > notificationCoverage + 40 }
        return coverage > 40 && ylFindFirstResponder(in: window) == nil
    }

    private func keyboardLift() -> CGFloat {
        guard let window else { return 0 }
        let guideCoverage = guideCoverage(in: window)
        let coverage = max(guideCoverage, notificationCoverage)
        if coverage < 0.5 { return 0 }
        if notificationCoverage < 0.5, guideCoverage <= restingGap + 1.5 { return 0 }
        let rest = restingGap > 0.5 ? restingGap : 0
        return max(0, coverage - rest)
    }

    func keyboardScrubMetrics() -> (lift: CGFloat, coverage: CGFloat, frame: CGRect)? {
        guard let window else { return nil }
        let lift = keyboardLift()
        let guideCoverage = guideCoverage(in: window)
        let coverage = max(guideCoverage, notificationCoverage)
        // Lift subtracts the rest/home-indicator baseline. Coverage alone is
        // already ~34pt with the keys down, which used to start a history
        // swipe scrub and slide the composer.
        guard lift > 20 else { return nil }
        var frame = lastKeyboardScreenFrame
        if frame.height < 1 {
            frame = convert(keyboardLayoutGuide.layoutFrame, to: nil)
        }
        return (lift, coverage, frame)
    }

    func beginKeyboardScrub(lift: CGFloat) {
        isScrubbing = true
        scrubLift = max(lift, 1)
        scrubProgress = 0
        let barH = max(contentHeight, heightConstraint?.constant ?? 0, 56)
        let pinGap = keyboardPinGap(lift: scrubLift)
        scrubReservedFull = barH + scrubLift - pinGap
        scrubReservedRest = barH
    }

    func setKeyboardScrubProgress(_ p: CGFloat) {
        guard isScrubbing else { return }
        scrubProgress = min(max(p, 0), 1)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        let ty = scrubProgress * scrubLift
        host?.view.transform = CGAffineTransform(translationX: 0, y: ty)
        aboveHost?.view.transform = CGAffineTransform(translationX: 0, y: ty)
        CATransaction.commit()
        publishReserved(animated: false, duration: 0)
    }

    func endKeyboardScrub(resetTransform: Bool, keyboardHidden: Bool = false) {
        isScrubbing = false
        scrubProgress = 0
        if keyboardHidden {
            // Hide notifications were ignored while scrubbing so resign
            // would not fight the transform. Apply the hide side effects now.
            notificationCoverage = 0
            stopDisplayLink()
            captureRestingIfNeeded()
            installVerticalConstraints()
        }
        if resetTransform {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            host?.view.transform = .identity
            aboveHost?.view.transform = .identity
            CATransaction.commit()
        }
        lastReserved = -1
        publishReserved(animated: false, duration: 0)
    }

    private func publishReserved(animated: Bool, duration: Double) {
        let next: CGFloat
        if isScrubbing {
            next = scrubReservedRest + (scrubReservedFull - scrubReservedRest) * (1 - scrubProgress)
        } else {
            let barH = max(contentHeight, heightConstraint?.constant ?? 0, 56)
            let lift = keyboardLift()
            // Portrait: 10pt into the autocomplete gap. Landscape sits flush
            // above the keys (see keyboardPinGap).
            let pinGap = keyboardPinGap(lift: lift)
            if let keyboardPin, abs(keyboardPin.constant - pinGap) > 0.5 {
                keyboardPin.constant = pinGap
            }
            syncLandscapeKeyboardFloor()
            next = barH + lift - pinGap
        }
        guard abs(next - lastReserved) > (isScrubbing ? 0.25 : 1) else { return }
        lastReserved = next
        // This runs from UIKit callbacks — layoutSubviews, keyboard/activation
        // notifications, display-link ticks, even makeUIView — which can fire
        // while SwiftUI is mid-update (unlock transition + rapid backend
        // toggles). Publishing SwiftUI state synchronously from there is an
        // AttributeGraph crash. Always defer to the next runloop turn; the bar
        // position is Auto Layout-owned, this only pads scroll content.
        let lift = isScrubbing ? scrubLift * (1 - scrubProgress) : keyboardLift()
        let apply = { [weak self] in
            guard let self else { return }
            self.onReservedBottomChange?(next, lift)
        }
        DispatchQueue.main.async {
            if animated {
                withAnimation(.easeOut(duration: duration), apply)
            } else {
                var t = Transaction()
                t.disablesAnimations = true
                withTransaction(t, apply)
            }
        }
    }
}
