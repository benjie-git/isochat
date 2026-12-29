import UIKit
import WebKit

/// Full-screen WebKit viewer for local HTML documents in the workspace.
/// QuickLook previews HTML as static markup without running scripts, while a
/// real WKWebView with read access to the workspace runs local pages and their
/// assets normally.
@MainActor
final class BrowserViewController: UIViewController, WKNavigationDelegate, WKUIDelegate {
    private let fileURL: URL
    private let readAccessURL: URL
    private var webView: WKWebView!
    private var backButton: UIBarButtonItem!
    private var forwardButton: UIBarButtonItem!
    private var shareButton: UIBarButtonItem!
    private var safariButton: UIBarButtonItem!
    private var canGoBackObservation: NSKeyValueObservation?
    private var canGoForwardObservation: NSKeyValueObservation?
    private let errorLabel = UILabel()

    init(fileURL: URL, readAccessURL: URL) {
        self.fileURL = fileURL
        self.readAccessURL = readAccessURL
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) {
        nil
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        navigationItem.leftBarButtonItem = UIBarButtonItem(
            barButtonSystemItem: .done,
            target: self,
            action: #selector(doneTapped)
        )
        navigationItem.title = fileURL.lastPathComponent

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.allowsInlineMediaPlayback = true

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        view.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
        self.webView = webView

        errorLabel.translatesAutoresizingMaskIntoConstraints = false
        errorLabel.numberOfLines = 0
        errorLabel.textAlignment = .center
        errorLabel.textColor = .secondaryLabel
        errorLabel.isHidden = true
        view.addSubview(errorLabel)
        NSLayoutConstraint.activate([
            errorLabel.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            errorLabel.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            errorLabel.leadingAnchor.constraint(greaterThanOrEqualTo: view.leadingAnchor, constant: 24),
            errorLabel.trailingAnchor.constraint(lessThanOrEqualTo: view.trailingAnchor, constant: -24),
        ])

        backButton = UIBarButtonItem(image: UIImage(systemName: "chevron.left"), style: .plain, target: self, action: #selector(backTapped))
        backButton.accessibilityLabel = "Back"
        forwardButton = UIBarButtonItem(image: UIImage(systemName: "chevron.right"), style: .plain, target: self, action: #selector(forwardTapped))
        forwardButton.accessibilityLabel = "Forward"
        shareButton = UIBarButtonItem(barButtonSystemItem: .action, target: self, action: #selector(shareTapped))
        safariButton = UIBarButtonItem(image: UIImage(systemName: "safari"), style: .plain, target: self, action: #selector(openInSafariTapped))
        safariButton.accessibilityLabel = "Open in Safari"
        safariButton.title = "Open in Safari"
        // Keep navigation actions in the top-right navbar instead of a bottom
        // toolbar, which can float over page content on newer iPadOS versions.
        // The Safari action only appears for remote http(s) pages.
        navigationItem.rightBarButtonItems = [shareButton, forwardButton, backButton, safariButton]
        updateNavigationButtons()

        // WebKit updates the back/forward lists around navigation start/commit.
        // Observe those flags so navigation controls become available as soon
        // as a new page begins loading, not only after it finishes.
        canGoBackObservation = webView.observe(\.canGoBack, options: [.new]) { [weak self] _, _ in
            DispatchQueue.main.async { self?.updateNavigationButtons() }
        }
        canGoForwardObservation = webView.observe(\.canGoForward, options: [.new]) { [weak self] _, _ in
            DispatchQueue.main.async { self?.updateNavigationButtons() }
        }

        webView.loadFileURL(fileURL, allowingReadAccessTo: readAccessURL)
    }

    @objc private func doneTapped() {
        dismiss(animated: true)
    }

    @objc private func backTapped() {
        webView.goBack()
    }

    @objc private func forwardTapped() {
        webView.goForward()
    }

    @objc private func openInSafariTapped() {
        guard let url = webView.url, let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else { return }
        UIApplication.shared.open(url, options: [:], completionHandler: nil)
    }

    @objc private func shareTapped() {
        guard let url = webView.url else { return }
        let activity = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        activity.popoverPresentationController?.barButtonItem = shareButton
        present(activity, animated: true)
    }

    private func updateNavigationButtons() {
        backButton.isEnabled = webView.canGoBack
        forwardButton.isEnabled = webView.canGoForward
        let scheme = webView.url?.scheme?.lowercased()
        let canOpenInSafari = scheme == "http" || scheme == "https"
        safariButton.isEnabled = canOpenInSafari
        safariButton.isHidden = !canOpenInSafari
        if let title = webView.title, !title.isEmpty {
            navigationItem.title = title
        }
    }

    // MARK: - WKNavigationDelegate

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        errorLabel.isHidden = true
        updateNavigationButtons()
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        updateNavigationButtons()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        errorLabel.isHidden = true
        updateNavigationButtons()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        showLoadError(error)
        updateNavigationButtons()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        showLoadError(error)
        updateNavigationButtons()
    }

    /// Opening a directory link (for example `hello`) should show that
    /// folder's `index.html` when one exists, rather than failing to load the
    /// directory itself as a document.
    private func directoryIndexURL(for url: URL) -> URL? {
        guard url.isFileURL else { return nil }
        let fileManager = FileManager.default
        var isDirectory: ObjCBool = false
        let exists = fileManager.fileExists(atPath: url.path, isDirectory: &isDirectory)
        guard isDirectory.boolValue || !exists else { return nil }
        let index = url.appendingPathComponent("index.html", isDirectory: false).resolvingSymlinksInPath()
        guard fileManager.fileExists(atPath: index.path) else { return nil }
        let rootPath = readAccessURL.resolvingSymlinksInPath().standardizedFileURL.path
        let indexPath = index.standardizedFileURL.path
        guard indexPath == rootPath || indexPath.hasPrefix(rootPath + "/") else { return nil }
        return index
    }

    private func showLoadError(_ error: Error) {
        let nsError = error as NSError
        // Ignore cancelled navigations (e.g. redirects handled by policy).
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled { return }
        if errorLabel.isHidden {
            errorLabel.text = "Could not open \(fileURL.lastPathComponent)\n\(error.localizedDescription)"
            errorLabel.isHidden = false
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == "file" {
            if let indexURL = directoryIndexURL(for: url) {
                webView.loadFileURL(indexURL, allowingReadAccessTo: readAccessURL)
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
            return
        }
        if ["about", "data", "blob"].contains(scheme) {
            decisionHandler(.allow)
            return
        }
        if scheme == "http" || scheme == "https" {
            if navigationAction.targetFrame == nil {
                webView.load(navigationAction.request)
                decisionHandler(.cancel)
            } else {
                decisionHandler(.allow)
            }
            return
        }
        UIApplication.shared.open(url, options: [:], completionHandler: nil)
        decisionHandler(.cancel)
    }

    // MARK: - WKUIDelegate

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            if url.isFileURL, let indexURL = directoryIndexURL(for: url) {
                webView.loadFileURL(indexURL, allowingReadAccessTo: readAccessURL)
            } else {
                webView.load(URLRequest(url: url))
            }
        }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        present(alert, animated: true)
    }
}
