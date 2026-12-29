import Foundation

/// Streams /chat/completions over URLSession and forwards SSE chunks to the
/// renderer through the bridge, mirroring main.js.
final class ChatStreamRequest: NSObject, URLSessionDataDelegate {
    private let id: String
    private let payload: [String: Any]
    private let send: ([String: Any]) -> Void
    private let onFinish: () -> Void
    private var session: URLSession?
    private var task: URLSessionDataTask?
    private var responseStatus = 0
    private var responseStatusText = ""
    private var requestId = ""
    private var errorBody = Data()
    private var pendingText = Data()
    private var finished = false
    private var aborted = false
    private var backgroundPaused = false
    private let lock = NSLock()

    init(id: String, payload: [String: Any], send: @escaping ([String: Any]) -> Void, onFinish: @escaping () -> Void) {
        self.id = id
        self.payload = payload
        self.send = send
        self.onFinish = onFinish
        super.init()
    }

    func start() {
        let base: String
        let isLocal: Bool
        do {
            let localPort = ApiConfig.parseLocalPort(payload["localPort"])
            if let port = localPort {
                base = ApiConfig.localApiBase(port: port)
                isLocal = true
            } else {
                base = try ApiConfig.normalizeApiBase(payload["apiBase"])
                isLocal = false
            }
        } catch {
            finishWithError(status: 0, code: "", message: error.localizedDescription)
            return
        }

        var apiKey = ""
        if !isLocal {
            let stored = KeychainStore.load()
            if !stored.ok {
                finishWithError(status: 401, code: "missing_api_key", message: stored.message ?? "Add your Isoquant API key in Settings.")
                return
            }
            apiKey = stored.key.trimmingCharacters(in: .whitespacesAndNewlines)
            if apiKey.isEmpty {
                finishWithError(status: 401, code: "missing_api_key", message: "Add your Isoquant API key in Settings.")
                return
            }
        }

        guard let url = URL(string: base + "/chat/completions") else {
            finishWithError(status: 0, code: "", message: "That API base URL is not valid.")
            return
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        if !isLocal {
            request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
            request.setValue("required", forHTTPHeaderField: "Isoquant-ZDR")
        }
        let body = (payload["body"] as? [String: Any]) ?? [:]
        do {
            request.httpBody = try JSONSerialization.data(withJSONObject: body, options: [])
        } catch {
            finishWithError(status: 0, code: "", message: "Could not encode the request.")
            return
        }

        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 60 * 60 * 24
        config.timeoutIntervalForResource = 60 * 60 * 24 * 7
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        let queue = OperationQueue()
        queue.maxConcurrentOperationCount = 1
        queue.name = "ai.isoquant.isochat.chat"
        let session = URLSession(configuration: config, delegate: self, delegateQueue: queue)
        self.session = session
        let task = session.dataTask(with: request)
        self.task = task
        task.resume()
    }

    func cancel() {
        lock.lock()
        aborted = true
        lock.unlock()
        task?.cancel()
    }

    /// Cancels the connection when the app runs out of background execution
    /// time, marking it so the renderer can resume the turn on foreground.
    func pauseForBackground() {
        lock.lock()
        aborted = true
        backgroundPaused = true
        lock.unlock()
        task?.cancel()
    }

    private func sendEvent(_ event: [String: Any]) {
        send(event)
    }

    private func finish(_ event: [String: Any]) {
        lock.lock()
        if finished {
            lock.unlock()
            return
        }
        finished = true
        lock.unlock()
        sendEvent(event)
        session?.finishTasksAndInvalidate()
        session = nil
        onFinish()
    }

    private func finishWithError(status: Int, code: String, message: String) {
        var event: [String: Any] = ["type": "error", "status": status, "message": message]
        if !code.isEmpty { event["code"] = code }
        if !requestId.isEmpty { event["requestId"] = requestId }
        finish(event)
    }

    // MARK: - URLSessionDataDelegate

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        if let http = response as? HTTPURLResponse {
            responseStatus = http.statusCode
            responseStatusText = HTTPURLResponse.localizedString(forStatusCode: http.statusCode)
            requestId = http.value(forHTTPHeaderField: "x-request-id")
                ?? http.value(forHTTPHeaderField: "request-id")
                ?? ""
        } else {
            responseStatus = 0
        }
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        if responseStatus >= 200 && responseStatus < 300 {
            let text = decodeStreaming(data, final: false)
            if !text.isEmpty {
                sendEvent(["type": "chunk", "data": text])
            }
        } else {
            if errorBody.count < 1024 * 1024 {
                errorBody.append(data)
            }
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let error = error {
            lock.lock()
            let wasAborted = aborted
            let wasBackgroundPaused = backgroundPaused
            lock.unlock()
            if wasBackgroundPaused {
                finish(["type": "done", "aborted": true, "backgroundPaused": true])
                return
            }
            if wasAborted {
                finish(["type": "done", "aborted": true])
                return
            }
            let nsError = error as NSError
            if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled {
                finish(["type": "done", "aborted": true])
                return
            }
            let underlying = nsError.userInfo[NSUnderlyingErrorKey] as? NSError
            let connectionLost = (nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorNetworkConnectionLost)
                || (underlying?.domain == "kCFErrorDomainCFNetwork" && underlying?.code == -1005)
                || (underlying?.domain == NSURLErrorDomain && underlying?.code == NSURLErrorNetworkConnectionLost)
            let detail: String
            if connectionLost {
                detail = "Network connection was interrupted. If the app was in the background, tap Try again to continue."
            } else if let underlying {
                detail = "Network error: \(underlying.localizedDescription)"
            } else {
                detail = "Network error: \(nsError.localizedDescription)"
            }
            finishWithError(status: 0, code: "", message: detail)
            return
        }
        if responseStatus >= 200 && responseStatus < 300 {
            let tail = decodeStreaming(Data(), final: true)
            if !tail.isEmpty {
                sendEvent(["type": "chunk", "data": tail])
            }
            var event: [String: Any] = ["type": "done", "aborted": false]
            if !requestId.isEmpty { event["requestId"] = requestId }
            finish(event)
            return
        }
        let parsed = readErrorFromBody(errorBody, statusText: responseStatusText)
        finishWithError(status: responseStatus, code: parsed.code, message: parsed.message)
    }

    // MARK: - Helpers

    private func decodeStreaming(_ data: Data, final: Bool) -> String {
        pendingText.append(data)
        if pendingText.isEmpty { return "" }
        if final {
            let text = String(decoding: pendingText, as: UTF8.self)
            pendingText.removeAll()
            return text
        }
        if pendingText.count > 64 * 1024 {
            // Invalid UTF-8 in a very large pending buffer; fall back to lossy.
            let text = String(decoding: pendingText, as: UTF8.self)
            pendingText.removeAll()
            return text
        }
        if let text = String(data: pendingText, encoding: .utf8) {
            pendingText.removeAll()
            return text
        }
        let maxTrim = min(3, pendingText.count)
        if maxTrim > 0 {
            for trim in 1...maxTrim {
                let end = pendingText.index(pendingText.endIndex, offsetBy: -trim)
                let prefix = pendingText[pendingText.startIndex..<end]
                if let text = String(data: prefix, encoding: .utf8) {
                    pendingText = Data(pendingText[end...])
                    return text
                }
            }
        }
        return ""
    }

    private func readErrorFromBody(_ data: Data, statusText: String) -> (message: String, code: String) {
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
            let clipped = String(stripped.prefix(280))
            message = !clipped.isEmpty ? clipped : (statusText.isEmpty ? "The request failed." : statusText)
        }
        return (message, code)
    }
}
