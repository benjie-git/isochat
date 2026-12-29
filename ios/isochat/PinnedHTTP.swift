import Foundation
import Network
import Security
import Darwin

/// SSRF-safe HTTP client for the web tools. DNS is resolved once, private and
/// special-use addresses are rejected, and the connection is pinned to one of
/// the validated IP addresses via Network.framework (with the original host
/// used for the Host header and TLS SNI). Redirects are re-validated per hop.
enum PinnedHTTP {
    static let maxRedirects = 5

    struct ResolvedAddress {
        let address: String
        let family: Int32
    }

    struct Response {
        let status: Int
        let statusText: String
        let headers: [String: String]
        let truncated: Bool

        var ok: Bool { status >= 200 && status < 300 }
        func header(_ name: String) -> String? { headers[name.lowercased()] }
    }

    // MARK: - Address safety

    static func isPrivateIPv4(_ ip: String) -> Bool {
        let parts = ip.split(separator: ".").compactMap { Int($0) }
        if parts.count != 4 || parts.contains(where: { $0 < 0 || $0 > 255 }) { return true }
        let a = parts[0], b = parts[1], c = parts[2]
        if a == 0 || a == 10 || a == 127 { return true }
        if a == 100 && b >= 64 && b <= 127 { return true }
        if a == 169 && b == 254 { return true }
        if a == 172 && b >= 16 && b <= 31 { return true }
        if a == 192 && b == 168 { return true }
        if a == 192 && b == 0 && c == 0 { return true }
        if a == 198 && (b == 18 || b == 19) { return true }
        if a >= 224 { return true }
        return false
    }

    static func isPrivateIPv6(_ ip: String) -> Bool {
        var raw = [UInt8](repeating: 0, count: 16)
        let bare = ip.split(separator: "%").first.map(String.init) ?? ip
        if inet_pton(AF_INET6, bare, &raw) != 1 { return true }
        let g: [UInt16] = (0..<8).map { UInt16(raw[$0 * 2]) << 8 | UInt16(raw[$0 * 2 + 1]) }
        let allZeroPrefix6 = g[0] == 0 && g[1] == 0 && g[2] == 0 && g[3] == 0 && g[4] == 0 && g[5] == 0
        if allZeroPrefix6 && g[6] == 0 && (g[7] == 0 || g[7] == 1) { return true }
        func ipv4(_ hi: UInt16, _ lo: UInt16) -> String {
            "\(hi >> 8).\(hi & 255).\(lo >> 8).\(lo & 255)"
        }
        if allZeroPrefix6 {
            return isPrivateIPv4(ipv4(g[6], g[7]))
        }
        if g[0] == 0 && g[1] == 0 && g[2] == 0 && g[3] == 0 && g[4] == 0 && g[5] == 0xffff {
            return isPrivateIPv4(ipv4(g[6], g[7]))
        }
        if g[0] == 0 && g[1] == 0 && g[2] == 0 && g[3] == 0 && g[4] == 0xffff && g[5] == 0 {
            return isPrivateIPv4(ipv4(g[6], g[7]))
        }
        if (g[0] & 0xfe00) == 0xfc00 { return true }
        if (g[0] & 0xffc0) == 0xfe80 { return true }
        if (g[0] & 0xffc0) == 0xfec0 { return true }
        if (g[0] & 0xff00) == 0xff00 { return true }
        if g[0] == 0x0064 && g[1] == 0xff9b && ((g[2] == 0 && g[3] == 0 && g[4] == 0 && g[5] == 0) || g[2] == 0x0001) {
            return true
        }
        if g[0] == 0x0100 && g[1] == 0 && g[2] == 0 && g[3] == 0 { return true }
        if g[0] == 0x2001 && g[1] == 0x0db8 { return true }
        return false
    }

    static func ipFamily(_ address: String) -> Int32 {
        var v4 = in_addr()
        if inet_pton(AF_INET, address, &v4) == 1 { return AF_INET }
        var v6 = in6_addr()
        if inet_pton(AF_INET6, address, &v6) == 1 { return AF_INET6 }
        return 0
    }

    static func isPrivateAddress(_ address: String) -> Bool {
        let bare = address.split(separator: "%").first.map(String.init) ?? address
        let family = ipFamily(bare)
        if family == AF_INET { return isPrivateIPv4(bare) }
        if family == AF_INET6 { return isPrivateIPv6(bare) }
        return true
    }

    static func resolveSafe(_ rawUrl: String) throws -> (url: URL, addresses: [ResolvedAddress]) {
        let trimmed = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed), let scheme = url.scheme?.lowercased() else {
            throw ToolError("Invalid URL.")
        }
        guard scheme == "http" || scheme == "https" else {
            throw ToolError("Only http:// and https:// URLs are allowed.")
        }
        if url.user != nil || url.password != nil {
            throw ToolError("URLs with embedded credentials are not allowed.")
        }
        guard let rawHost = url.host else {
            throw ToolError("URL has no hostname.")
        }
        var host = rawHost.lowercased()
        if host.hasPrefix("[") && host.hasSuffix("]") {
            host.removeFirst()
            host.removeLast()
        }
        while host.hasSuffix(".") { host.removeLast() }
        if host.isEmpty { throw ToolError("URL has no hostname.") }
        if host == "localhost" || host.hasSuffix(".localhost") || host.hasSuffix(".local")
            || host.hasSuffix(".internal") || host.hasSuffix(".home.arpa")
            || host == "metadata.google.internal" {
            throw ToolError("Local and private network addresses are blocked.")
        }
        let family = ipFamily(host)
        if family != 0 {
            if isPrivateAddress(host) {
                throw ToolError("Local and private network addresses are blocked.")
            }
            return (url, [ResolvedAddress(address: host, family: family)])
        }
        let port = UInt16(url.port ?? (scheme == "https" ? 443 : 80))
        let addresses: [ResolvedAddress]
        do {
            addresses = try lookup(host: host, port: port)
        } catch {
            throw ToolError("Could not resolve host \(host): \(error.localizedDescription)")
        }
        if addresses.isEmpty {
            throw ToolError("Could not resolve host \(host).")
        }
        if addresses.contains(where: { isPrivateAddress($0.address) }) {
            throw ToolError("Host resolves to a local or private network address; blocked.")
        }
        return (url, addresses)
    }

    private static func lookup(host: String, port: UInt16) throws -> [ResolvedAddress] {
        var hints = addrinfo()
        hints.ai_family = AF_UNSPEC
        hints.ai_socktype = SOCK_STREAM
        var result: UnsafeMutablePointer<addrinfo>?
        let status = getaddrinfo(host, String(port), &hints, &result)
        if status != 0 {
            let message = String(cString: gai_strerror(status))
            throw ToolError(message)
        }
        defer { freeaddrinfo(result) }
        var out: [ResolvedAddress] = []
        var cursor = result
        while let info = cursor {
            var hostBuffer = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            let nameStatus = getnameinfo(
                info.pointee.ai_addr,
                info.pointee.ai_addrlen,
                &hostBuffer,
                socklen_t(hostBuffer.count),
                nil,
                0,
                NI_NUMERICHOST
            )
            if nameStatus == 0 {
                let address = String(cString: hostBuffer)
                if !out.contains(where: { $0.address == address }) {
                    out.append(ResolvedAddress(address: address, family: info.pointee.ai_family))
                }
            }
            cursor = info.pointee.ai_next
        }
        return out
    }

    // MARK: - Public fetch

    /// Performs a GET request with redirect handling, returning the final
    /// response. Body chunks are delivered to `onBody` as they arrive (only for
    /// the final, non-redirect response).
    static func fetchPublicResponse(
        rawUrl: String,
        headers: [String: String],
        timeoutMs: Double,
        timeoutLabel: String,
        cancel: CancellationToken?,
        maxBytes: Int,
        onBody: @escaping (Data) throws -> Void
    ) throws -> (response: Response, url: URL) {
        func origin(_ url: URL) -> String {
            let scheme = url.scheme?.lowercased() ?? ""
            let host = url.host?.lowercased() ?? ""
            let port = url.port ?? (scheme == "https" ? 443 : 80)
            return "\(scheme)://\(host):\(port)"
        }
        var requestHeaders = headers
        var resolved = try resolveSafe(rawUrl)
        for hop in 0...maxRedirects {
            if cancel?.isCancelled == true { throw ToolError("Aborted.") }
            var response: Response?
            var lastError: Error?
            for address in resolved.addresses {
                if cancel?.isCancelled == true { throw ToolError("Aborted.") }
                let request = PinnedRequest(
                    url: resolved.url,
                    address: address,
                    headers: requestHeaders,
                    timeout: timeoutMs / 1000,
                    timeoutLabel: timeoutLabel,
                    maxBytes: maxBytes,
                    cancel: cancel,
                    onBody: onBody
                )
                do {
                    response = try request.run()
                    break
                } catch {
                    lastError = error
                    if cancel?.isCancelled == true { throw error }
                }
            }
            guard let response else {
                throw lastError ?? ToolError("Network error: could not connect to the server.")
            }
            if [301, 302, 303, 307, 308].contains(response.status) {
                guard let location = response.header("location"), !location.isEmpty else {
                    throw ToolError("HTTP \(response.status) redirect without a Location header.")
                }
                if hop == maxRedirects {
                    throw ToolError("Too many redirects (max \(maxRedirects)).")
                }
                guard let next = URL(string: location, relativeTo: resolved.url)?.absoluteURL else {
                    throw ToolError("Redirect returned an invalid URL.")
                }
                if origin(next) != origin(resolved.url) {
                    requestHeaders = requestHeaders.filter {
                        let key = $0.key.lowercased()
                        return key != "authorization" && key != "x-subscription-token"
                    }
                }
                resolved = try resolveSafe(next.absoluteString)
                continue
            }
            return (response, resolved.url)
        }
        throw ToolError("\(timeoutLabel) failed.")
    }

    // MARK: - Pinned single request

    private final class PinnedRequest {
        let url: URL
        let address: ResolvedAddress
        let headers: [String: String]
        let timeout: TimeInterval
        let timeoutLabel: String
        let maxBytes: Int
        let cancel: CancellationToken?
        let onBody: (Data) throws -> Void

        private let queue = DispatchQueue(label: "ai.isoquant.isochat.pinnedhttp")
        private let semaphore = DispatchSemaphore(value: 0)
        private let lock = NSLock()
        private var storedResult: Result<Response, Error>?
        private var connection: NWConnection?
        private var finished = false
        private var timedOut = false
        private var cancelled = false
        private var buffer = Data()
        private var headersParsed = false
        private var responseStatus = 0
        private var responseStatusText = ""
        private var responseHeaders: [String: String] = [:]
        private var bodyMode: BodyMode = .eof
        private var remainingLength = 0
        private var totalBytes = 0
        private var truncated = false
        private var chunkState: ChunkState = .size
        private var chunkRemaining = 0

        private enum BodyMode { case eof, length, chunked }
        private enum ChunkState { case size, data, dataCRLF }

        init(
            url: URL,
            address: ResolvedAddress,
            headers: [String: String],
            timeout: TimeInterval,
            timeoutLabel: String,
            maxBytes: Int,
            cancel: CancellationToken?,
            onBody: @escaping (Data) throws -> Void
        ) {
            self.url = url
            self.address = address
            self.headers = headers
            self.timeout = timeout
            self.timeoutLabel = timeoutLabel
            self.maxBytes = maxBytes
            self.cancel = cancel
            self.onBody = onBody
        }

        func run() throws -> Response {
            let isHTTPS = url.scheme?.lowercased() == "https"
            let portValue = UInt16(url.port ?? (isHTTPS ? 443 : 80))
            guard let port = NWEndpoint.Port(rawValue: portValue) else {
                throw ToolError("Invalid port.")
            }
            let parameters: NWParameters
            if isHTTPS {
                let tls = NWProtocolTLS.Options()
                let host = (url.host ?? "").trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
                if ipFamily(host) == 0 {
                    host.withCString { pointer in
                        sec_protocol_options_set_tls_server_name(tls.securityProtocolOptions, pointer)
                    }
                }
                "http/1.1".withCString { pointer in
                    sec_protocol_options_add_tls_application_protocol(tls.securityProtocolOptions, pointer)
                }
                sec_protocol_options_set_peer_authentication_required(tls.securityProtocolOptions, true)
                parameters = NWParameters(tls: tls, tcp: NWProtocolTCP.Options())
            } else {
                parameters = NWParameters.tcp
            }
            let connection = NWConnection(host: NWEndpoint.Host(address.address), port: port, using: parameters)
            self.connection = connection
            connection.stateUpdateHandler = { [weak self] state in
                guard let self = self else { return }
                switch state {
                case .ready:
                    self.sendRequest()
                case .failed(let error):
                    self.finish(.failure(self.mapConnectionError(error)))
                case .waiting(let error):
                    // Connecting to the pinned IP should not normally wait; fail
                    // rather than hang if the address is unreachable.
                    self.finish(.failure(self.mapConnectionError(error)))
                case .cancelled:
                    self.finish(.failure(self.connectionWasCancelledError()))
                default:
                    break
                }
            }
            cancel?.onCancel { [weak self] in
                guard let self = self else { return }
                self.queue.async {
                    if !self.finished {
                        self.cancelled = true
                        self.connection?.cancel()
                    }
                }
            }
            queue.asyncAfter(deadline: .now() + timeout) { [weak self] in
                guard let self = self else { return }
                if !self.finished {
                    self.timedOut = true
                    self.connection?.cancel()
                }
            }
            connection.start(queue: queue)
            semaphore.wait()
            lock.lock()
            let result = storedResult
            lock.unlock()
            switch result {
            case .success(let response): return response
            case .failure(let error): throw error
            case .none: throw ToolError("Network error: request did not complete.")
            }
        }

        private func mapConnectionError(_ error: NWError) -> Error {
            if cancelled || cancel?.isCancelled == true { return ToolError("Aborted.") }
            return ToolError("Network error: \(error.localizedDescription)")
        }

        private func connectionWasCancelledError() -> Error {
            if timedOut {
                let seconds = timeout.truncatingRemainder(dividingBy: 1) == 0 ? String(Int(timeout)) : String(format: "%.1f", timeout)
                return ToolError("\(timeoutLabel) timed out after \(seconds)s.")
            }
            if cancelled || cancel?.isCancelled == true { return ToolError("Aborted.") }
            return ToolError("Network error: connection cancelled.")
        }

        private func finish(_ result: Result<Response, Error>) {
            if finished { return }
            finished = true
            lock.lock()
            storedResult = result
            lock.unlock()
            connection?.cancel()
            semaphore.signal()
        }

        private func sendRequest() {
            if timedOut || cancelled || finished { return }
            let host = (url.host ?? "").trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
            let isHTTPS = url.scheme?.lowercased() == "https"
            let port = url.port ?? (isHTTPS ? 443 : 80)
            let defaultPort = isHTTPS ? 443 : 80
            let hostHeaderValue: String
            if ipFamily(host) == AF_INET6 {
                hostHeaderValue = port == defaultPort ? "[\(host)]" : "[\(host)]:\(port)"
            } else {
                hostHeaderValue = port == defaultPort ? host : "\(host):\(port)"
            }
            var components = URLComponents(url: url, resolvingAgainstBaseURL: false)
            var path = components?.percentEncodedPath ?? url.path
            if path.isEmpty { path = "/" }
            if let query = components?.percentEncodedQuery, !query.isEmpty {
                path += "?" + query
            }
            components = nil
            var merged = headers
            if merged.keys.first(where: { $0.lowercased() == "host" }) == nil {
                merged["Host"] = hostHeaderValue
            }
            if merged.keys.first(where: { $0.lowercased() == "accept-encoding" }) == nil {
                merged["Accept-Encoding"] = "identity"
            }
            if merged.keys.first(where: { $0.lowercased() == "connection" }) == nil {
                merged["Connection"] = "close"
            }
            var raw = "GET \(path) HTTP/1.1\r\n"
            for (key, value) in merged {
                raw += "\(key): \(value)\r\n"
            }
            raw += "\r\n"
            let data = Data(raw.utf8)
            connection?.send(content: data, completion: .contentProcessed { [weak self] error in
                guard let self = self else { return }
                if let error = error {
                    self.finish(.failure(self.mapConnectionError(error)))
                    return
                }
                self.receiveLoop()
            })
        }

        private func receiveLoop() {
            if finished { return }
            connection?.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { [weak self] data, _, isComplete, error in
                guard let self = self else { return }
                if self.finished { return }
                if let data = data, !data.isEmpty {
                    self.consume(data)
                    if self.finished { return }
                }
                if let error = error {
                    if self.cancelled || self.cancel?.isCancelled == true {
                        self.finish(.failure(ToolError("Aborted.")))
                    } else if self.timedOut {
                        let seconds = self.timeout.truncatingRemainder(dividingBy: 1) == 0
                            ? String(Int(self.timeout))
                            : String(format: "%.1f", self.timeout)
                        self.finish(.failure(ToolError("\(self.timeoutLabel) timed out after \(seconds)s.")))
                    } else {
                        self.finish(.failure(self.mapConnectionError(error)))
                    }
                    return
                }
                if isComplete {
                    self.finalizeEOF()
                    return
                }
                self.receiveLoop()
            }
        }

        private func consume(_ data: Data) {
            buffer.append(data)
            while !headersParsed {
                let separator = Data("\r\n\r\n".utf8)
                guard let range = buffer.range(of: separator) else {
                    if buffer.count > 64 * 1024 {
                        finish(.failure(ToolError("Network error: response headers were too large.")))
                    }
                    return
                }
                let headerData = buffer.subdata(in: buffer.startIndex..<range.lowerBound)
                buffer.removeSubrange(buffer.startIndex..<range.upperBound)
                guard parseHeaders(headerData) else {
                    finish(.failure(ToolError("Network error: the server returned an invalid HTTP response.")))
                    return
                }
                headersParsed = true
                if responseStatus >= 100 && responseStatus < 200 {
                    // Ignore informational responses and keep parsing.
                    headersParsed = false
                } else if responseStatus == 204 || responseStatus == 304 {
                    finish(.success(currentResponse()))
                    return
                } else if [301, 302, 303, 307, 308].contains(responseStatus) {
                    finish(.success(currentResponse()))
                    return
                } else {
                    if let te = responseHeaders["transfer-encoding"]?.lowercased(), te.contains("chunked") {
                        bodyMode = .chunked
                    } else if let lengthHeader = responseHeaders["content-length"], let length = Int(lengthHeader.trimmingCharacters(in: .whitespaces)) {
                        bodyMode = .length
                        remainingLength = max(0, length)
                        if remainingLength == 0 {
                            finish(.success(currentResponse()))
                            return
                        }
                    } else {
                        bodyMode = .eof
                    }
                }
            }
            if headersParsed && !buffer.isEmpty {
                processBody()
            }
        }

        private func parseHeaders(_ headerData: Data) -> Bool {
            guard let text = String(data: headerData, encoding: .utf8) ?? String(data: headerData, encoding: .isoLatin1) else { return false }
            let lines = text.components(separatedBy: "\r\n")
            guard let statusLine = lines.first else { return false }
            let parts = statusLine.split(separator: " ", maxSplits: 2, omittingEmptySubsequences: true)
            guard parts.count >= 2, parts[0].hasPrefix("HTTP/"), let status = Int(parts[1]) else { return false }
            responseStatus = status
            responseStatusText = parts.count >= 3 ? String(parts[2]) : ""
            responseHeaders = [:]
            for line in lines.dropFirst() {
                if line.isEmpty { continue }
                guard let colon = line.firstIndex(of: ":") else { continue }
                let key = String(line[..<colon]).trimmingCharacters(in: .whitespaces).lowercased()
                let value = String(line[line.index(after: colon)...]).trimmingCharacters(in: .whitespaces)
                if let existing = responseHeaders[key] {
                    responseHeaders[key] = existing + ", " + value
                } else {
                    responseHeaders[key] = value
                }
            }
            return true
        }

        private func currentResponse() -> Response {
            Response(
                status: responseStatus,
                statusText: responseStatusText,
                headers: responseHeaders,
                truncated: truncated
            )
        }

        private func processBody() {
            switch bodyMode {
            case .eof:
                let data = buffer
                buffer.removeAll(keepingCapacity: true)
                emit(data)
            case .length:
                if buffer.isEmpty { return }
                let take = min(buffer.count, remainingLength)
                let data = buffer.prefix(take)
                buffer.removeFirst(take)
                remainingLength -= take
                emit(Data(data))
                if remainingLength <= 0 && !finished {
                    finish(.success(currentResponse()))
                }
            case .chunked:
                processChunked()
            }
        }

        private func processChunked() {
            while !finished {
                switch chunkState {
                case .size:
                    guard let crlf = buffer.range(of: Data("\r\n".utf8)) else { return }
                    let lineData = buffer.subdata(in: buffer.startIndex..<crlf.lowerBound)
                    buffer.removeSubrange(buffer.startIndex..<crlf.upperBound)
                    guard let line = String(data: lineData, encoding: .utf8) else {
                        finish(.failure(ToolError("Network error: invalid chunked response.")))
                        return
                    }
                    let sizeText = line.split(separator: ";").first.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? ""
                    guard let size = Int(sizeText, radix: 16), size >= 0 else {
                        finish(.failure(ToolError("Network error: invalid chunked response.")))
                        return
                    }
                    if size == 0 {
                        finish(.success(currentResponse()))
                        return
                    }
                    chunkRemaining = size
                    chunkState = .data
                case .data:
                    if buffer.isEmpty { return }
                    let take = min(buffer.count, chunkRemaining)
                    let data = buffer.prefix(take)
                    buffer.removeFirst(take)
                    chunkRemaining -= take
                    emit(Data(data))
                    if finished { return }
                    if chunkRemaining == 0 {
                        chunkState = .dataCRLF
                    }
                case .dataCRLF:
                    guard buffer.count >= 2 else { return }
                    if buffer[buffer.startIndex] == 13 && buffer[buffer.startIndex + 1] == 10 {
                        buffer.removeFirst(2)
                    } else {
                        // Tolerate servers that omit the trailing CRLF.
                    }
                    chunkState = .size
                }
            }
        }

        private func emit(_ data: Data) {
            if data.isEmpty || finished { return }
            if totalBytes + data.count > maxBytes {
                let allowed = max(0, maxBytes - totalBytes)
                if allowed > 0 {
                    let prefix = Data(data.prefix(allowed))
                    totalBytes += prefix.count
                    do { try onBody(prefix) } catch {
                        finish(.failure(error))
                        return
                    }
                }
                truncated = true
                finish(.success(currentResponse()))
                return
            }
            totalBytes += data.count
            do {
                try onBody(data)
            } catch {
                finish(.failure(error))
            }
        }

        private func finalizeEOF() {
            if !headersParsed {
                finish(.failure(ToolError("Network error: the server closed the connection before responding.")))
                return
            }
            if bodyMode == .length && remainingLength > 0 {
                finish(.failure(ToolError("Network error: the response ended early.")))
                return
            }
            finish(.success(currentResponse()))
        }
    }
}
