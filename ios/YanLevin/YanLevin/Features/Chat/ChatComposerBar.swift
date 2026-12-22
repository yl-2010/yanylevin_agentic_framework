import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// iMessage iOS 26 composer metrics, measured off a Messages screenshot
/// (393pt-wide iPhone, 1.201 px/pt).
enum IMessageComposer {
    /// Plus circle and single-line field share this height (measured 43px ≈ 36pt).
    static let height: CGFloat = 36
    /// In-field send: wider-than-tall capsule with continuous corners
    /// (measured 40×30px ≈ 34×26pt) — not a circle, square, or plain oval.
    static let sendWidth: CGFloat = 34
    static let sendHeight: CGFloat = 26
    /// Equal inset from the field’s top / bottom / trailing (measured ~6.5px ≈ 5pt).
    static let sendInset: CGFloat = 5
    /// Gap between plus and field at rest (measured 12px ≈ 10pt).
    static let spacing: CGFloat = 10
    /// Screen-edge inset.
    static let horizontalPadding: CGFloat = 16
    /// Single-line field is a capsule (radius = height / 2). Fixed radius keeps
    /// side padding stable when the field grows multi-line.
    static let fieldRadius: CGFloat = 18
    static let fieldLeading: CGFloat = 16
    /// Glass merge threshold — must stay BELOW the rest gap (`spacing`) or the
    /// shapes bleed together at rest. Finger-drag warp closes the distance,
    /// crossing this threshold and melting them (Messages behavior).
    static let meltSpacing: CGFloat = 6
}

/// Send button and a queued bubble. Hold, then release, to interrupt.
enum InterruptHold {
    static let seconds: Double = 1
}

enum ChatAttachmentLimits {
    /// Match Mac personal-agent MAX_ATTACHMENT_BYTES / MAX_TOTAL_ATTACHMENT_BYTES.
    static let maxFileBytes = 64 * 1024 * 1024
    static let maxTotalBytes = 64 * 1024 * 1024
    /// Soft JPEG target, so a photo stays under about 20 MiB.
    static let imageSoftBytes = 18 * 1024 * 1024
}

/// The Chat tab composer: attachment chips, the paperclip circle, and the
/// glass field with its in-field send capsule. The Chat tab and the Write
/// panel host it in `ylKeyboardAccessory`, which is its own hosting
/// controller, so palette and appearance come in as values.
struct ChatComposerBar: View {
    @Binding var draft: String
    let focus: FocusState<Bool>.Binding
    let attachments: [PendingChatAttachment]
    /// Personal Agent composer: paperclip, chips, queueing, hold-to-interrupt.
    let agent: Bool
    let placeholder: String
    let isBusy: Bool
    let isQueueFull: Bool
    /// Another chat was picked and is still loading.
    var isOpeningChat = false
    let canAttach: Bool
    let colorScheme: ColorScheme
    let palette: YLPalette
    var onRemoveAttachment: (PendingChatAttachment) -> Void
    var onPhotoLibrary: () -> Void
    var onFiles: () -> Void
    var onSubmit: (_ interrupt: Bool) -> Void
    /// Glass field in window space, the send flight's origin.
    var onFieldFrame: (CGRect) -> Void = { _ in }

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    /// Live height of the glass field — the vertical-axis TextField's real
    /// single-line height can drift a point above the nominal 36, which made
    /// the bottom-anchored send capsule sit visibly low.
    @State private var fieldHeight: CGFloat = IMessageComposer.height
    /// Vertical inset so body text + padding lands on iMessage’s 36pt single-line height.
    @State private var fieldVerticalPadding = ChatComposerBar.fieldVerticalPaddingValue()
    @State private var sendHoldArmed = false
    /// Finger is down on send. The start time stays set until the button action
    /// reads it, so a late gesture end cannot wipe the hold.
    @State private var sendPressing = false
    @State private var sendHoldBegan: Date?

    /// iMessage shows the send button only when there is content to send;
    /// `canSend` separately gates whether tapping it works (busy / queue full).
    private var hasContent: Bool {
        let hasText = !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return hasText || (agent && !attachments.isEmpty)
    }

    private var canSend: Bool {
        let hasText = !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let hasFiles = agent && !attachments.isEmpty
        guard hasText || hasFiles else { return false }
        if agent {
            // Queue-full still allows hold-to-interrupt (not a queue slot).
            return !isOpeningChat
        }
        return !isBusy
    }

    /// Same tint Fitness uses on `.ylGlassCircleButton` (colors the glyph, not the glass).
    private var controlTint: Color {
        YLTheme.chatSend(colorScheme, palette: palette)
            .opacity(colorScheme == .dark ? 0.4 : 0.42)
    }

    private static func fieldVerticalPaddingValue() -> CGFloat {
        let line = UIFont.preferredFont(forTextStyle: .body).lineHeight
        return max(0, (IMessageComposer.height - line) / 2)
    }

    /// While the field is one line tall, center the send capsule on the
    /// field’s *measured* height (bottom-anchoring on a fixed inset left it
    /// ~1pt low whenever the TextField ran taller than nominal). Once the
    /// field grows multi-line, fall back to iMessage’s fixed bottom anchor.
    private var sendBottomInset: CGFloat {
        let singleLineCutoff = IMessageComposer.height + 12
        guard fieldHeight < singleLineCutoff else {
            return IMessageComposer.sendInset
        }
        return max(0, (fieldHeight - IMessageComposer.sendHeight) / 2)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if agent, !attachments.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(attachments) { item in
                            ChatAttachmentTile(attachment: item) {
                                onRemoveAttachment(item)
                            }
                            .transition(.scale(scale: 0.6).combined(with: .opacity))
                        }
                    }
                    .padding(.horizontal, IMessageComposer.horizontalPadding)
                    .padding(.vertical, 4)
                }
                // Glass finger-stretch on a tile must not clip at the row edge.
                .scrollClipDisabled()
                .frame(height: ChatAttachmentTile.side + 8)
                .frame(maxWidth: AdaptiveLayout.chatMaxWidth)
                .frame(maxWidth: .infinity, alignment: .leading)
            }

            // iMessage: [attach circle] 10pt [matching-height capsule + in-bar capsule send].
            // GlassEffectContainer melts attach ↔ field only when interactive
            // glass warp drags them within `meltSpacing` — never at rest.
            YLGlassEffectContainer(spacing: IMessageComposer.meltSpacing) {
                HStack(alignment: .bottom, spacing: IMessageComposer.spacing) {
                    if agent {
                        attachButton
                    }
                    field
                }
            }
            .padding(.horizontal, IMessageComposer.horizontalPadding)
            .padding(.vertical, 8)
            .frame(maxWidth: AdaptiveLayout.chatMaxWidth)
            .frame(maxWidth: .infinity)
            .zIndex(10)
        }
        .onChange(of: dynamicTypeSize) { _, _ in
            fieldVerticalPadding = Self.fieldVerticalPaddingValue()
        }
    }

    /// UIKit `UIButton` + `UIMenu`, not SwiftUI `Menu`. On iOS 26+/27 the
    /// SwiftUI menu's first row morphs open right over the composer, and taps
    /// on its TEXT region are lost (only the leading icon hit-tests — known
    /// Liquid Glass Menu hit-testing/touch-through bugs, aggravated by the
    /// accessory chrome's custom hitTest). UIKit menus own their row
    /// hit-testing end-to-end inside their own container (the Mail/Messages
    /// attach pattern) and an open one is untouched by SSE accessory rebuilds.
    private var attachButton: some View {
        Image(systemName: "paperclip")
            .font(.system(size: 16, weight: .semibold))
            .foregroundStyle(controlTint)
            .ylSizedGlassCircle(side: IMessageComposer.height)
            .accessibilityHidden(true)
            .overlay {
                ChatAttachMenuButton(
                    enabled: canAttach,
                    onPhotoLibrary: onPhotoLibrary,
                    onFiles: onFiles
                )
            }
            .opacity(canAttach ? 1 : 0.45)
            .zIndex(2)
    }

    private var field: some View {
        HStack(alignment: .bottom, spacing: 0) {
            TextField(placeholder, text: $draft, axis: .vertical)
            .textFieldStyle(.plain)
            .font(.body)
            .lineLimit(1...8)
            .fixedSize(horizontal: false, vertical: true)
            // On-screen Return still inserts a newline. A Mac keyboard Return
            // sends, and Shift+Return inserts a newline, same as the website.
            .submitLabel(.return)
            .focused(focus)
            .ylHardwareReturn(text: $draft) {
                guard canSend else { return }
                if agent, isQueueFull { return }
                YLHaptics.tap()
                onSubmit(false)
            }
            // Send-button insert/remove animation on the parent HStack must not
            // apply to the field — that is what leaves typed text on screen
            // after `draft = ""` while the field is still first responder.
            .transaction { $0.animation = nil }
            .padding(.leading, IMessageComposer.fieldLeading)
            .padding(.trailing, 4)
            .padding(.vertical, fieldVerticalPadding)
            .frame(minHeight: IMessageComposer.height)

            // iMessage: send appears only once there is something to send.
            if hasContent {
                sendButton
                    .padding(.trailing, IMessageComposer.sendInset)
                    .padding(.bottom, sendBottomInset)
                    .transition(.scale(scale: 0.4).combined(with: .opacity))
            }
        }
        .onGeometryChange(for: CGRect.self) { proxy in
            proxy.frame(in: .global)
        } action: { frame in
            onFieldFrame(frame)
            fieldHeight = frame.height
        }
        .animation(
            .spring(response: 0.3, dampingFraction: 0.8),
            value: hasContent
        )
        .ylGlassField(cornerRadius: IMessageComposer.fieldRadius)
        .ylInteractiveInput(isFocused: focus)
        .zIndex(1)
    }

    /// iMessage send: opaque orange, wider-than-tall continuous-corner capsule
    /// inside the field (radius = half height, `.continuous` smoothing gives
    /// Messages’ subtly-flattened squircle arcs — not a circle or plain oval).
    /// Hold one second while the Personal Agent is busy, then release, to interrupt
    /// instead of queueing. Same duration as a queued bubble.
    private var sendButton: some View {
        let shape = RoundedRectangle(
            cornerRadius: IMessageComposer.sendHeight / 2,
            style: .continuous
        )
        return Button {
            let began = sendHoldBegan
            sendHoldBegan = nil
            sendPressing = false
            let held = began.map { Date().timeIntervalSince($0) } ?? 0
            let interrupt = agent && isBusy && (sendHoldArmed || held >= InterruptHold.seconds - 0.05)
            sendHoldArmed = false
            if interrupt {
                YLHaptics.interrupt()
            } else {
                YLHaptics.tap()
            }
            onSubmit(interrupt)
        } label: {
            Image(systemName: "arrow.up")
                .font(.system(size: 15, weight: .bold))
                .symbolRenderingMode(.monochrome)
                .foregroundStyle(YLTheme.chatSendGlyph(colorScheme, palette: palette))
                .frame(
                    width: IMessageComposer.sendWidth,
                    height: IMessageComposer.sendHeight
                )
                .background(YLTheme.chatSend(colorScheme, palette: palette), in: shape)
                .contentShape(shape)
                .scaleEffect(sendHoldArmed ? 1.12 : 1)
                .animation(.spring(response: 0.28, dampingFraction: 0.72), value: sendHoldArmed)
        }
        .buttonStyle(.plain)
        .disabled(!canSend)
        .opacity(canSend ? 1 : 0.45)
        .accessibilityLabel("Send")
        .accessibilityHint(
            agent
                ? "Send. Hold one second while working to interrupt instead of queueing."
                : "Send"
        )
        .accessibilityAction(named: "Interrupt and send") {
            guard canSend, agent, isBusy else { return }
            YLHaptics.interrupt()
            onSubmit(true)
        }
        .simultaneousGesture(
            DragGesture(minimumDistance: 0)
                .onChanged { _ in
                    if !sendPressing {
                        sendPressing = true
                        sendHoldBegan = Date()
                    }
                }
                .onEnded { _ in
                    sendPressing = false
                }
        )
        .simultaneousGesture(
            LongPressGesture(minimumDuration: InterruptHold.seconds, maximumDistance: 12)
                .onEnded { _ in
                    guard canSend, agent, isBusy else { return }
                    sendHoldArmed = true
                    YLHaptics.medium()
                }
        )
    }
}

/// Invisible UIKit button filling the paperclip glass circle. Shows the attach
/// menu as a native `UIMenu` (`showsMenuAsPrimaryAction`), replacing the
/// SwiftUI `Menu` whose rows lost taps on their text region on iOS 26+/27
/// (only the leading icon hit-tested). UIKit menu rows are hit-tested by the
/// context-menu container itself, independent of the accessory hosting view.
struct ChatAttachMenuButton: UIViewRepresentable {
    var enabled: Bool
    var onPhotoLibrary: () -> Void
    var onFiles: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onPhotoLibrary: onPhotoLibrary, onFiles: onFiles)
    }

    func makeUIView(context: Context) -> UIButton {
        let button = UIButton(type: .custom)
        button.backgroundColor = .clear
        button.showsMenuAsPrimaryAction = true
        button.menu = context.coordinator.buildMenu()
        button.accessibilityLabel = "Attach file"
        // Parity with the old .ylHapticOnTap() on the SwiftUI Menu.
        button.addAction(
            UIAction { _ in YLHaptics.tap() },
            for: .menuActionTriggered
        )
        return button
    }

    func updateUIView(_ button: UIButton, context: Context) {
        // Never reassign button.menu here — SSE rootView updates run this many
        // times a second while Working, and swapping the menu would dismiss an
        // open one. The UIActions read the live closures via the coordinator.
        context.coordinator.onPhotoLibrary = onPhotoLibrary
        context.coordinator.onFiles = onFiles
        button.isEnabled = enabled
    }

    func sizeThatFits(
        _ proposal: ProposedViewSize,
        uiView: UIButton,
        context: Context
    ) -> CGSize? {
        // Fill the glass circle exactly; never fall back to UIButton's tiny
        // intrinsic size for an empty button.
        CGSize(
            width: proposal.width ?? IMessageComposer.height,
            height: proposal.height ?? IMessageComposer.height
        )
    }

    @MainActor
    final class Coordinator {
        var onPhotoLibrary: () -> Void
        var onFiles: () -> Void

        init(onPhotoLibrary: @escaping () -> Void, onFiles: @escaping () -> Void) {
            self.onPhotoLibrary = onPhotoLibrary
            self.onFiles = onFiles
        }

        func buildMenu() -> UIMenu {
            UIMenu(children: [
                UIAction(
                    title: "Photo Library",
                    image: UIImage(systemName: "photo.on.rectangle")
                ) { [weak self] _ in
                    self?.onPhotoLibrary()
                },
                UIAction(
                    title: "Files",
                    image: UIImage(systemName: "folder")
                ) { [weak self] _ in
                    self?.onFiles()
                },
            ])
        }
    }
}

/// Always-mounted UIKit anchor inside the chat NavigationStack that presents
/// `PHPickerViewController` directly.
///
/// History (all failed): `.photosPicker(isPresented:)` on the NavigationStack
/// was torn down by SSE body rebuilds while the agent was Working; presenting
/// from the key window's top VC raced the attach Menu's dismissal; a dedicated
/// alert-level `UIWindow` fought the Menu/keyboard windows for key status.
/// Meanwhile `fileImporter` — Menu flips a bool, a stable NavigationStack
/// citizen presents — never failed once. This mirrors that pipeline exactly,
/// but keeps the presentation in UIKit: once `present` is accepted, SwiftUI
/// invalidation cannot cancel it, and `updateUIViewController` re-entry during
/// SSE ticks is absorbed by the idempotent coordinator.
struct ChatPhotoPickerHost: UIViewControllerRepresentable {
    @Binding var isPresented: Bool
    var maxSelection: Int
    var onPick: ([PHPickerResult]) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    func makeUIViewController(context: Context) -> UIViewController {
        let anchor = UIViewController()
        anchor.view.backgroundColor = .clear
        anchor.view.isUserInteractionEnabled = false
        context.coordinator.anchor = anchor
        return anchor
    }

    func updateUIViewController(_ anchor: UIViewController, context: Context) {
        context.coordinator.parent = self
        context.coordinator.anchor = anchor
        if isPresented {
            context.coordinator.presentIfNeeded()
        }
    }

    @MainActor
    final class Coordinator: NSObject, PHPickerViewControllerDelegate,
        UIAdaptivePresentationControllerDelegate
    {
        var parent: ChatPhotoPickerHost
        weak var anchor: UIViewController?
        private weak var activePicker: PHPickerViewController?
        /// Bumped on every new request / teardown so stale retry closures
        /// scheduled by an older cycle become no-ops.
        private var presentCycle = 0
        private var presenting = false

        init(_ parent: ChatPhotoPickerHost) {
            self.parent = parent
        }

        /// Idempotent — SSE re-renders call `updateUIViewController` many
        /// times a second while Working; only the first call per request
        /// starts a present cycle.
        func presentIfNeeded() {
            guard !presenting, activePicker == nil else { return }
            presenting = true
            presentCycle += 1
            attemptPresent(cycle: presentCycle, attempt: 0)
        }

        private func attemptPresent(cycle: Int, attempt: Int) {
            guard cycle == presentCycle, presenting else { return }
            guard parent.isPresented else {
                presenting = false
                return
            }
            // ~2s of retries outlives the Menu dismissal and any in-flight
            // sheet/keyboard transition. On expiry, clear the flag so the
            // next tap starts a fresh cycle instead of a dead button.
            guard attempt <= 16 else {
                presenting = false
                parent.isPresented = false
                return
            }
            guard let anchor,
                  anchor.view.window != nil,
                  anchor.presentedViewController == nil
            else {
                scheduleRetry(cycle: cycle, attempt: attempt)
                return
            }

            var config = PHPickerConfiguration(photoLibrary: .shared())
            config.filter = .any(of: [.images, .screenshots])
            config.selectionLimit = max(1, min(parent.maxSelection, 16))
            config.preferredAssetRepresentationMode = .current

            let picker = PHPickerViewController(configuration: config)
            picker.delegate = self
            picker.presentationController?.delegate = self
            anchor.present(picker, animated: true)

            // UIKit refuses `present` silently when the presenting ancestor
            // is mid-transition (e.g. the attach Menu is still going away).
            // Accepted presentations set `presentingViewController` at once;
            // if it is still nil shortly after, retry with a fresh picker.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { [weak self] in
                guard let self, cycle == self.presentCycle, self.presenting else { return }
                if picker.presentingViewController != nil {
                    self.activePicker = picker
                    self.presenting = false
                } else {
                    self.attemptPresent(cycle: cycle, attempt: attempt + 1)
                }
            }
        }

        private func scheduleRetry(cycle: Int, attempt: Int) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) { [weak self] in
                self?.attemptPresent(cycle: cycle, attempt: attempt + 1)
            }
        }

        func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
            clearRequest()
            if picker.presentingViewController != nil {
                picker.dismiss(animated: true)
            }
            if !results.isEmpty {
                parent.onPick(results)
            }
        }

        /// Swipe-down dismissal can skip `didFinishPicking`; without this the
        /// stale `activePicker`/`isPresented` state would eat the next tap.
        func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
            clearRequest()
        }

        private func clearRequest() {
            presentCycle += 1
            presenting = false
            activePicker = nil
            if parent.isPresented {
                parent.isPresented = false
            }
        }
    }
}

/// Photos and Files picks to composer attachments, under the Mac's size caps.
/// `current` is read before each file so `add` can grow it in place.
@MainActor
enum ChatAttachmentIngest {
    static func photos(
        _ results: [PHPickerResult],
        current: () -> [PendingChatAttachment],
        add: (PendingChatAttachment) -> Void
    ) async {
        for result in results {
            guard current().count < 16 else { break }
            guard let data = await loadImageData(from: result.itemProvider), !data.isEmpty else {
                continue
            }
            let compressed = compressImageDataIfNeeded(data) ?? data
            let used = current().reduce(0) { $0 + $1.byteCount }
            guard compressed.count <= ChatAttachmentLimits.maxFileBytes else { continue }
            guard used + compressed.count <= ChatAttachmentLimits.maxTotalBytes else { break }
            let name = "photo-\(current().count + 1).jpg"
            add(
                PendingChatAttachment(name: name, mimeType: "image/jpeg", data: compressed)
            )
        }
    }

    static func files(
        _ urls: [URL],
        current: () -> [PendingChatAttachment],
        add: (PendingChatAttachment) -> Void
    ) async {
        for url in urls {
            guard current().count < 16 else { break }
            let accessed = url.startAccessingSecurityScopedResource()
            defer {
                if accessed { url.stopAccessingSecurityScopedResource() }
            }
            guard let data = try? Data(contentsOf: url), !data.isEmpty else { continue }
            let finalData: Data
            let mime: String
            let name = url.lastPathComponent
            if let imageData = compressImageDataIfNeeded(data) {
                finalData = imageData
                mime = "image/jpeg"
            } else {
                finalData = data
                mime = mimeType(for: url) ?? "application/octet-stream"
            }
            let used = current().reduce(0) { $0 + $1.byteCount }
            guard finalData.count <= ChatAttachmentLimits.maxFileBytes else { continue }
            guard used + finalData.count <= ChatAttachmentLimits.maxTotalBytes else { break }
            add(
                PendingChatAttachment(name: name, mimeType: mime, data: finalData)
            )
        }
    }

    static func loadImageData(from provider: NSItemProvider) async -> Data? {
        let types = [
            UTType.image.identifier,
            UTType.jpeg.identifier,
            UTType.heic.identifier,
            UTType.png.identifier,
            UTType.webP.identifier,
        ]
        for type in types where provider.hasItemConformingToTypeIdentifier(type) {
            let data: Data? = await withCheckedContinuation { continuation in
                provider.loadDataRepresentation(forTypeIdentifier: type) { data, _ in
                    continuation.resume(returning: data)
                }
            }
            if let data, !data.isEmpty { return data }
        }
        if provider.canLoadObject(ofClass: UIImage.self) {
            let image: UIImage? = await withCheckedContinuation { continuation in
                provider.loadObject(ofClass: UIImage.self) { object, _ in
                    continuation.resume(returning: object as? UIImage)
                }
            }
            if let image, let data = image.jpegData(compressionQuality: 0.82), !data.isEmpty {
                return data
            }
        }
        return nil
    }

    static func compressImageDataIfNeeded(_ data: Data) -> Data? {
        guard let image = UIImage(data: data) else { return nil }
        var quality: CGFloat = 0.82
        var out = image.jpegData(compressionQuality: quality)
        // Soft target is about 20 MiB; hard cap is 64MB on the Mac API.
        while let bytes = out, bytes.count > ChatAttachmentLimits.imageSoftBytes, quality > 0.35 {
            quality -= 0.12
            out = image.jpegData(compressionQuality: quality)
        }
        return out
    }

    static func mimeType(for url: URL) -> String? {
        let ext = url.pathExtension.lowercased()
        switch ext {
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "gif": return "image/gif"
        case "webp": return "image/webp"
        case "pdf": return "application/pdf"
        case "txt": return "text/plain"
        case "md": return "text/markdown"
        case "doc": return "application/msword"
        case "docx": return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        default:
            if let type = UTType(filenameExtension: ext)?.preferredMIMEType {
                return type
            }
            return nil
        }
    }
}
