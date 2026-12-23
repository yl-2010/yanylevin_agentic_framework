import SafariServices
import SwiftUI

/// A todo's own site, in Safari's in-app browser.
///
/// That browser does not share the app's login. So the site gives the app a
/// short-lived address that signs the browser in. If that fails, the plain
/// address opens and shows the Google sign-in.
struct TodoSiteView: View {
    let path: String
    let token: String?
    @State private var url: URL?

    private struct SignedLink: Decodable {
        let url: URL
    }

    var body: some View {
        Group {
            if let url {
                InAppSafari(url: url)
            } else {
                ProgressView()
            }
        }
        .ignoresSafeArea()
        .task {
            guard url == nil else { return }
            url = await signedURL() ?? URL(string: path, relativeTo: APIConfig.siteBaseURL)?.absoluteURL
        }
    }

    private func signedURL() async -> URL? {
        guard let token else { return nil }
        let link: SignedLink? = try? await APIClient.shared.request(
            path + "link",
            method: "POST",
            bearer: token,
            timeout: 6
        )
        guard let url = link?.url, url.scheme == "https", url.host == APIConfig.siteBaseURL.host else { return nil }
        return url
    }
}

private struct InAppSafari: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> SFSafariViewController {
        SFSafariViewController(url: url)
    }

    func updateUIViewController(_ controller: SFSafariViewController, context: Context) {}
}
