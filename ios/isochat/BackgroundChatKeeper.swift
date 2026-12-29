import UIKit

/// Gives an in-flight chat response a short execution grace period after the
/// app is backgrounded so short replies can finish streaming and be saved.
/// iOS still suspends the app once this background task expires (~30s); at
/// that point active chat requests are cancelled cleanly instead of failing
/// later with a kCFErrorDomainCFNetwork -1005 connection-lost error.
final class BackgroundChatKeeper {
    static let shared = BackgroundChatKeeper()

    private let lock = NSLock()
    private var activeChats: [String: () -> Void] = [:]
    private var taskId: UIBackgroundTaskIdentifier = .invalid
    private var inBackground = false
    private var configured = false

    private init() {}

    func configure() {
        DispatchQueue.main.async { [weak self] in
            guard let self, !self.configured else { return }
            self.configured = true
            NotificationCenter.default.addObserver(
                self,
                selector: #selector(self.didEnterBackground),
                name: UIApplication.didEnterBackgroundNotification,
                object: nil
            )
            NotificationCenter.default.addObserver(
                self,
                selector: #selector(self.willEnterForeground),
                name: UIApplication.willEnterForegroundNotification,
                object: nil
            )
        }
    }

    func chatStarted(id: String, cancel: @escaping () -> Void) {
        lock.lock()
        activeChats[id] = cancel
        lock.unlock()
        syncBackgroundTask()
    }

    func chatFinished(id: String) {
        lock.lock()
        activeChats.removeValue(forKey: id)
        lock.unlock()
        syncBackgroundTask()
    }

    @objc private func didEnterBackground() {
        lock.lock()
        inBackground = true
        lock.unlock()
        syncBackgroundTask()
    }

    @objc private func willEnterForeground() {
        lock.lock()
        inBackground = false
        lock.unlock()
        syncBackgroundTask()
    }

    private func syncBackgroundTask() {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { [weak self] in self?.syncBackgroundTask() }
            return
        }
        lock.lock()
        let hasActiveChats = !activeChats.isEmpty
        let isBackground = inBackground || UIApplication.shared.applicationState == .background
        lock.unlock()
        if hasActiveChats && isBackground {
            beginTaskIfNeeded()
        } else {
            endTaskIfNeeded()
        }
    }

    private func beginTaskIfNeeded() {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { [weak self] in self?.beginTaskIfNeeded() }
            return
        }
        guard taskId == .invalid else { return }
        taskId = UIApplication.shared.beginBackgroundTask(withName: "Isoquant chat response") { [weak self] in
            DispatchQueue.main.async { self?.expireTask() }
        }
    }

    private func expireTask() {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { [weak self] in self?.expireTask() }
            return
        }
        endTaskIfNeeded()
        lock.lock()
        let cancellations = Array(activeChats.values)
        activeChats.removeAll()
        lock.unlock()
        // Turn the suspended connection into a paused response so the renderer
        // can automatically continue it when the app returns to the foreground.
        for cancel in cancellations { cancel() }
    }

    private func endTaskIfNeeded() {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { [weak self] in self?.endTaskIfNeeded() }
            return
        }
        guard taskId != .invalid else { return }
        let id = taskId
        taskId = .invalid
        UIApplication.shared.endBackgroundTask(id)
    }
}
