import Foundation
import Network
import UniformTypeIdentifiers

/// Tiny loopback HTTP server that serves the bundled renderer from
/// http://127.0.0.1:<port>/index.html. Using a real loopback HTTP origin
/// (instead of file://) gives WKWebView persistent localStorage and IndexedDB,
/// while the renderer CSP keeps the page itself from making network requests.
final class LocalWebServer {
    enum ServerError: LocalizedError {
        case missingWebDirectory
        case startupFailed(String)
        case portInUse(UInt16)
        case timeout

        var errorDescription: String? {
            switch self {
            case .missingWebDirectory: return "The bundled web assets are missing."
            case .startupFailed(let reason): return "Could not start the local web server: \(reason)"
            case .portInUse(let port):
                return "Could not open local storage because port \(port) is already in use. Close any other copy of isochat or restart the device, then try again."
            case .timeout: return "Timed out starting the local web server."
            }
        }
    }

    /// A stable port keeps the page origin (and therefore localStorage and
    /// IndexedDB) the same across launches. Never fall back to a random port:
    /// a different port is a different origin and makes existing data look lost.
    static let preferredPort = NWEndpoint.Port(rawValue: 47823)!

    private final class Attempt {
        let semaphore = DispatchSemaphore(value: 0)
        var result: Result<UInt16, ServerError>?
    }

    private static var sharedInstance: LocalWebServer?
    private static let sharedLock = NSLock()

    /// One server is shared by the foreground web view and the background cron
    /// runner so both load the same origin (and therefore localStorage/IndexedDB).
    static func shared() throws -> LocalWebServer {
        sharedLock.lock()
        defer { sharedLock.unlock() }
        if let existing = sharedInstance { return existing }
        let server = try LocalWebServer()
        sharedInstance = server
        return server
    }

    private let webRoot: URL
    private let queue = DispatchQueue(label: "ai.isoquant.isochat.webserver")
    private let startLock = NSRecursiveLock()
    private var listener: NWListener?
    private var started = false
    private var boundPort: UInt16?

    var currentPort: UInt16? { boundPort }

    init() throws {
        guard let root = Bundle.main.url(forResource: "Web", withExtension: nil) else {
            throw ServerError.missingWebDirectory
        }
        self.webRoot = root
    }

    /// Starts the server and returns the index.html URL.
    func start() throws -> URL {
        startLock.lock()
        defer { startLock.unlock() }
        if started, let port = boundPort, listener?.state == .ready {
            return URL(string: "http://127.0.0.1:\(port)/index.html")!
        }
        if started {
            listener?.cancel()
            listener = nil
            started = false
            boundPort = nil
        }
        var lastError: ServerError = .timeout
        // Retry briefly in case a previous listener is still being torn down
        // during an update or immediate relaunch.
        for attempt in 0..<5 {
            do {
                let port = try startListener(on: Self.preferredPort)
                started = true
                boundPort = port
                return URL(string: "http://127.0.0.1:\(port)/index.html")!
            } catch let error as ServerError {
                lastError = error
            } catch {
                lastError = .startupFailed(error.localizedDescription)
            }
            if attempt < 4 {
                Thread.sleep(forTimeInterval: 0.25)
            }
        }
        throw lastError
    }

    /// Tears down the current listener and starts a fresh one. Used when the
    /// app resumes and the old loopback listener may be dead even though
    /// Network.framework has not reported a state change.
    func restart() throws -> URL {
        startLock.lock()
        defer { startLock.unlock() }
        listener?.cancel()
        listener = nil
        started = false
        boundPort = nil
        return try start()
    }

    private func startListener(on port: NWEndpoint.Port) throws -> UInt16 {
        let parameters = NWParameters.tcp
        parameters.allowLocalEndpointReuse = true
        parameters.requiredLocalEndpoint = NWEndpoint.hostPort(
            host: NWEndpoint.Host("127.0.0.1"),
            port: port
        )
        let listener: NWListener
        do {
            listener = try NWListener(using: parameters)
        } catch {
            throw ServerError.startupFailed(error.localizedDescription)
        }
        let attempt = Attempt()
        listener.stateUpdateHandler = { [weak self] state in
            guard let self else { return }
            switch state {
            case .ready:
                if let assigned = listener.port {
                    self.settle(attempt, .success(assigned.rawValue))
                } else {
                    self.settle(attempt, .failure(.startupFailed("No listening port was assigned.")))
                }
            case .failed(let error):
                self.settle(attempt, .failure(.startupFailed(error.localizedDescription)))
                self.markStopped(listener)
            case .cancelled:
                self.settle(attempt, .failure(.startupFailed("The listener was cancelled.")))
                self.markStopped(listener)
            default:
                break
            }
        }
        listener.newConnectionHandler = { [weak self] connection in
            self?.handle(connection: connection)
        }
        listener.start(queue: queue)
        if attempt.semaphore.wait(timeout: .now() + 5) == .timedOut {
            listener.cancel()
            throw ServerError.timeout
        }
        switch attempt.result {
        case .success(let assigned):
            self.listener = listener
            return assigned
        case .failure(let error):
            listener.cancel()
            throw error
        case .none:
            listener.cancel()
            throw ServerError.timeout
        }
    }

    private func settle(_ attempt: Attempt, _ result: Result<UInt16, ServerError>) {
        queue.async {
            guard attempt.result == nil else { return }
            attempt.result = result
            attempt.semaphore.signal()
        }
    }

    private func markStopped(_ listener: NWListener) {
        // A listener can fail or be cancelled while the app is suspended. Clear
        // the cached state so the next start() creates a fresh listener instead
        // of handing back a dead loopback URL.
        queue.async { [weak self] in
            guard let self else { return }
            self.startLock.lock()
            if self.listener === listener {
                self.listener = nil
                self.started = false
                self.boundPort = nil
            }
            self.startLock.unlock()
        }
    }

    private func handle(connection: NWConnection) {
        connection.start(queue: queue)
        var buffer = Data()
        func receive() {
            connection.receive(minimumIncompleteLength: 1, maximumLength: 32 * 1024) { [weak self] data, _, isComplete, error in
                guard let self = self else {
                    connection.cancel()
                    return
                }
                if let data = data { buffer.append(data) }
                if let range = buffer.range(of: Data("\r\n\r\n".utf8)) {
                    let headerData = buffer.subdata(in: 0..<range.lowerBound)
                    self.respond(connection: connection, headerData: headerData)
                    return
                }
                if buffer.count > 32 * 1024 || isComplete || error != nil {
                    self.send(connection: connection, status: "400 Bad Request", body: Data())
                    return
                }
                receive()
            }
        }
        receive()
    }

    private func respond(connection: NWConnection, headerData: Data) {
        guard let request = String(data: headerData, encoding: .utf8) else {
            send(connection: connection, status: "400 Bad Request", body: Data())
            return
        }
        let lines = request.components(separatedBy: "\r\n")
        guard let requestLine = lines.first else {
            send(connection: connection, status: "400 Bad Request", body: Data())
            return
        }
        let parts = requestLine.split(separator: " ")
        guard parts.count >= 2 else {
            send(connection: connection, status: "400 Bad Request", body: Data())
            return
        }
        let method = String(parts[0])
        guard method == "GET" || method == "HEAD" else {
            send(connection: connection, status: "405 Method Not Allowed", body: Data())
            return
        }
        var rawPath = String(parts[1])
        if let question = rawPath.firstIndex(of: "?") {
            rawPath = String(rawPath[..<question])
        }
        if let hash = rawPath.firstIndex(of: "#") {
            rawPath = String(rawPath[..<hash])
        }
        let decoded = rawPath.removingPercentEncoding ?? rawPath
        var relative = decoded
        while relative.hasPrefix("/") { relative.removeFirst() }
        if relative.isEmpty { relative = "index.html" }
        if relative.hasSuffix("/") { relative += "index.html" }
        let components = relative.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        if components.isEmpty || components.contains("..") || components.contains(".") || components.contains("") {
            send(connection: connection, status: "403 Forbidden", body: Data())
            return
        }
        let fileURL = components.reduce(webRoot) { url, component in
            url.appendingPathComponent(component)
        }
        guard let data = try? Data(contentsOf: fileURL) else {
            send(connection: connection, status: "404 Not Found", body: Data())
            return
        }
        let mime = Self.mimeType(for: fileURL.pathExtension.lowercased())
        send(
            connection: connection,
            status: "200 OK",
            body: method == "HEAD" ? Data() : data,
            contentType: mime,
            contentLength: data.count
        )
    }

    private func send(
        connection: NWConnection,
        status: String,
        body: Data,
        contentType: String = "text/plain; charset=utf-8",
        contentLength: Int? = nil
    ) {
        let length = contentLength ?? body.count
        var header = "HTTP/1.1 \(status)\r\n"
        header += "Content-Type: \(contentType)\r\n"
        header += "Content-Length: \(length)\r\n"
        header += "Cache-Control: no-store\r\n"
        header += "Connection: close\r\n"
        header += "\r\n"
        var payload = Data(header.utf8)
        payload.append(body)
        connection.send(content: payload, completion: .contentProcessed { _ in
            connection.cancel()
        })
    }

    private static func mimeType(for ext: String) -> String {
        switch ext {
        case "html", "htm": return "text/html; charset=utf-8"
        case "js", "mjs": return "text/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json": return "application/json; charset=utf-8"
        case "svg": return "image/svg+xml"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "webp": return "image/webp"
        case "woff2": return "font/woff2"
        case "ttf": return "font/ttf"
        case "txt", "md": return "text/plain; charset=utf-8"
        default:
            if let type = UTType(filenameExtension: ext), let mime = type.preferredMIMEType {
                return mime
            }
            return "application/octet-stream"
        }
    }
}
