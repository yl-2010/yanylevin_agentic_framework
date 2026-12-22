import QuickLook
import SafariServices
import SwiftUI
import UIKit

/// Owner of a context-file folder (class / project / todo / date).
struct EducationFileOwner: Equatable {
    var scope: String
    var id: String?
    var classId: String? = nil
    var projectId: String? = nil
}

/// Liquid-glass file tiles. API order (pinned top, then newest mtime, then pinned bottom).
/// Folders expand in place. Office files on OneDrive open in Word/Excel/PowerPoint.
/// Other files open Quick Look (a copy).
struct EducationContextFilesView: View {
    let files: [EducationContextFile]
    let owner: EducationFileOwner
    /// When true (todo/date detail on wide layouts), even tiles go left and odd tiles go right.
    var pairColumns: Bool = false
    @ObservedObject var store: EducationStore
    @EnvironmentObject private var auth: AuthStore

    @State private var previewItem: PreviewItem?
    @State private var safariLink: SafariLink?
    @State private var openingName: String?
    @State private var openError: String?
    @State private var expandedIds: Set<String> = []

    @ViewBuilder
    var body: some View {
        if files.isEmpty {
            EmptyView()
        } else {
            Group {
                if pairColumns {
                    HStack(alignment: .top, spacing: 14) {
                        fileColumn(0)
                        fileColumn(1)
                    }
                } else {
                    LazyVGrid(
                        columns: [GridItem(.flexible(), spacing: 14)],
                        alignment: .leading,
                        spacing: 14
                    ) {
                        fileCells(files)
                    }
                }
            }
            .sheet(item: $previewItem) { item in
                EducationQuickLookPreview(url: item.url)
                    .ignoresSafeArea()
            }
            .sheet(item: $safariLink) { link in
                WritePageSafari(url: link.url)
                    .ignoresSafeArea()
            }
            .alert("Couldn’t open file", isPresented: Binding(
                get: { openError != nil },
                set: { if !$0 { openError = nil } }
            )) {
                Button("OK", role: .cancel) { openError = nil }
            } message: {
                Text(openError ?? "")
            }
            .modifier(EducationFilePreviewDismiss(previewItem: $previewItem))
        }
    }

    /// Even indexes on the left, odd indexes on the right. Each side is its own stack.
    private func fileColumn(_ side: Int) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            fileCells(files.enumerated().compactMap { index, file in
                index % 2 == side ? file : nil
            })
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func fileCells(_ columnFiles: [EducationContextFile]) -> some View {
        ForEach(columnFiles) { file in
            EducationContextFileCell(
                file: file,
                expandedIds: $expandedIds,
                openingName: openingName,
                onOpen: open
            )
        }
    }

    private func open(_ file: EducationContextFile) {
        if file.isWritePage, let pageId = file.pageId {
            if AdaptiveLayout.isPad {
                AppNavigationStore.shared.openWritePage(
                    pageId: pageId,
                    notebookId: file.notebookId,
                    sectionId: file.sectionId
                )
                return
            }
            if let url = file.writePageURL {
                safariLink = SafariLink(url: url)
            }
            return
        }
        if file.kind == "url" {
            if file.opensInOfficeApp {
                openInOffice(file)
                return
            }
            if let url = file.browserURL ?? URL(string: file.webUrl ?? "") {
                UIApplication.shared.open(url)
            }
            return
        }
        if file.opensInOfficeApp {
            openInOffice(file)
            return
        }
        openCopy(file)
    }

    private func openInOffice(_ file: EducationContextFile) {
        if let officeURL = OfficeDocument.url(from: file.officeUri),
           UIApplication.shared.canOpenURL(officeURL)
        {
            UIApplication.shared.open(officeURL, options: [:]) { ok in
                if !ok {
                    DispatchQueue.main.async { self.openOfficeFallback(file) }
                }
            }
            return
        }
        openOfficeFallback(file)
    }

    private func openOfficeFallback(_ file: EducationContextFile) {
        if let web = file.browserURL {
            UIApplication.shared.open(web)
            return
        }
        openCopy(file)
    }

    private func openCopy(_ file: EducationContextFile) {
        guard let token = auth.session?.token else {
            openError = "Please sign in again."
            return
        }
        openingName = file.id
        Task {
            defer { openingName = nil }
            do {
                let url = try await store.downloadContextFile(
                    scope: owner.scope,
                    id: owner.id,
                    classId: owner.classId,
                    projectId: owner.projectId,
                    name: file.name,
                    source: file.source,
                    path: file.path,
                    token: token
                )
                previewItem = PreviewItem(url: url)
            } catch {
                openError = error.localizedDescription
            }
        }
    }
}

enum EducationFileTileIcon {
    case write
    case onenote
    case link
    case word
    case excel
    case powerpoint
    case pdf
    case html
    case image
    case file
}

extension EducationContextFile {
    /// Same order as `fileTileIcon` in home/file-query.js. Folders stay nil.
    var tileIcon: EducationFileTileIcon? {
        let kindName = (kind ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if kindName == "folder" { return nil }
        if (write ?? "") == "page" { return .write }
        let office = (officeUri ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if office.hasPrefix("onenote:") { return .onenote }
        if kindName == "url" { return .link }
        if office.hasPrefix("ms-word:") { return .word }
        if office.hasPrefix("ms-excel:") { return .excel }
        if office.hasPrefix("ms-powerpoint:") { return .powerpoint }
        switch (name as NSString).pathExtension.lowercased() {
        case "doc", "docx", "docm", "dot", "dotx", "dotm":
            return .word
        case "xls", "xlsx", "xlsm", "xlsb", "xlt", "xltx", "xltm", "xlam":
            return .excel
        case "ppt", "pptx", "pptm", "pot", "potx", "potm", "pps", "ppsx", "ppsm":
            return .powerpoint
        case "pdf":
            return .pdf
        case "html", "htm":
            return .html
        case "png", "jpg", "jpeg", "gif", "webp", "heic", "avif":
            return .image
        default:
            return .file
        }
    }
}

private struct EducationContextFileCell: View {
    let file: EducationContextFile
    @Binding var expandedIds: Set<String>
    let openingName: String?
    let onOpen: (EducationContextFile) -> Void
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        if file.isFolder {
            VStack(alignment: .leading, spacing: 10) {
                folderButton
                if expandedIds.contains(file.id) {
                    VStack(alignment: .leading, spacing: 14) {
                        ForEach(file.files ?? []) { child in
                            EducationContextFileCell(
                                file: child,
                                expandedIds: $expandedIds,
                                openingName: openingName,
                                onOpen: onOpen
                            )
                        }
                    }
                    .padding(.leading, 12)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        } else {
            fileButton
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var folderButton: some View {
        let open = expandedIds.contains(file.id)
        return Button {
            withAnimation(.easeInOut(duration: 0.18)) {
                if open {
                    expandedIds.remove(file.id)
                } else {
                    expandedIds.insert(file.id)
                }
            }
        } label: {
            HStack(spacing: 8) {
                Image(systemName: open ? "chevron.down" : "chevron.right")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(YLTheme.fg(colorScheme).opacity(0.7))
                    .frame(width: 12)
                Text(file.displayName)
                    .font(.body.weight(.semibold))
                    .foregroundStyle(YLTheme.fg(colorScheme))
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
            .ylGlassRounded(cornerRadius: 22, interactive: true)
        }
        .buttonStyle(.plain)
        .ylHapticOnTap()
        .accessibilityLabel(file.displayName)
        .accessibilityAddTraits(.isButton)
        .accessibilityValue(open ? "Expanded" : "Collapsed")
    }

    private var fileButton: some View {
        Button {
            onOpen(file)
        } label: {
            HStack(alignment: .center, spacing: 8) {
                if let icon = file.tileIcon {
                    tileIconView(icon)
                }
                Text(file.displayName)
                    .font(.body.weight(.semibold))
                    .foregroundStyle(YLTheme.fg(colorScheme))
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
            .ylGlassRounded(cornerRadius: 22, interactive: true)
            .opacity(openingName == file.id ? 0.55 : 1)
        }
        .buttonStyle(.plain)
        .ylHapticOnTap()
        .disabled(openingName != nil)
        .accessibilityLabel(file.isWritePage ? "Open Write page \(file.displayName)" : "Open \(file.displayName)")
    }

    @ViewBuilder
    private func tileIconView(_ icon: EducationFileTileIcon) -> some View {
        switch icon {
        case .write:
            symbolIcon("pencil.and.scribble")
        case .link:
            symbolIcon("link")
        case .html:
            symbolIcon("globe")
        case .image:
            symbolIcon("photo")
        case .file:
            symbolIcon("doc")
        case .word:
            markIcon("FileWord")
        case .excel:
            markIcon("FileExcel")
        case .powerpoint:
            markIcon("FilePowerPoint")
        case .onenote:
            markIcon("FileOneNote")
        case .pdf:
            markIcon("FilePdf")
        }
    }

    private func symbolIcon(_ name: String) -> some View {
        Image(systemName: name)
            .font(.body.weight(.semibold))
            .foregroundStyle(YLTheme.fg(colorScheme))
            .frame(width: 22, height: 22)
            .accessibilityHidden(true)
    }

    private func markIcon(_ name: String) -> some View {
        Image(name)
            .renderingMode(.template)
            .resizable()
            .scaledToFit()
            .foregroundStyle(YLTheme.fg(colorScheme))
            .frame(width: 22, height: 22)
            .accessibilityHidden(true)
    }
}

private struct SafariLink: Identifiable {
    let url: URL
    var id: String { url.absoluteString }
}

/// iPhone opens the public Write page in Safari's in-app browser.
private struct WritePageSafari: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> SFSafariViewController {
        SFSafariViewController(url: url)
    }

    func updateUIViewController(_ uiViewController: SFSafariViewController, context: Context) {}
}

private struct PreviewItem: Identifiable, Equatable {
    let url: URL
    var id: String { url.path }
}

private struct EducationFilePreviewDismiss: ViewModifier {
    @Binding var previewItem: PreviewItem?
    @EnvironmentObject private var educationFocus: EducationFocusStore

    func body(content: Content) -> some View {
        content
            .onChange(of: previewItem) { _, item in
                educationFocus.filePreviewPresented = item != nil
            }
            .onChange(of: educationFocus.filePreviewDismissGeneration) { _, _ in
                previewItem = nil
            }
            .onDisappear {
                if previewItem != nil {
                    educationFocus.filePreviewPresented = false
                }
            }
    }
}

struct EducationQuickLookPreview: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> UINavigationController {
        let preview = QLPreviewController()
        preview.dataSource = context.coordinator
        let nav = UINavigationController(rootViewController: preview)
        nav.navigationBar.prefersLargeTitles = false
        return nav
    }

    func updateUIViewController(_ uiViewController: UINavigationController, context: Context) {
        let coordinator = context.coordinator
        guard coordinator.url != url else { return }
        coordinator.url = url
        if let preview = uiViewController.topViewController as? QLPreviewController {
            preview.reloadData()
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(url: url)
    }

    final class Coordinator: NSObject, QLPreviewControllerDataSource {
        var url: URL

        init(url: URL) {
            self.url = url
        }

        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }

        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> any QLPreviewItem {
            url as NSURL
        }
    }
}
