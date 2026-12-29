import UIKit
import WebKit
import BackgroundTasks

/// Keeps the shared renderer cron engine usable while the app is backgrounded.
/// iOS decides exactly when background tasks run; this manager schedules both a
/// BGAppRefreshTask and a BGProcessingTask for the next due job, runs the same
/// JS cron engine in a headless WKWebView when no foreground scene exists, and
/// keeps the task alive while due sessions are still running.
@MainActor
final class BackgroundCronManager: NSObject {
    static let shared = BackgroundCronManager()

    private let refreshIdentifier = "com.octopilot.isochat.cron.refresh"
    private let processingIdentifier = "com.octopilot.isochat.cron.process"
    private let enabledKey = "isochat.agent.background.enabled"
    private let nextRunKey = "isochat.agent.background.nextRunAt"

    private weak var foregroundWebView: WKWebView?
    private var hiddenWebView: WKWebView?
    private var hiddenBridge: Bridge?
    private var activeTask: BGTask?
    private var activeWork: Task<Void, Never>?
    private var taskExpired = false
    private var dropHiddenWhenIdle = false
    private var configured = false

    private override init() {
        super.init()
    }

    /// Register BGTask handlers before didFinishLaunching returns.
    func configure() {
        guard !configured else { return }
        configured = true

        BGTaskScheduler.shared.register(forTaskWithIdentifier: refreshIdentifier, using: nil) { [weak self] task in
            guard let refresh = task as? BGAppRefreshTask else {
                task.setTaskCompleted(success: false)
                return
            }
            Task { @MainActor [weak self] in
                self?.begin(task: refresh, isRefresh: true)
            }
        }
        BGTaskScheduler.shared.register(forTaskWithIdentifier: processingIdentifier, using: nil) { [weak self] task in
            guard let processing = task as? BGProcessingTask else {
                task.setTaskCompleted(success: false)
                return
            }
            Task { @MainActor [weak self] in
                self?.begin(task: processing, isRefresh: false)
            }
        }
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(didEnterBackground),
            name: UIApplication.didEnterBackgroundNotification,
            object: nil
        )
        scheduleFromStored()
    }

    @objc private func didEnterBackground() {
        scheduleFromStored()
    }

    /// Renderer calls this whenever agentic mode or the cron job list/times change.
    func updateSchedule(enabled: Bool, nextRunAt: Double?) {
        let defaults = UserDefaults.standard
        defaults.set(enabled, forKey: enabledKey)
        if let nextRunAt, nextRunAt.isFinite, nextRunAt > 0 {
            defaults.set(nextRunAt, forKey: nextRunKey)
        } else {
            defaults.removeObject(forKey: nextRunKey)
        }
        guard activeTask == nil else { return }
        if enabled, defaults.double(forKey: nextRunKey) > 0 {
            scheduleFromStored()
        } else {
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: refreshIdentifier)
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: processingIdentifier)
        }
    }

    func foregroundDidStart(webView: WKWebView) {
        foregroundWebView = webView
        if activeTask == nil {
            dropHiddenRenderer()
        } else {
            dropHiddenWhenIdle = true
        }
    }

    private func scheduleFromStored() {
        let defaults = UserDefaults.standard
        guard defaults.bool(forKey: enabledKey) else {
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: refreshIdentifier)
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: processingIdentifier)
            return
        }
        let nextMs = defaults.double(forKey: nextRunKey)
        guard nextMs > 0 else {
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: refreshIdentifier)
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: processingIdentifier)
            return
        }
        let now = Date().timeIntervalSince1970
        // nextRunAt is milliseconds; if it is already in the past (a missed or
        // failed run), ask to wake as soon as iOS allows so it can catch up.
        let earliest = Date(timeIntervalSince1970: max(now + 1, nextMs / 1000.0 - 1))

        let refresh = BGAppRefreshTaskRequest(identifier: refreshIdentifier)
        refresh.earliestBeginDate = earliest
        try? BGTaskScheduler.shared.submit(refresh)

        let processing = BGProcessingTaskRequest(identifier: processingIdentifier)
        processing.earliestBeginDate = earliest
        processing.requiresNetworkConnectivity = true
        processing.requiresExternalPower = false
        try? BGTaskScheduler.shared.submit(processing)
    }

    private func begin(task: BGTask, isRefresh: Bool) {
        guard activeTask == nil else {
            task.setTaskCompleted(success: false)
            return
        }
        activeTask = task
        taskExpired = false
        task.expirationHandler = { [weak self] in
            Task { @MainActor [weak self] in
                self?.expireActiveTask()
            }
        }
        // App refresh gets roughly 30 seconds; processing tasks may run longer.
        let budget: TimeInterval = isRefresh ? 25 : 240
        let deadline = Date().addingTimeInterval(budget)
        activeWork = Task { @MainActor [weak self] in
            guard let self else { return }
            let success = await self.runBackgroundCron(deadline: deadline)
            self.finishActiveTask(success: success)
        }
    }

    private func expireActiveTask() {
        taskExpired = true
        activeWork?.cancel()
        finishActiveTask(success: false)
    }

    private func finishActiveTask(success: Bool) {
        guard let task = activeTask else { return }
        activeTask = nil
        activeWork = nil
        if dropHiddenWhenIdle {
            dropHiddenWhenIdle = false
            dropHiddenRenderer()
        }
        task.setTaskCompleted(success: success && !taskExpired)
        scheduleFromStored()
    }

    private func runBackgroundCron(deadline: Date) async -> Bool {
        guard UserDefaults.standard.bool(forKey: enabledKey) else { return true }
        do {
            let server = try LocalWebServer.shared()
            let url = try server.start()
            let webView = try await rendererWebView(url: url)
            guard await waitForRenderer(webView, timeout: 10) else { return false }

            _ = try? await webView.callAsyncJavaScript(
                "return await window.__isochatBackgroundWake();",
                arguments: [:],
                in: nil,
                contentWorld: .page
            )

            while activeTask != nil && Date() < deadline {
                if Task.isCancelled { return false }
                let idleValue = try? await webView.callAsyncJavaScript(
                    "return Boolean(window.__isochatCronIdle && window.__isochatCronIdle());",
                    arguments: [:],
                    in: nil,
                    contentWorld: .page
                )
                if (idleValue as? Bool) == true { break }
                try? await Task.sleep(nanoseconds: 500_000_000)
            }

            _ = try? await webView.callAsyncJavaScript(
                "window.__isochatBackgroundSync && window.__isochatBackgroundSync(); return true;",
                arguments: [:],
                in: nil,
                contentWorld: .page
            )
            return activeTask != nil && Date() <= deadline
        } catch {
            return false
        }
    }

    private func rendererWebView(url: URL) async throws -> WKWebView {
        if let foreground = foregroundWebView { return foreground }
        if let hidden = hiddenWebView { return hidden }

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        let controller = configuration.userContentController
        controller.addUserScript(WKUserScript(
            source: Bridge.shimScript,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        let bridge = Bridge(registerNotificationHandler: false)
        controller.add(bridge, name: "isochat")

        let webView = WKWebView(
            frame: CGRect(x: 0, y: 0, width: 390, height: 844),
            configuration: configuration
        )
        bridge.webView = webView
        hiddenWebView = webView
        hiddenBridge = bridge
        webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30))
        return webView
    }

    private func waitForRenderer(_ webView: WKWebView, timeout: TimeInterval) async -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline && activeTask != nil {
            if Task.isCancelled { return false }
            let ready = try? await webView.callAsyncJavaScript(
                "return typeof window.__isochatBackgroundWake === 'function' && typeof window.__isochatCronIdle === 'function';",
                arguments: [:],
                in: nil,
                contentWorld: .page
            )
            if (ready as? Bool) == true { return true }
            try? await Task.sleep(nanoseconds: 150_000_000)
        }
        return false
    }

    private func dropHiddenRenderer() {
        guard let webView = hiddenWebView else { return }
        webView.evaluateJavaScript("window.__isochatReleaseCronLease && window.__isochatReleaseCronLease();", completionHandler: nil)
        webView.stopLoading()
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "isochat")
        webView.loadHTMLString("", baseURL: nil)
        hiddenWebView = nil
        hiddenBridge = nil
    }
}
