import Foundation
import UIKit
import WebKit

/// Implements the window.isochat bridge over WKScriptMessageHandler.
/// All privileged work stays on the native side; the renderer sees the same
/// bridge surface as preload.js, including the optional agent-layer methods.
final class Bridge: NSObject, WKScriptMessageHandler {
    weak var webView: WKWebView?
    weak var presenter: WebViewController?

    let workspace = Workspace()
    private let stateLock = NSLock()
    private var activeChats: [String: ChatStreamRequest] = [:]
    private var activeTools: [String: CancellationToken] = [:]
    private var pendingNotificationChatId: String?

    init(registerNotificationHandler: Bool = true) {
        super.init()
        if registerNotificationHandler {
            AgentNotifications.shared.setOpenChatHandler { [weak self] chatId in
                self?.handleNotificationOpen(chatId)
            }
        }
    }

    static let webDirectory = "Files › isochat › Workspace"

    // MARK: - Injected renderer shim

    static let shimScript = #"""
    (function () {
      if (window.isochat) return;
      const pending = new Map();
      const chatHandlers = new Map();
      const notificationClickHandlers = [];
      let sequence = 0;
      function post(message) {
        window.webkit.messageHandlers.isochat.postMessage(message);
      }
      function invoke(method, args) {
        return new Promise(function (resolve) {
          const id = 'req-' + Date.now().toString(36) + '-' + (++sequence);
          pending.set(id, resolve);
          post({ kind: 'invoke', id: id, method: method, args: args || [] });
        });
      }
      window.__isochatResolve = function (id, json) {
        const resolve = pending.get(id);
        if (!resolve) return;
        pending.delete(id);
        let value = null;
        try { value = json ? JSON.parse(json) : null; } catch (error) { value = null; }
        resolve(value);
      };
      window.__isochatNotificationClick = function (json) {
        let event;
        try { event = JSON.parse(json); } catch (error) { return; }
        for (const handler of notificationClickHandlers.slice()) {
          try { handler(event || {}); } catch (error) {}
        }
      };
      window.__isochatChatEvent = function (json) {
        let event;
        try { event = JSON.parse(json); } catch (error) { return; }
        const handlers = chatHandlers.get(event.id);
        if (!handlers) return;
        if (event.type === 'chunk') {
          if (handlers.onChunk) handlers.onChunk(event.data);
          return;
        }
        chatHandlers.delete(event.id);
        if (event.type === 'done') {
          if (handlers.onDone) handlers.onDone(event);
        } else if (event.type === 'error') {
          if (handlers.onError) handlers.onError(event);
        }
      };
      function bytesToBase64(value) {
        if (!value) return '';
        let bytes;
        if (value instanceof Uint8Array) {
          bytes = value;
        } else if (value instanceof ArrayBuffer) {
          bytes = new Uint8Array(value);
        } else if (ArrayBuffer.isView(value)) {
          bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        } else {
          bytes = new Uint8Array(value);
        }
        let binary = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        return btoa(binary);
      }
      window.isochat = {
        platform: 'ios',
        chat: function (payload, handlers) {
          handlers = handlers || {};
          const id = 'chat-' + Date.now().toString(36) + '-' + (++sequence);
          chatHandlers.set(id, handlers);
          post({ kind: 'chat', id: id, payload: payload });
          return {
            cancel: function () { post({ kind: 'chatCancel', id: id }); }
          };
        },
        getKey: function () { return invoke('key:load', []); },
        setKey: function (value) { return invoke('key:store', [value]); },
        getSearchKey: function () { return invoke('search-key:load', []); },
        setSearchKey: function (value) { return invoke('search-key:store', [value]); },
        listModels: function (payload) { return invoke('models:list', [payload]); },
        listLocalModels: function (port) { return invoke('models:list-local', [port]); },
        extractPdf: function (data) { return invoke('pdf:extract', [bytesToBase64(data)]); },
        listTools: function (payload) { return invoke('tools:list', [payload]); },
        executeTool: function (payload) { return invoke('tools:execute', [payload]); },
        cancelTool: function (callId) { return invoke('tools:cancel', [callId]); },
        readWorkspaceText: function (payload) { return invoke('syntax:read-file', [payload]); },
        getWorkspace: function () { return invoke('workspace:get', []); },
        checkWorkspace: function (value) { return invoke('workspace:check', [value]); },
        setWorkspace: function (value) { return invoke('workspace:set', [value]); },
        openWorkspace: function (payload) { return invoke('workspace:open', [payload]); },
        openWorkspaceFileUrl: function (url) { return invoke('workspace:open-file-url', [url]); },
        openExternal: function (url) { return invoke('app:open-external', [url]); },
        appInfo: function () { return invoke('app:info', []); },
        checkForUpdate: function () { return invoke('app:check-update', []); },
        readClipboardImage: function () { return invoke('app:read-clipboard-image', []); },
        readAgentDoc: function (name) { return invoke('agent:read-doc', [name]); },
        writeAgentDoc: function (name, content, options) { return invoke('agent:write-doc', [{ name: name, content: content, allowAgentFile: !!(options && options.allowAgentFile) }]); },
        ensureAgentDocs: function (payload) { return invoke('agent:ensure-docs', [payload]); },
        requestNotifications: function () { return invoke('agent:request-notifications', []); },
        notify: function (payload) { return invoke('agent:notify', [payload]); },
        takePendingNotification: function () { return invoke('agent:take-pending-notification', []); },
        syncCronSchedule: function (payload) { return invoke('agent:sync-schedule', [payload]); },
        onNotificationClick: function (callback) {
          if (typeof callback !== 'function') return function () {};
          notificationClickHandlers.push(callback);
          return function () {
            const index = notificationClickHandlers.indexOf(callback);
            if (index !== -1) notificationClickHandlers.splice(index, 1);
          };
        }
      };
    })();
    """#

    // MARK: - WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "isochat" else { return }
        guard isTrusted(message) else {
            NSLog("isochat blocked IPC from an untrusted sender")
            return
        }
        guard let body = message.body as? [String: Any], let kind = body["kind"] as? String else { return }
        switch kind {
        case "invoke":
            guard let id = body["id"] as? String, let method = body["method"] as? String else { return }
            let args = body["args"] as? [Any] ?? []
            Task.detached(priority: .userInitiated) { [weak self] in
                guard let self = self else { return }
                let result = await self.performInvoke(method: method, args: args)
                self.resolve(id: id, value: result)
            }
        case "chat":
            guard let id = body["id"] as? String else { return }
            let payload = body["payload"] as? [String: Any] ?? [:]
            startChat(id: id, payload: payload)
        case "chatCancel":
            guard let id = body["id"] as? String else { return }
            cancelChat(id: id)
        default:
            break
        }
    }

    private func isTrusted(_ message: WKScriptMessage) -> Bool {
        guard message.frameInfo.isMainFrame else { return false }
        let expectedPort = Int(LocalWebServer.preferredPort.rawValue)
        if let url = message.frameInfo.request.url {
            return url.scheme == "http" && url.host == "127.0.0.1" && url.port == expectedPort
        }
        let origin = message.frameInfo.securityOrigin
        return origin.protocol == "http" && origin.host == "127.0.0.1" && origin.port == expectedPort
    }

    // MARK: - JS replies

    private static func jsString(_ value: String) -> String {
        if let data = try? JSONSerialization.data(withJSONObject: [value], options: []),
           let text = String(data: data, encoding: .utf8),
           text.count >= 2 {
            return String(text.dropFirst().dropLast())
        }
        return "\"\""
    }

    private func evaluate(_ js: String) {
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private func resolve(id: String, value: Any) {
        let json: String
        if let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]),
           let text = String(data: data, encoding: .utf8) {
            json = text
        } else {
            json = "null"
        }
        let js = "window.__isochatResolve(\(Self.jsString(id)), \(Self.jsString(json)));"
        evaluate(js)
    }

    private func dispatchChatEvent(id: String, event: [String: Any]) {
        var payload = event
        payload["id"] = id
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return }
        let js = "window.__isochatChatEvent(\(Self.jsString(json)));"
        evaluate(js)
    }

    // MARK: - Chat

    private func startChat(id: String, payload: [String: Any]) {
        let request = ChatStreamRequest(
            id: id,
            payload: payload,
            send: { [weak self] event in
                self?.dispatchChatEvent(id: id, event: event)
            },
            onFinish: { [weak self] in
                guard let self = self else { return }
                self.stateLock.lock()
                self.activeChats.removeValue(forKey: id)
                self.stateLock.unlock()
                BackgroundChatKeeper.shared.chatFinished(id: id)
            }
        )
        stateLock.lock()
        activeChats[id] = request
        stateLock.unlock()
        BackgroundChatKeeper.shared.chatStarted(id: id) { [weak request] in
            request?.pauseForBackground()
        }
        request.start()
    }

    private func cancelChat(id: String) {
        stateLock.lock()
        let request = activeChats[id]
        stateLock.unlock()
        request?.cancel()
    }

    // MARK: - Invoke dispatch

    private func performInvoke(method: String, args: [Any]) async -> Any {
        switch method {
        case "key:load":
            let loaded = KeychainStore.load()
            var result: [String: Any] = [
                "ok": loaded.ok,
                "hasKey": loaded.ok && !loaded.key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                "encrypted": loaded.encrypted,
            ]
            if let message = loaded.message { result["message"] = message }
            return result
        case "key:store":
            let value = args.first as? String ?? ""
            return KeychainStore.store(value)
        case "search-key:load":
            let loaded = KeychainStore.loadSearchKey()
            var result: [String: Any] = [
                "ok": loaded.ok,
                "hasKey": loaded.ok && !loaded.key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                "encrypted": loaded.encrypted,
            ]
            if let message = loaded.message { result["message"] = message }
            return result
        case "search-key:store":
            let value = args.first as? String ?? ""
            return KeychainStore.storeSearchKey(value)
        case "models:list":
            let payload = args.first as? [String: Any] ?? [:]
            return await listModels(payload: payload)
        case "models:list-local":
            let raw = args.first
            let portValue: Any?
            if let dict = raw as? [String: Any] {
                portValue = dict["port"]
            } else {
                portValue = raw
            }
            return await listLocalModels(portValue: portValue)
        case "pdf:extract":
            return extractPdf(base64: args.first as? String ?? "")
        case "tools:list":
            return toolsList(payload: args.first as? [String: Any] ?? [:])
        case "tools:execute":
            return await toolsExecute(payload: args.first as? [String: Any] ?? [:])
        case "tools:cancel":
            return toolsCancel(callId: args.first as? String ?? "")
        case "syntax:read-file":
            let payload = args.first as? [String: Any] ?? [:]
            do {
                _ = try workspace.initialize()
                let result = try workspace.readTextFile(path: payload["path"])
                var response: [String: Any] = ["ok": true, "path": result.rel, "content": result.content]
                if let link = ToolRunner.fileLinkDetails(relPath: result.rel, workspace: workspace) {
                    response["fileLabel"] = link.label
                    response["fileUrl"] = link.url
                }
                return response
            } catch let error as WorkspaceError {
                return ["ok": false, "error": error.message] as [String: Any]
            } catch {
                return ["ok": false, "error": error.localizedDescription] as [String: Any]
            }
        case "workspace:get":
            do {
                _ = try workspace.initialize()
                return ["ok": true, "workspace": Self.webDirectory] as [String: Any]
            } catch {
                return ["ok": false, "error": error.localizedDescription] as [String: Any]
            }
        case "workspace:check":
            return checkWorkspace(value: args.first)
        case "workspace:set":
            return setWorkspace(value: args.first)
        case "workspace:open":
            do {
                _ = try workspace.initialize()
                await MainActor.run { [weak self] in
                    self?.presenter?.openWorkspaceInFiles()
                }
                return ["ok": true, "workspace": Self.webDirectory, "warning": ""] as [String: Any]
            } catch {
                return ["ok": false, "error": "Could not open the workspace folder."] as [String: Any]
            }
        case "workspace:open-file-url":
            return await openWorkspaceFileUrl(args.first as? String ?? "")
        case "agent:read-doc":
            do {
                _ = try workspace.initialize()
                let result = try workspace.readAgentDoc(args.first)
                var payload = result
                payload["ok"] = true
                return payload
            } catch let error as WorkspaceError {
                return ["ok": false, "error": error.message, "code": error.code] as [String: Any]
            } catch {
                return ["ok": false, "error": error.localizedDescription] as [String: Any]
            }
        case "agent:write-doc":
            let payload = args.first as? [String: Any] ?? [:]
            do {
                _ = try workspace.initialize()
                let allowAgentFile = Self.boolValue(payload["allowAgentFile"], default: false)
                let result = try workspace.writeAgentDoc(payload["name"], content: payload["content"], allowAgentFile: allowAgentFile)
                var response = result
                response["ok"] = true
                return response
            } catch let error as WorkspaceError {
                return ["ok": false, "error": error.message, "code": error.code] as [String: Any]
            } catch {
                return ["ok": false, "error": error.localizedDescription] as [String: Any]
            }
        case "agent:ensure-docs":
            let payload = args.first as? [String: Any] ?? [:]
            do {
                _ = try workspace.initialize()
                let result = try workspace.ensureAgentDocs(
                    agentTemplate: payload["agentTemplate"],
                    memoryTemplate: payload["memoryTemplate"]
                )
                var response = result
                response["ok"] = true
                return response
            } catch let error as WorkspaceError {
                return ["ok": false, "error": error.message, "code": error.code] as [String: Any]
            } catch {
                return ["ok": false, "error": error.localizedDescription] as [String: Any]
            }
        case "agent:sync-schedule":
            let payload = args.first as? [String: Any] ?? [:]
            let enabled = Self.boolValue(payload["enabled"], default: false)
            let rawNext = payload["nextRunAt"]
            let nextRunAt = (rawNext as? NSNumber)?.doubleValue
            await MainActor.run {
                BackgroundCronManager.shared.updateSchedule(enabled: enabled, nextRunAt: nextRunAt)
            }
            return ["ok": true] as [String: Any]
        case "agent:request-notifications":
            return await AgentNotifications.shared.requestAuthorization()
        case "agent:notify":
            let payload = args.first as? [String: Any] ?? [:]
            return await AgentNotifications.shared.notify(
                title: payload["title"] as? String ?? "",
                body: payload["body"] as? String ?? "",
                chatId: payload["chatId"] as? String ?? ""
            )
        case "agent:take-pending-notification":
            stateLock.lock()
            let chatId = pendingNotificationChatId ?? ""
            pendingNotificationChatId = nil
            stateLock.unlock()
            return ["ok": true, "chatId": chatId] as [String: Any]
        case "app:open-external":
            let opened = await openExternal(args.first as? String ?? "")
            return opened
        case "app:info":
            let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
            let device = Self.deviceModelIdentifier()
            let display = await MainActor.run { () -> (os: String, locale: String, screen: [String: Any]) in
                let screen = self.presenter?.view.window?.windowScene?.screen ?? UIScreen.main
                let scale = screen.scale
                let size = screen.nativeBounds.size
                let locale = Locale.current.identifier.replacingOccurrences(of: "_", with: "-")
                return (
                    "iOS \(UIDevice.current.systemVersion)",
                    locale,
                    [
                        "width": Int((size.width / scale).rounded()),
                        "height": Int((size.height / scale).rounded()),
                        "scale": scale,
                    ]
                )
            }
            return [
                "name": "isochat",
                "version": version,
                "platform": "ios",
                "electron": "",
                "os": display.os,
                "device": device,
                "locale": display.locale,
                "screen": display.screen,
            ] as [String: Any]
        case "app:check-update":
            return ["ok": false, "error": "Update checks are handled by the App Store on iOS."] as [String: Any]
        case "app:read-clipboard-image":
            return await MainActor.run { () -> [String: Any] in
                let pasteboard = UIPasteboard.general
                guard pasteboard.hasImages, let image = pasteboard.image else {
                    return ["ok": true, "image": NSNull()]
                }
                var data = image.pngData()
                var mime = "image/png"
                var ext = "png"
                if data == nil || (data?.count ?? 0) > 8 * 1024 * 1024 {
                    if let jpeg = image.jpegData(compressionQuality: 0.88),
                       jpeg.count < (data?.count ?? Int.max) {
                        data = jpeg
                        mime = "image/jpeg"
                        ext = "jpg"
                    }
                }
                guard let bytes = data else { return ["ok": true, "image": NSNull()] }
                return [
                    "ok": true,
                    "image": [
                        "dataUrl": "data:\(mime);base64,\(bytes.base64EncodedString())",
                        "mime": mime,
                        "name": "pasted-image.\(ext)",
                        "size": bytes.count,
                    ] as [String: Any],
                ] as [String: Any]
            }
        default:
            return NSNull()
        }
    }

    // MARK: - Models & key helpers

    private static func deviceModelIdentifier() -> String {
        if let simulated = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"],
           !simulated.isEmpty {
            return simulated
        }
        var info = utsname()
        guard uname(&info) == 0 else { return "" }
        return withUnsafePointer(to: &info.machine) {
            $0.withMemoryRebound(to: CChar.self, capacity: 1) {
                String(cString: $0)
            }
        }
    }

    private static func parseErrorBody(_ data: Data, fallback: String) -> (message: String, code: String) {
        let raw = String(decoding: data, as: UTF8.self)
        var message = ""
        var code = ""
        if let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            if let error = json["error"] as? [String: Any] {
                message = error["message"] as? String ?? ""
                code = error["code"] as? String ?? error["type"] as? String ?? ""
            }
            if message.isEmpty { message = json["message"] as? String ?? "" }
        }
        if message.isEmpty {
            let stripped = raw
                .replacingOccurrences(of: "<[^>]*>", with: " ", options: .regularExpression)
                .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            message = String(stripped.prefix(280))
            if message.isEmpty { message = fallback.isEmpty ? "The request failed." : fallback }
        }
        return (message, code)
    }

    private func fetchJSON(url: URL, headers: [String: String], timeout: TimeInterval) async throws -> (status: Int, data: Data) {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = timeout
        config.timeoutIntervalForResource = timeout
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        let session = URLSession(configuration: config)
        defer { session.finishTasksAndInvalidate() }
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        for (key, value) in headers {
            request.setValue(value, forHTTPHeaderField: key)
        }
        let (data, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        return (status, data)
    }

    private func listModels(payload: [String: Any]) async -> [String: Any] {
        let base: String
        do {
            base = try ApiConfig.normalizeApiBase(payload["apiBase"])
        } catch {
            return ["ok": false, "status": 0, "error": error.localizedDescription]
        }
        var headers = ["Accept": "application/json"]
        let stored = KeychainStore.load()
        let apiKey = stored.ok ? stored.key.trimmingCharacters(in: .whitespacesAndNewlines) : ""
        if !apiKey.isEmpty { headers["Authorization"] = "Bearer \(apiKey)" }
        guard let url = URL(string: base + "/models") else {
            return ["ok": false, "status": 0, "error": "That API base URL is not valid."]
        }
        do {
            let result = try await fetchJSON(url: url, headers: headers, timeout: 15)
            if result.status < 200 || result.status >= 300 {
                let error = Self.parseErrorBody(result.data, fallback: "The request failed.")
                return ["ok": false, "status": result.status, "error": error.message]
            }
            if let json = try? JSONSerialization.jsonObject(with: result.data) as? [String: Any],
               let data = json["data"] as? [Any] {
                return ["ok": true, "data": data]
            }
            return ["ok": true, "data": [Any]()]
        } catch {
            return ["ok": false, "status": 0, "error": error.localizedDescription]
        }
    }

    private func listLocalModels(portValue: Any?) async -> [String: Any] {
        let rawString: String
        if let string = portValue as? String {
            rawString = string.trimmingCharacters(in: .whitespacesAndNewlines)
        } else if let number = portValue as? NSNumber {
            rawString = number.stringValue
        } else {
            rawString = ""
        }
        if rawString.isEmpty {
            return ["ok": true, "data": [Any](), "port": NSNull()]
        }
        guard let port = ApiConfig.parseLocalPort(rawString) else {
            return ["ok": false, "status": 0, "error": "Invalid local server port."]
        }
        let base = ApiConfig.localApiBase(port: port)
        guard let url = URL(string: base + "/models") else {
            return ["ok": false, "status": 0, "error": "Could not reach local inference server."]
        }
        do {
            let result = try await fetchJSON(url: url, headers: ["Accept": "application/json"], timeout: 3)
            if result.status < 200 || result.status >= 300 {
                let error = Self.parseErrorBody(result.data, fallback: "The request failed.")
                return ["ok": false, "status": result.status, "error": error.message]
            }
            if let json = try? JSONSerialization.jsonObject(with: result.data) as? [String: Any] {
                if let data = json["data"] as? [Any] {
                    return ["ok": true, "data": data, "port": port]
                }
                if let models = json["models"] as? [Any] {
                    return ["ok": true, "data": models, "port": port]
                }
            }
            return ["ok": true, "data": [Any](), "port": port]
        } catch {
            return ["ok": false, "status": 0, "error": "Could not reach local inference server."]
        }
    }

    private func extractPdf(base64: String) -> [String: Any] {
        guard let data = Data(base64Encoded: base64) else {
            return ["ok": false, "code": "pdf_invalid", "message": "That PDF could not be read."]
        }
        do {
            return try PDFService.extractPdf(data: data)
        } catch let error as PdfError {
            return ["ok": false, "code": error.code, "message": error.message]
        } catch {
            return [
                "ok": false,
                "code": "pdf_invalid",
                "message": "Could not read that PDF. It may be damaged or use an unsupported format.",
            ]
        }
    }

    // MARK: - Tools

    private static func boolValue(_ value: Any?, default defaultValue: Bool) -> Bool {
        if let bool = value as? Bool { return bool }
        if let number = value as? NSNumber { return number.boolValue }
        if let string = value as? String {
            if string == "true" { return true }
            if string == "false" { return false }
        }
        return defaultValue
    }

    private func toolsList(payload: [String: Any]) -> [String: Any] {
        do {
            _ = try workspace.initialize()
            let allowFiles = Self.boolValue(payload["allowFiles"], default: true)
            let allowWeb = Self.boolValue(payload["allowWeb"], default: true)
            let allowAgent = Self.boolValue(payload["allowAgent"], default: false)
            return [
                "ok": true,
                "workspace": Self.webDirectory,
                "definitions": ToolCatalog.definitions(allowFiles: allowFiles, allowWeb: allowWeb, allowAgent: allowAgent),
            ]
        } catch {
            return ["ok": false, "error": "Could not prepare the workspace directory."]
        }
    }

    private func toolsExecute(payload: [String: Any]) async -> [String: Any] {
        let name = payload["name"] as? String ?? ""
        let callId = payload["callId"] as? String ?? ""
        let allowFiles = Self.boolValue(payload["allowFiles"], default: true)
        let allowWeb = Self.boolValue(payload["allowWeb"], default: true)
        let token = CancellationToken()
        if !callId.isEmpty {
            stateLock.lock()
            activeTools[callId] = token
            stateLock.unlock()
        }
        defer {
            if !callId.isEmpty {
                stateLock.lock()
                activeTools.removeValue(forKey: callId)
                stateLock.unlock()
            }
        }
        do {
            _ = try workspace.initialize()
        } catch {
            return ["ok": false, "error": "Could not prepare the workspace directory."]
        }
        return await ToolRunner.execute(
            name: name,
            rawArguments: payload["arguments"],
            allowFiles: allowFiles,
            allowWeb: allowWeb,
            workspace: workspace,
            cancel: token
        )
    }

    private func toolsCancel(callId: String) -> Bool {
        stateLock.lock()
        let token = activeTools[callId]
        stateLock.unlock()
        token?.cancel()
        return token != nil
    }

    // MARK: - Workspace

    private func isAcceptedWorkspaceValue(_ value: Any?) -> Bool {
        let text = (value as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { return true }
        let accepted: Set<String> = [
            "~/Documents/isochat",
            "~/Documents/isochat/Workspace",
            "Files › isochat",
            "Files/isochat",
            Self.webDirectory.lowercased(),
            "isochat",
            "On My iPhone/isochat",
            "On My iPad/isochat",
            "Workspace",
            "Workspace/",
            "Files › isochat › Workspace",
            "Files/isochat/Workspace",
            "On My iPhone/isochat/Workspace",
            "On My iPad/isochat/Workspace",
            "isoquant/Workspace",
            "isoquant/Workspace/",
            "Files › isochat › isoquant › Workspace",
            workspace.root,
            workspace.realRoot ?? "",
        ]
        return accepted.contains(text) || accepted.contains(text.lowercased())
    }

    private func checkWorkspace(value: Any?) -> [String: Any] {
        guard isAcceptedWorkspaceValue(value) else {
            return [
                "ok": false,
                "error": "On iOS, the workspace is always the Workspace folder inside the isochat folder in the Files app.",
            ]
        }
        return ["ok": true, "workspace": Self.webDirectory, "warning": ""]
    }

    private func setWorkspace(value: Any?) -> [String: Any] {
        guard isAcceptedWorkspaceValue(value) else {
            return [
                "ok": false,
                "error": "On iOS, the workspace is always the Workspace folder inside the isochat folder in the Files app.",
            ]
        }
        do {
            _ = try workspace.initialize()
            return ["ok": true, "workspace": Self.webDirectory, "warning": ""]
        } catch {
            return ["ok": false, "error": "Could not prepare the workspace folder."]
        }
    }

    private func openWorkspaceFileUrl(_ rawUrl: String) async -> [String: Any] {
        guard let url = URL(string: rawUrl), url.scheme?.lowercased() == "file" else {
            return ["ok": false, "error": "Only workspace file links can be opened."]
        }
        do {
            let realRoot = try workspace.initialize()
            let root = workspace.root
            let targetPath = url.path
            var rel = ""
            if targetPath == realRoot || targetPath.hasPrefix(realRoot + "/") {
                rel = String(targetPath.dropFirst(realRoot.count))
                if rel.hasPrefix("/") { rel.removeFirst() }
            } else if targetPath == root || targetPath.hasPrefix(root + "/") {
                rel = String(targetPath.dropFirst(root.count))
                if rel.hasPrefix("/") { rel.removeFirst() }
            } else if targetPath.hasSuffix("/Documents/Workspace") {
                rel = ""
            } else if let range = targetPath.range(of: "/Documents/Workspace/") {
                rel = String(targetPath[range.upperBound...])
            } else if let range = targetPath.range(of: "/Documents/") {
                rel = String(targetPath[range.upperBound...])
            }
            if rel.isEmpty || rel == ".." || rel.hasPrefix("../") {
                return ["ok": false, "error": "That file is outside the workspace."]
            }
            var resolved = try workspace.resolveExisting(rel, allowRoot: false)
            var attrs: [FileAttributeKey: Any]? = try? FileManager.default.attributesOfItem(atPath: resolved.abs)
            if (attrs?[.type] as? FileAttributeType) == .typeDirectory {
                let indexRel = resolved.rel.isEmpty ? "index.html" : resolved.rel + "/index.html"
                guard let indexResolved = try? workspace.resolveExisting(indexRel, allowRoot: false) else {
                    return ["ok": false, "error": "That folder does not contain an index.html file."]
                }
                resolved = indexResolved
                attrs = try? FileManager.default.attributesOfItem(atPath: resolved.abs)
            }
            guard let attrs else {
                return ["ok": false, "error": "That file is outside the workspace."]
            }
            if (attrs[.type] as? FileAttributeType) != .typeRegular {
                return ["ok": false, "error": "Only files can be opened from the workspace."]
            }
            let links = (attrs[.referenceCount] as? NSNumber)?.uint64Value ?? 1
            if links > 1 {
                return ["ok": false, "error": "Hard-linked files cannot be opened from the workspace."]
            }
            let permissions = (attrs[.posixPermissions] as? NSNumber)?.uint16Value ?? 0
            let ext = ("." + (resolved.abs as NSString).pathExtension.lowercased())
            if (permissions & 0o111) != 0 || ToolRunner.blockedOpenExtensions.contains(ext) {
                return ["ok": false, "error": "Executable or script files cannot be opened from a link."]
            }
            let fileURL = URL(fileURLWithPath: resolved.abs)
            await MainActor.run { [weak self] in
                self?.presenter?.presentDocument(url: fileURL)
            }
            return ["ok": true, "path": resolved.rel]
        } catch let error as WorkspaceError {
            return ["ok": false, "error": error.message]
        } catch {
            return ["ok": false, "error": "Could not open that workspace file."]
        }
    }

    private func handleNotificationOpen(_ rawChatId: String) {
        let chatId = rawChatId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !chatId.isEmpty else { return }
        let deliver: () -> Void = { [weak self] in
            guard let self = self else { return }
            guard let webView = self.webView,
                  let data = try? JSONSerialization.data(withJSONObject: ["chatId": chatId]),
                  let json = String(data: data, encoding: .utf8) else {
                self.stateLock.lock()
                self.pendingNotificationChatId = chatId
                self.stateLock.unlock()
                return
            }
            let js = "window.__isochatNotificationClick(\(Self.jsString(json)));"
            webView.evaluateJavaScript(js) { [weak self] _, error in
                guard error != nil, let self = self else { return }
                self.stateLock.lock()
                self.pendingNotificationChatId = chatId
                self.stateLock.unlock()
            }
        }
        if Thread.isMainThread {
            deliver()
        } else {
            DispatchQueue.main.async(execute: deliver)
        }
    }

    private func openExternal(_ rawUrl: String) async -> Bool {
        guard let url = URL(string: rawUrl),
              let scheme = url.scheme?.lowercased(),
              ["https", "http", "mailto"].contains(scheme) else {
            return false
        }
        return await withCheckedContinuation { continuation in
            DispatchQueue.main.async {
                UIApplication.shared.open(url, options: [:]) { success in
                    continuation.resume(returning: success)
                }
            }
        }
    }
}
