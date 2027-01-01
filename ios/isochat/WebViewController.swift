import UIKit
import WebKit
import UniformTypeIdentifiers
import QuickLook

@MainActor
final class WebViewController: UIViewController, WKUIDelegate, WKNavigationDelegate, UIDocumentPickerDelegate, QLPreviewControllerDataSource, UIGestureRecognizerDelegate {
    private var webView: WKWebView!
    private let bridge = Bridge()
    private var server: LocalWebServer?
    private var appURL: URL?
    private var filePickerCompletion: (([URL]?) -> Void)?
    private var previewURL: URL?
    private var previewController: QLPreviewController?
    private var webViewBottomConstraint: NSLayoutConstraint!
    private var hasStarted = false
    private var focusTranscriptOnActivate = false
    private var reloadWorkItem: DispatchWorkItem?
    private var pendingReloadRestartsServer = false
    private var loadFailureCount = 0
    private var loadErrorLabel: UILabel?

    // If a tap in the transcript does blur the composer and hide the keyboard,
    // resizing the web view immediately would move the content before WebKit
    // delivers the synthesized click, dropping the tap. The renderer tries to
    // keep focus in the composer; as a fallback, track touches and defer the
    // keyboard-hide resize briefly so the click still lands on the element the
    // user actually tapped.
    private var touchTracking = false
    private var touchGraceDeadline: TimeInterval = 0
    private var pendingKeyboardHideInfo: [AnyHashable: Any]?
    private var keyboardHideWorkItem: DispatchWorkItem?

    private lazy var touchObserver: UILongPressGestureRecognizer = {
        let recognizer = UILongPressGestureRecognizer(target: self, action: #selector(handleTouchObserver(_:)))
        recognizer.minimumPressDuration = 0
        recognizer.cancelsTouchesInView = false
        recognizer.delaysTouchesBegan = false
        recognizer.delaysTouchesEnded = false
        recognizer.delegate = self
        return recognizer
    }()

    // The app is light-only (the renderer palette is fixed), so keep the
    // status bar dark-content over the transparent/cream top area.
    override var preferredStatusBarStyle: UIStatusBarStyle { .darkContent }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(red: 0.96, green: 0.953, blue: 0.933, alpha: 1)
        // Do not create WKWebView while the scene is still foregroundInactive:
        // WebKit/iPadOS would set up text-input and keyboard tracking against
        // an inactive scene, which can wedge iPadOS pointer input when a
        // hardware keyboard is attached. Start once the scene is active.
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(appDidBecomeActive),
            name: UIApplication.didBecomeActiveNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(appWillEnterForeground),
            name: UIApplication.willEnterForegroundNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(appDidEnterBackground),
            name: UIApplication.didEnterBackgroundNotification,
            object: nil
        )
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        ensureStarted()
    }

    @objc private func appWillEnterForeground() {
        if hasStarted { focusTranscriptOnActivate = true }
    }

    @objc private func appDidEnterBackground() {
        guard hasStarted else { return }
        webView.evaluateJavaScript(
            "window.__isochatSetForeground && window.__isochatSetForeground(false);",
            completionHandler: nil
        )
    }

    @objc private func appDidBecomeActive() {
        let shouldFocusTranscript = focusTranscriptOnActivate
        focusTranscriptOnActivate = false
        ensureStarted()
        guard hasStarted else { return }
        DispatchQueue.main.async { [weak self] in
            self?.resumeForeground(shouldFocusTranscript: shouldFocusTranscript)
        }
    }

    private func isSceneForegroundActive() -> Bool {
        view.window?.windowScene?.activationState == .foregroundActive
    }

    private func resumeForeground(shouldFocusTranscript: Bool) {
        guard hasStarted else { return }
        // If a load is already in flight, let it finish. If the web content
        // process died while suspended, the probe fails and we reload below.
        guard !webView.isLoading else { return }
        // A listener can be torn down while the app is suspended. Make sure the
        // loopback server is actually alive before talking to the page.
        do {
            let server = try LocalWebServer.shared()
            self.server = server
            appURL = try server.start()
        } catch {
            scheduleAppReload(restartServer: true)
            return
        }
        webView.evaluateJavaScript("Boolean(window.__isochatSetForeground)") { [weak self] value, error in
            guard let self else { return }
            if error != nil || (value as? Bool) != true {
                self.loadAppURL()
                return
            }
            self.clearLoadError()
            self.sendForegroundScripts(shouldFocusTranscript: shouldFocusTranscript)
        }
    }

    private func sendForegroundScripts(shouldFocusTranscript: Bool) {
        let script = [
            "window.__isochatSetForeground && window.__isochatSetForeground(true);",
            "window.__isochatResumeBackgroundPaused && window.__isochatResumeBackgroundPaused();",
            shouldFocusTranscript ? "window.__isochatFocusTranscript && window.__isochatFocusTranscript();" : "",
        ].joined(separator: " ")
        webView.evaluateJavaScript(script, completionHandler: nil)
    }

    private func ensureStarted() {
        guard !hasStarted else { return }
        guard view.window?.windowScene?.activationState == .foregroundActive else { return }
        hasStarted = true
        configureWebView()
        observeKeyboard()
        startServerAndLoad()
    }

    private func configureWebView() {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.allowsInlineMediaPlayback = true
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        let controller = configuration.userContentController
        controller.addUserScript(WKUserScript(
            source: Bridge.shimScript,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        controller.add(bridge, name: "isochat")

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.uiDelegate = self
        webView.navigationDelegate = self
        webView.allowsBackForwardNavigationGestures = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.bounces = true
        webView.scrollView.keyboardDismissMode = .interactive
        webView.addGestureRecognizer(touchObserver)
        webView.isOpaque = false
        webView.backgroundColor = UIColor(red: 0.96, green: 0.953, blue: 0.933, alpha: 1)
        if #available(iOS 16.4, *) {
            #if DEBUG
            webView.isInspectable = true
            #endif
        }
        // iOS 26+ draws a glass "scroll edge effect" over the top of scroll
        // views (and WKWebView's scroll view), which looks like a white status
        // bar over the dark sidebar and a translucent band at the bottom. Hide
        // those effects so the status bar is truly transparent and the sidebar
        // can run edge to edge.
        if #available(iOS 26.0, *) {
            let scrollView = webView.scrollView
            scrollView.topEdgeEffect.isHidden = true
            scrollView.bottomEdgeEffect.isHidden = true
            scrollView.leftEdgeEffect.isHidden = true
            scrollView.rightEdgeEffect.isHidden = true
        }
        view.addSubview(webView)
        // Extend the web view all the way to the physical bottom edge so the
        // sidebar and CSS safe-area insets cover the home-indicator region.
        // The keyboard is handled by adjusting this constraint instead of
        // using keyboardLayoutGuide (whose resting top is above the safe area).
        webViewBottomConstraint = webView.bottomAnchor.constraint(equalTo: view.bottomAnchor)
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: view.topAnchor),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            webViewBottomConstraint,
        ])
        self.webView = webView
        bridge.webView = webView
        bridge.presenter = self
    }

    // MARK: - Keyboard avoidance

    private func observeKeyboard() {
        let center = NotificationCenter.default
        center.addObserver(
            self,
            selector: #selector(keyboardWillChangeFrame(_:)),
            name: UIResponder.keyboardWillChangeFrameNotification,
            object: nil
        )
        center.addObserver(
            self,
            selector: #selector(keyboardWillHide(_:)),
            name: UIResponder.keyboardWillHideNotification,
            object: nil
        )
    }

    @objc private func keyboardWillChangeFrame(_ notification: Notification) {
        guard let info = notification.userInfo,
              let frameValue = info[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue else { return }
        let frame = view.convert(frameValue.cgRectValue, from: nil)
        // Ignore floating/split iPad keyboards, which should not resize the page.
        let isDocked = frame.width >= view.bounds.width * 0.8
        let overlap = isDocked ? max(0, view.bounds.maxY - frame.minY) : 0
        let target = -overlap
        if target == 0 && isInTouchGrace() && webViewBottomConstraint.constant != 0 {
            pendingKeyboardHideInfo = info
            schedulePendingKeyboardHide()
            return
        }
        cancelPendingKeyboardHide()
        if target != 0 { touchGraceDeadline = 0 }
        animateKeyboardChange(to: target, info: info)
    }

    @objc private func keyboardWillHide(_ notification: Notification) {
        let info = notification.userInfo ?? [:]
        if webViewBottomConstraint.constant != 0 && isInTouchGrace() {
            pendingKeyboardHideInfo = info
            schedulePendingKeyboardHide()
            return
        }
        cancelPendingKeyboardHide()
        animateKeyboardChange(to: 0, info: info)
    }

    private func isInTouchGrace() -> Bool {
        touchTracking || ProcessInfo.processInfo.systemUptime < touchGraceDeadline
    }

    private func cancelPendingKeyboardHide() {
        keyboardHideWorkItem?.cancel()
        keyboardHideWorkItem = nil
        pendingKeyboardHideInfo = nil
    }

    private func schedulePendingKeyboardHide() {
        guard pendingKeyboardHideInfo != nil else { return }
        let remaining = max(0, touchGraceDeadline - ProcessInfo.processInfo.systemUptime)
        keyboardHideWorkItem?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            self.keyboardHideWorkItem = nil
            guard !self.isInTouchGrace() else {
                self.schedulePendingKeyboardHide()
                return
            }
            guard let info = self.pendingKeyboardHideInfo else { return }
            self.pendingKeyboardHideInfo = nil
            self.animateKeyboardChange(to: 0, info: info)
        }
        keyboardHideWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + remaining, execute: work)
    }

    @objc private func handleTouchObserver(_ recognizer: UILongPressGestureRecognizer) {
        switch recognizer.state {
        case .began:
            touchTracking = true
            touchGraceDeadline = 0
            keyboardHideWorkItem?.cancel()
            keyboardHideWorkItem = nil
        case .ended, .cancelled, .failed:
            touchTracking = false
            touchGraceDeadline = ProcessInfo.processInfo.systemUptime + 0.18
            schedulePendingKeyboardHide()
        default:
            break
        }
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
        true
    }

    private func animateKeyboardChange(to constant: CGFloat, info: [AnyHashable: Any]) {
        guard webViewBottomConstraint.constant != constant else { return }
        let duration = info[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double ?? 0.25
        let curveRaw = info[UIResponder.keyboardAnimationCurveUserInfoKey] as? UInt ?? UInt(UIView.AnimationCurve.easeInOut.rawValue)
        let options: UIView.AnimationOptions = [
            UIView.AnimationOptions(rawValue: curveRaw << 16),
            .beginFromCurrentState,
            .allowUserInteraction,
        ]
        UIView.animate(withDuration: duration, delay: 0, options: options) {
            self.webViewBottomConstraint.constant = constant
            self.view.layoutIfNeeded()
        }
    }

    private func startServerAndLoad() {
        do {
            let server = try LocalWebServer.shared()
            self.server = server
            BackgroundCronManager.shared.foregroundDidStart(webView: webView)
            loadAppURL()
        } catch {
            showLoadError(error)
            scheduleAppReload(restartServer: true)
        }
    }

    private func loadAppURL(restartServer: Bool = false) {
        reloadWorkItem?.cancel()
        reloadWorkItem = nil
        do {
            let server = try LocalWebServer.shared()
            self.server = server
            let url = try (restartServer ? server.restart() : server.start())
            appURL = url
            webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30))
        } catch {
            showLoadError(error)
            scheduleAppReload(restartServer: true)
        }
    }

    private func scheduleAppReload(restartServer: Bool = false) {
        if restartServer { pendingReloadRestartsServer = true }
        guard reloadWorkItem == nil else { return }
        let exponent = Double(min(loadFailureCount, 4))
        let delay = min(0.5 * pow(2, exponent), 5)
        loadFailureCount += 1
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.reloadWorkItem = nil
            let restart = self.pendingReloadRestartsServer
            self.pendingReloadRestartsServer = false
            guard self.hasStarted, self.isSceneForegroundActive() else { return }
            self.loadAppURL(restartServer: restart)
        }
        reloadWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    private func showLoadError(_ error: Error) {
        guard loadErrorLabel == nil else { return }
        let label = UILabel()
        label.translatesAutoresizingMaskIntoConstraints = false
        label.numberOfLines = 0
        label.textAlignment = .center
        label.textColor = UIColor(red: 0.22, green: 0.23, blue: 0.21, alpha: 1)
        label.text = "isochat could not load its interface.\n\(error.localizedDescription)"
        view.addSubview(label)
        NSLayoutConstraint.activate([
            label.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            label.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            label.leadingAnchor.constraint(greaterThanOrEqualTo: view.leadingAnchor, constant: 24),
            label.trailingAnchor.constraint(lessThanOrEqualTo: view.trailingAnchor, constant: -24),
        ])
        loadErrorLabel = label
    }

    private func clearLoadError() {
        loadErrorLabel?.removeFromSuperview()
        loadErrorLabel = nil
    }

    // MARK: - QuickLook & Files browser

    /// Opens workspace files from links. HTML-family documents go into a real
    /// WKWebView pane so scripts run; everything else uses QuickLook.
    func presentDocument(url: URL) {
        let ext = url.pathExtension.lowercased()
        let controller: UIViewController
        if ["html", "htm", "xhtml", "mhtml", "mht"].contains(ext) {
            // Use canonical paths for both the file and the read-access root.
            // The Documents URL can contain the /var symlink while workspace
            // resolution returns /private/var; WKWebView rejects the file as
            // outside the access root unless both match.
            let rootPath = (try? bridge.workspace.initialize()) ?? bridge.workspace.root
            let readAccessURL = URL(fileURLWithPath: rootPath, isDirectory: true).resolvingSymlinksInPath()
            let fileURL = url.resolvingSymlinksInPath()
            let browser = BrowserViewController(fileURL: fileURL, readAccessURL: readAccessURL)
            let nav = UINavigationController(rootViewController: browser)
            nav.modalPresentationStyle = .fullScreen
            controller = nav
        } else {
            controller = makeQuickLook(url: url)
        }
        if let presented = presentedViewController {
            presented.dismiss(animated: false) { [weak self] in
                self?.present(controller, animated: true)
            }
        } else {
            present(controller, animated: true)
        }
    }

    private func makeQuickLook(url: URL) -> QLPreviewController {
        previewURL = url
        let controller = QLPreviewController()
        controller.dataSource = self
        previewController = controller
        return controller
    }

    func openWorkspaceInFiles() {
        do {
            _ = try bridge.workspace.initialize()
        } catch {
            return
        }
        // Files exposes shared container folders through the shareddocuments://
        // scheme. Passing the resolved workspace path opens that folder directly.
        let workspaceURL = Workspace.workspaceURL.resolvingSymlinksInPath()
        let pathURL = URL(string: "shareddocuments://" + (workspaceURL.path.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? ""))
        let openURL = pathURL ?? URL(string: "shareddocuments://")
        guard let target = openURL else { return }
        UIApplication.shared.open(target, options: [:]) { [weak self] success in
            guard !success, let fallback = URL(string: "shareddocuments://") else { return }
            DispatchQueue.main.async {
                UIApplication.shared.open(fallback, options: [:]) { fallbackSuccess in
                    if !fallbackSuccess {
                        self?.presentSimpleAlert(title: "Could not open Files", message: "Open the Files app and choose On My iPhone or On My iPad › isochat › Workspace.")
                    }
                }
            }
        }
    }

    private func presentSimpleAlert(title: String, message: String) {
        let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default))
        present(alert, animated: true)
    }

    func numberOfPreviewItems(in controller: QLPreviewController) -> Int {
        previewURL == nil ? 0 : 1
    }

    func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
        (previewURL ?? URL(fileURLWithPath: "/")) as NSURL
    }

    // MARK: - UIDocumentPickerDelegate

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        if let completion = filePickerCompletion {
            filePickerCompletion = nil
            completion(urls)
            return
        }
        controller.dismiss(animated: true)
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        if let completion = filePickerCompletion {
            filePickerCompletion = nil
            completion(nil)
            return
        }
        controller.dismiss(animated: true)
    }

    // MARK: - WKUIDelegate

    @available(iOS 18.4, *)
    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        filePickerCompletion = completionHandler
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: true)
        picker.allowsMultipleSelection = parameters.allowsMultipleSelection
        picker.delegate = self
        present(picker, animated: true)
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

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            openExternally(url)
        }
        return nil
    }

    // MARK: - WKNavigationDelegate

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        if navigationAction.targetFrame == nil {
            openExternally(url)
            decisionHandler(.cancel)
            return
        }
        if let appURL = appURL, let host = url.host, host == "127.0.0.1", url.scheme == "http" {
            decisionHandler(.allow)
            return
        }
        if url.scheme?.lowercased() == "about" {
            decisionHandler(.allow)
            return
        }
        openExternally(url)
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        loadFailureCount = 0
        clearLoadError()
        guard isSceneForegroundActive() else { return }
        // Route hardware-keyboard events to the web content on launch; the
        // renderer focuses the transcript (not the composer) once initialized.
        webView.becomeFirstResponder()
        webView.evaluateJavaScript(
            "window.__isochatFocusTranscript && window.__isochatFocusTranscript();",
            completionHandler: nil
        )
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        // iOS may kill the WebKit content process while the app is suspended.
        // Without a reload the WKWebView stays blank white on return.
        guard hasStarted, isSceneForegroundActive() else { return }
        loadAppURL()
    }

    func webView(
        _ webView: WKWebView,
        didFailProvisionalNavigation navigation: WKNavigation!,
        withError error: Error
    ) {
        handleLocalLoadFailure(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        handleLocalLoadFailure(error)
    }

    private func handleLocalLoadFailure(_ error: Error) {
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled {
            return
        }
        // The loopback listener can go away across a suspension without
        // reporting a state change. Retry with a freshly created listener.
        guard hasStarted, isSceneForegroundActive() else { return }
        scheduleAppReload(restartServer: true)
    }

    private func openExternally(_ url: URL) {
        guard let scheme = url.scheme?.lowercased(), ["http", "https", "mailto"].contains(scheme) else {
            return
        }
        UIApplication.shared.open(url, options: [:], completionHandler: nil)
    }
}
