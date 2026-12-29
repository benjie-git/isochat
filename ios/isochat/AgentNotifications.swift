import Foundation
import UserNotifications

/// On-device notifications for cron sessions. Notifications are local only and
/// carry the target chat id so tapping one opens the scheduled session.
final class AgentNotifications: NSObject, UNUserNotificationCenterDelegate {
    static let shared = AgentNotifications()

    private var onOpenChat: ((String) -> Void)?
    private var pendingNotificationChatId: String?
    private var configured = false

    func setOpenChatHandler(_ handler: @escaping (String) -> Void) {
        onOpenChat = handler
        if let pending = pendingNotificationChatId {
            pendingNotificationChatId = nil
            DispatchQueue.main.async { handler(pending) }
        }
    }

    func configure() {
        guard !configured else { return }
        configured = true
        UNUserNotificationCenter.current().delegate = self
    }

    func requestAuthorization() async -> [String: Any] {
        configure()
        do {
            let granted = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
            return ["ok": true, "granted": granted]
        } catch {
            return ["ok": false, "granted": false, "error": error.localizedDescription] as [String: Any]
        }
    }

    func notify(title rawTitle: String, body rawBody: String, chatId rawChatId: String) async -> [String: Any] {
        configure()
        let title = String(rawTitle.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
        let body = String(rawBody.trimmingCharacters(in: .whitespacesAndNewlines).prefix(500))
        let chatId = String(rawChatId.trimmingCharacters(in: .whitespacesAndNewlines).prefix(160))
        if body.isEmpty {
            return ["ok": false, "error": "Notification body is required."] as [String: Any]
        }
        let center = UNUserNotificationCenter.current()
        var settings = await center.notificationSettings()
        if settings.authorizationStatus == .notDetermined {
            _ = try? await center.requestAuthorization(options: [.alert, .sound])
            settings = await center.notificationSettings()
        }
        let status = settings.authorizationStatus
        guard status == .authorized || status == .provisional || status == .ephemeral else {
            return [
                "ok": false,
                "error": "Notifications are not permitted. Enable them for isochat in iOS Settings.",
            ] as [String: Any]
        }
        let content = UNMutableNotificationContent()
        content.title = title.isEmpty ? "isochat" : title
        content.body = body
        content.sound = .default
        if !chatId.isEmpty {
            content.userInfo = ["chatId": chatId]
        }
        let request = UNNotificationRequest(
            identifier: "isochat-cron-\(UUID().uuidString)",
            content: content,
            trigger: nil
        )
        do {
            try await center.add(request)
            return ["ok": true, "shown": true, "title": content.title] as [String: Any]
        } catch {
            return ["ok": false, "error": error.localizedDescription] as [String: Any]
        }
    }

    // Show scheduled notifications as banners even when the app is active.
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .list, .sound])
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let chatId = response.notification.request.content.userInfo["chatId"] as? String ?? ""
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            if let handler = self.onOpenChat {
                handler(chatId)
            } else {
                self.pendingNotificationChatId = chatId
            }
        }
        completionHandler()
    }
}
