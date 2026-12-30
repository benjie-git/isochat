import Foundation

/// Shared in-process limiter for Brave Search. Brave enforces a per-plan
/// sliding 1-second window (the free plan allows 1 request/second). The
/// limiter spaces request starts conservatively and adapts to the plan limits
/// reported in X-RateLimit-Policy / X-RateLimit-Limit headers.
enum BraveRateLimiter {
    static let window: TimeInterval = 1.0
    static let margin: TimeInterval = 0.12
    static let maxRetries = 3

    private static let lock = NSLock()
    private static var limit = 1
    private static var requestStarts: [TimeInterval] = []

    static func updateLimit(headers: [String: String]) {
        var newLimit = 0
        if let policy = headers["x-ratelimit-policy"] {
            var perSecond: [Int] = []
            for part in policy.split(separator: ",") {
                let fields = part.split(separator: ";")
                guard let first = fields.first,
                      let value = Int(first.trimmingCharacters(in: .whitespaces)),
                      value > 0 else { continue }
                var windowSeconds = 0.0
                for field in fields.dropFirst() {
                    let pair = field.split(separator: "=", maxSplits: 1)
                    if pair.count == 2, pair[0].trimmingCharacters(in: .whitespaces).lowercased() == "w",
                       let parsed = Double(pair[1].trimmingCharacters(in: .whitespaces)) {
                        windowSeconds = parsed
                    }
                }
                if windowSeconds == 1 { perSecond.append(value) }
            }
            if let smallest = perSecond.min() { newLimit = smallest }
        }
        if newLimit == 0, let raw = headers["x-ratelimit-limit"] {
            for part in raw.split(separator: ",") {
                if let value = Int(part.trimmingCharacters(in: .whitespaces)), value > 0 {
                    newLimit = value
                    break
                }
            }
        }
        guard newLimit > 0 else { return }
        lock.lock()
        limit = min(max(newLimit, 1), 100)
        lock.unlock()
    }

    static func acquire(cancel: CancellationToken?) throws {
        while true {
            if cancel?.isCancelled == true { throw ToolError("Aborted.") }
            lock.lock()
            let now = Date().timeIntervalSince1970
            requestStarts.removeAll { now - $0 >= window + margin }
            if requestStarts.count < limit {
                requestStarts.append(now)
                lock.unlock()
                return
            }
            let wait = requestStarts[0] + window + margin - now
            lock.unlock()
            try sleep(seconds: max(wait, 0.02), cancel: cancel)
        }
    }

    static func sleep(seconds: TimeInterval, cancel: CancellationToken?) throws {
        let deadline = Date().addingTimeInterval(max(0, seconds))
        while true {
            if cancel?.isCancelled == true { throw ToolError("Aborted.") }
            let remaining = deadline.timeIntervalSinceNow
            if remaining <= 0 { return }
            Thread.sleep(forTimeInterval: min(0.05, remaining))
        }
    }

    static func parseResetMs(_ raw: String?) -> Double {
        guard let raw, let first = raw.split(separator: ",").first,
              let value = Double(first.trimmingCharacters(in: .whitespaces)), value > 0 else {
            return 0
        }
        return (value * 1000).rounded(.up)
    }

    static func errorCode(from body: Data) -> String {
        guard let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
              let error = object["error"] as? [String: Any],
              let code = error["code"] as? String else { return "" }
        return code
    }
}

/// Native port of the web/HTML half of lib/tools.js.
enum WebTools {
    static let appVersion = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "unknown"
    static let userAgent = "isochat/\(appVersion) (+https://github.com/benjie-git/isochat)"
    static let acceptEncoding = "gzip, deflate"
    static let searchTimeoutMs: Double = 15000
    static let fetchTimeoutMs: Double = 20000
    static let downloadTimeoutMs: Double = 5 * 60 * 1000
    static let maxFetchBytes = 2 * 1024 * 1024
    static let defaultMaxChars = 12000
    static let maxMaxChars = 30000

    // MARK: - HTML helpers

    private static let namedEntities: [String: String] = [
        "amp": "&", "lt": "<", "gt": ">", "quot": "\"", "apos": "'", "nbsp": " ",
        "mdash": "—", "ndash": "–", "hellip": "…", "lsquo": "‘", "rsquo": "’",
        "ldquo": "“", "rdquo": "”", "copy": "©", "reg": "®", "trade": "™",
        "middot": "·", "bull": "•",
    ]

    static func decodeEntities(_ text: String) -> String {
        guard let regex = try? NSRegularExpression(pattern: "&(#x[0-9a-f]+|#\\d+|[a-z][a-z0-9]+);", options: [.caseInsensitive]) else {
            return text
        }
        let ns = text as NSString
        let matches = regex.matches(in: text, range: NSRange(location: 0, length: ns.length))
        guard !matches.isEmpty else { return text }
        var out = ""
        var cursor = 0
        for match in matches {
            out += ns.substring(with: NSRange(location: cursor, length: match.range.location - cursor))
            let entity = ns.substring(with: match.range(at: 1))
            if entity.hasPrefix("#") {
                let isHex = entity.dropFirst().hasPrefix("x") || entity.dropFirst().hasPrefix("X")
                let codeText = isHex ? String(entity.dropFirst(2)) : String(entity.dropFirst())
                let code = Int(codeText, radix: isHex ? 16 : 10) ?? -1
                if code > 0 && code <= 0x10ffff, let scalar = UnicodeScalar(code) {
                    out.append(Character(scalar))
                } else {
                    out += ns.substring(with: match.range)
                }
            } else if let mapped = namedEntities[entity.lowercased()] {
                out += mapped
            } else {
                out += ns.substring(with: match.range)
            }
            cursor = match.range.location + match.range.length
        }
        out += ns.substring(from: cursor)
        return out
    }

    private static func replaceRegex(_ pattern: String, in text: String, with template: String, options: NSRegularExpression.Options = [.caseInsensitive]) -> String {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: options) else { return text }
        let ns = text as NSString
        return regex.stringByReplacingMatches(
            in: text,
            range: NSRange(location: 0, length: ns.length),
            withTemplate: template
        )
    }

    static func stripTags(_ html: String) -> String {
        var text = replaceRegex("<[^>]*>", in: html, with: " ")
        text = decodeEntities(text)
        return replaceRegex("\\s+", in: text, with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func htmlToText(_ html: String) -> String {
        var text = html
        text = replaceRegex("<!--[\\s\\S]*?-->", in: text, with: " ", options: [.dotMatchesLineSeparators])
        text = replaceRegex(
            "<(script|style|noscript|template|svg)\\b[^>]*>[\\s\\S]*?</\\1\\s*>",
            in: text,
            with: " ",
            options: [.caseInsensitive, .dotMatchesLineSeparators]
        )
        text = replaceRegex(
            "</?(?:p|div|section|article|main|header|footer|nav|aside|ul|ol|li|table|thead|tbody|tr|td|th|h[1-6]|blockquote|pre|br|hr)\\b[^>]*>",
            in: text,
            with: "\n"
        )
        text = replaceRegex("<[^>]*>", in: text, with: " ")
        text = decodeEntities(text)
        text = text.replacingOccurrences(of: "\r", with: "")
        text = replaceRegex("[ \\t\\f\\v]+", in: text, with: " ", options: [])
        text = replaceRegex("\\n\\s*\\n\\s*\\n+", in: text, with: "\n\n", options: [])
        text = text.components(separatedBy: "\n")
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .joined(separator: "\n")
        return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    // MARK: - Search parsing

    private static func regex(_ pattern: String, _ options: NSRegularExpression.Options = [.caseInsensitive, .dotMatchesLineSeparators]) -> NSRegularExpression {
        // Patterns are compile-time constants; a failure here is a programmer error.
        try! NSRegularExpression(pattern: pattern, options: options)
    }

    static func unwrapDuckDuckGoHref(_ rawHref: String) -> String {
        let decoded = decodeEntities(rawHref.trimmingCharacters(in: .whitespacesAndNewlines))
        var href = decoded
        if href.hasPrefix("//") { href = "https:" + href }
        guard let url = URL(string: href, relativeTo: URL(string: "https://duckduckgo.com")!)?.absoluteURL else {
            return ""
        }
        if let host = url.host?.lowercased(), host.hasSuffix("duckduckgo.com") {
            let components = URLComponents(url: url, resolvingAgainstBaseURL: false)
            if components?.path == "/l/" {
                if let target = components?.queryItems?.first(where: { $0.name == "uddg" })?.value, !target.isEmpty {
                    return target
                }
            }
            if components?.path == "/y.js" || components?.path == "/settings" { return "" }
        }
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else { return "" }
        return url.absoluteString
    }

    private static func firstCapture(_ regex: NSRegularExpression, in text: String, group: Int) -> String? {
        let ns = text as NSString
        guard let match = regex.firstMatch(in: text, range: NSRange(location: 0, length: ns.length)),
              match.numberOfRanges > group else { return nil }
        let range = match.range(at: group)
        if range.location == NSNotFound { return nil }
        return ns.substring(with: range)
    }

    static func parseDuckDuckGoLite(_ html: String) -> [(title: String, url: String, snippet: String)] {
        var links: [(title: String, url: String)] = []
        let linkRegex = regex("<a\\b([^>]*\\bclass=['\"]result-link['\"][^>]*)>([\\s\\S]*?)</a>")
        let ns = html as NSString
        for match in linkRegex.matches(in: html, range: NSRange(location: 0, length: ns.length)) {
            let attrs = ns.substring(with: match.range(at: 1))
            let inner = ns.substring(with: match.range(at: 2))
            guard let href = firstCapture(regex("\\bhref=['\"]([^'\"]+)['\"]"), in: attrs, group: 1) else { continue }
            let url = unwrapDuckDuckGoHref(href)
            let title = stripTags(inner)
            if !url.isEmpty && !title.isEmpty { links.append((title, url)) }
        }
        var snippets: [String] = []
        let snippetRegex = regex("<td\\b[^>]*\\bclass=['\"]result-snippet['\"][^>]*>([\\s\\S]*?)</td>")
        for match in snippetRegex.matches(in: html, range: NSRange(location: 0, length: ns.length)) {
            snippets.append(stripTags(ns.substring(with: match.range(at: 1))))
        }
        return links.enumerated().map { index, link in
            (link.title, link.url, index < snippets.count ? snippets[index] : "")
        }
    }

    static func parseDuckDuckGoHtml(_ html: String) -> [(title: String, url: String, snippet: String)] {
        var links: [(title: String, url: String)] = []
        let linkRegex = regex("<a\\b([^>]*\\bclass=['\"][^'\"]*\\bresult__a\\b[^'\"]*['\"][^>]*)>([\\s\\S]*?)</a>")
        let ns = html as NSString
        for match in linkRegex.matches(in: html, range: NSRange(location: 0, length: ns.length)) {
            let attrs = ns.substring(with: match.range(at: 1))
            let inner = ns.substring(with: match.range(at: 2))
            guard let href = firstCapture(regex("\\bhref=['\"]([^'\"]+)['\"]"), in: attrs, group: 1) else { continue }
            let url = unwrapDuckDuckGoHref(href)
            let title = stripTags(inner)
            if !url.isEmpty && !title.isEmpty { links.append((title, url)) }
        }
        var snippets: [String] = []
        let snippetRegex = regex("<(?:a|div|span)\\b[^>]*\\bclass=['\"][^'\"]*\\bresult__snippet\\b[^'\"]*['\"][^>]*>([\\s\\S]*?)</(?:a|div|span)>")
        for match in snippetRegex.matches(in: html, range: NSRange(location: 0, length: ns.length)) {
            snippets.append(stripTags(ns.substring(with: match.range(at: 1))))
        }
        return links.enumerated().map { index, link in
            (link.title, link.url, index < snippets.count ? snippets[index] : "")
        }
    }

    static func parseBingRss(_ xml: String) -> [(title: String, url: String, snippet: String)] {
        var results: [(title: String, url: String, snippet: String)] = []
        let itemRegex = regex("<item\\b[^>]*>([\\s\\S]*?)</item>")
        let ns = xml as NSString
        for match in itemRegex.matches(in: xml, range: NSRange(location: 0, length: ns.length)) {
            let block = ns.substring(with: match.range(at: 1))
            func pick(_ tag: String) -> String {
                guard let raw = firstCapture(regex("<\(tag)\\b[^>]*>([\\s\\S]*?)</\(tag)>"), in: block, group: 1) else { return "" }
                return replaceRegex("^<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>$", in: raw, with: "$1", options: [.caseInsensitive])
            }
            let title = stripTags(decodeEntities(pick("title")))
            let url = decodeEntities(pick("link").trimmingCharacters(in: .whitespacesAndNewlines))
            let snippet = stripTags(decodeEntities(pick("description")))
            if title.isEmpty || url.isEmpty { continue }
            if url.range(of: "^https?://", options: [.regularExpression, .caseInsensitive]) == nil { continue }
            results.append((title, url, snippet))
        }
        return results
    }

    // MARK: - web_search

    private static func urlString(_ base: String, queryItems: [URLQueryItem]) -> String {
        var components = URLComponents(string: base)
        components?.queryItems = queryItems
        return components?.url?.absoluteString ?? base
    }

    static func parseBraveSearch(_ data: Data) -> [(title: String, url: String, snippet: String)] {
        guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let web = json["web"] as? [String: Any],
              let items = web["results"] as? [[String: Any]] else {
            return []
        }
        var results: [(title: String, url: String, snippet: String)] = []
        for item in items {
            let title = stripTags(item["title"] as? String ?? "")
            let url = (item["url"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if title.isEmpty || url.range(of: "^https?://", options: [.regularExpression, .caseInsensitive]) == nil {
                continue
            }
            var snippet = stripTags(item["description"] as? String ?? "")
            if snippet.isEmpty, let extras = item["extra_snippets"] as? [String] {
                snippet = extras.map { stripTags($0) }.filter { !$0.isEmpty }.joined(separator: " ")
            }
            results.append((title, url, snippet))
        }
        return results
    }

    private static func formatSearchResults(_ results: [(title: String, url: String, snippet: String)]) -> String {
        results.enumerated().map { index, result in
            var text = "\(index + 1). \(result.title)\n   \(result.url)"
            if !result.snippet.isEmpty { text += "\n   \(result.snippet)" }
            return text
        }.joined(separator: "\n\n")
    }

    static func webSearch(args: [String: Any], cancel: CancellationToken?) throws -> String {
        let rawQuery = (args["query"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if rawQuery.isEmpty { throw ToolError("Search query is required.") }
        if rawQuery.count > 500 { throw ToolError("Search query is too long (max 500 characters).") }
        var maxResults = 5
        if let number = args["max_results"] as? NSNumber {
            maxResults = number.intValue
        } else if let string = args["max_results"] as? String, let parsed = Int(string) {
            maxResults = parsed
        }
        maxResults = min(max(maxResults, 1), 10)

        let searchKeyLoad = KeychainStore.loadSearchKey()
        if !searchKeyLoad.ok, let message = searchKeyLoad.message {
            throw ToolError(message)
        }
        let braveKey = searchKeyLoad.ok ? searchKeyLoad.key.trimmingCharacters(in: .whitespacesAndNewlines) : ""
        if !braveKey.isEmpty {
            let url = urlString("https://api.search.brave.com/res/v1/web/search", queryItems: [
                URLQueryItem(name: "q", value: rawQuery),
                URLQueryItem(name: "count", value: String(maxResults)),
            ])
            var attempt = 0
            do {
                while true {
                    try BraveRateLimiter.acquire(cancel: cancel)
                    var body = Data()
                    let result: (response: PinnedHTTP.Response, url: URL)
                    do {
                        result = try PinnedHTTP.fetchPublicResponse(
                            rawUrl: url,
                            headers: [
                                "User-Agent": userAgent,
                                "Accept": "application/json",
                                "Accept-Language": "en-US,en;q=0.9",
                                "Accept-Encoding": acceptEncoding,
                                "X-Subscription-Token": braveKey,
                            ],
                            timeoutMs: searchTimeoutMs,
                            timeoutLabel: "Web search",
                            cancel: cancel,
                            maxBytes: maxFetchBytes,
                            onBody: { body.append($0) },
                            retry429: false
                        )
                    } catch let error as ToolError {
                        if cancel?.isCancelled == true { throw ToolError("Aborted.") }
                        throw ToolError("Web search failed: \(error.message)")
                    } catch {
                        if cancel?.isCancelled == true { throw ToolError("Aborted.") }
                        throw ToolError("Web search failed: \(error.localizedDescription)")
                    }
                    let response = result.response
                    BraveRateLimiter.updateLimit(headers: response.headers)
                    let status = response.status
                    if status == 429 {
                        let code = BraveRateLimiter.errorCode(from: body)
                        if code == "QUOTA_LIMITED" {
                            throw ToolError("Brave Search monthly quota reached. Try again next month or upgrade the plan.")
                        }
                        if code == "CREDIT_EXHAUSTED" || code == "USAGE_LIMIT_EXCEEDED" {
                            throw ToolError("Brave Search billing or usage limit reached. Check the Brave Search API plan.")
                        }
                        if attempt >= BraveRateLimiter.maxRetries {
                            throw ToolError("Brave Search rate limit reached. Try again shortly.")
                        }
                        let resetMs = BraveRateLimiter.parseResetMs(response.header("x-ratelimit-reset"))
                        let fallbackMs = 1000 * Double(1 << attempt)
                        let delayMs = max(1000, resetMs > 0 ? resetMs : fallbackMs) + BraveRateLimiter.margin * 1000
                        try BraveRateLimiter.sleep(seconds: delayMs / 1000, cancel: cancel)
                        attempt += 1
                        continue
                    }
                    if status == 401 || status == 403 {
                        throw ToolError("Brave Search rejected the API key. Check the Brave Search API key in Settings.")
                    }
                    if !response.ok {
                        throw ToolError("Brave Search returned HTTP \(status).")
                    }
                    let results = Array(parseBraveSearch(body).prefix(maxResults))
                    if results.isEmpty { return "No search results found for \"\(rawQuery)\"." }
                    return formatSearchResults(results)
                }
            } catch let error as ToolError {
                if cancel?.isCancelled == true { throw ToolError("Aborted.") }
                if error.message.hasPrefix("Brave Search") || error.message.hasPrefix("Web search") || error.message == "Aborted." {
                    throw error
                }
                throw ToolError("Web search failed: \(error.message)")
            } catch {
                if cancel?.isCancelled == true { throw ToolError("Aborted.") }
                throw ToolError("Web search failed: \(error.localizedDescription)")
            }
        }

        let headers = [
            "User-Agent": userAgent,
            "Accept": "application/rss+xml,application/xml,text/xml,text/html;q=0.9,*/*;q=0.5",
            "Accept-Language": "en-US,en;q=0.9",
            "Accept-Encoding": acceptEncoding,
        ]
        let endpoints: [(url: String, parse: (String) -> [(title: String, url: String, snippet: String)])] = [
            (urlString("https://www.bing.com/search", queryItems: [
                URLQueryItem(name: "format", value: "rss"),
                URLQueryItem(name: "count", value: "10"),
                URLQueryItem(name: "q", value: rawQuery),
            ]), parseBingRss),
            (urlString("https://lite.duckduckgo.com/lite/", queryItems: [
                URLQueryItem(name: "q", value: rawQuery),
            ]), parseDuckDuckGoLite),
            (urlString("https://html.duckduckgo.com/html/", queryItems: [
                URLQueryItem(name: "q", value: rawQuery),
            ]), parseDuckDuckGoHtml),
        ]
        var lastError: Error?
        for endpoint in endpoints {
            var body = Data()
            do {
                let result = try PinnedHTTP.fetchPublicResponse(
                    rawUrl: endpoint.url,
                    headers: headers,
                    timeoutMs: searchTimeoutMs,
                    timeoutLabel: "Web search",
                    cancel: cancel,
                    maxBytes: maxFetchBytes,
                    onBody: { body.append($0) }
                )
                if !result.response.ok {
                    lastError = ToolError("Search provider returned HTTP \(result.response.status).")
                    continue
                }
                let html = String(decoding: body, as: UTF8.self)
                let results = Array(endpoint.parse(html).prefix(maxResults))
                if !results.isEmpty {
                    return formatSearchResults(results)
                }
            } catch {
                if cancel?.isCancelled == true { throw ToolError("Aborted.") }
                lastError = error
                continue
            }
        }
        if let lastError = lastError {
            throw ToolError("Web search failed: \(lastError.localizedDescription)")
        }
        return "No search results found for \"\(rawQuery)\"."
    }

    // MARK: - web_fetch

    static func fetchUrl(args: [String: Any], cancel: CancellationToken?) throws -> String {
        var maxChars = defaultMaxChars
        if let number = args["max_chars"] as? NSNumber {
            maxChars = number.intValue
        } else if let string = args["max_chars"] as? String, let parsed = Int(string) {
            maxChars = parsed
        }
        maxChars = min(max(maxChars, 500), maxMaxChars)
        guard let rawUrl = args["url"] as? String else {
            throw ToolError("Invalid URL.")
        }
        var body = Data()
        let result = try PinnedHTTP.fetchPublicResponse(
            rawUrl: rawUrl,
            headers: [
                "User-Agent": userAgent,
                "Accept": "text/html,application/xhtml+xml,text/plain,application/json,application/xml;q=0.9,*/*;q=0.5",
                "Accept-Language": "en-US,en;q=0.9",
                "Accept-Encoding": acceptEncoding,
            ],
            timeoutMs: fetchTimeoutMs,
            timeoutLabel: "Fetch",
            cancel: cancel,
            maxBytes: maxFetchBytes,
            onBody: { body.append($0) }
        )
        let response = result.response
        if !response.ok {
            if response.status == 429 {
                throw ToolError("The site is temporarily limiting automated requests (HTTP 429). Try again shortly.")
            }
            if response.status == 403 && (response.header("cf-mitigated") ?? "").lowercased().contains("challenge") {
                throw ToolError("The site blocked automated access with a Cloudflare browser challenge (HTTP 403). Use web_search to look for an official public API or API documentation for this site, then fetch that endpoint instead if one is available; otherwise use another source.")
            }
            let statusText = response.statusText.isEmpty ? "" : " \(response.statusText)"
            throw ToolError("The page returned HTTP \(response.status)\(statusText).")
        }
        let contentType = (response.header("content-type") ?? "").lowercased()
        let isText = contentType.isEmpty
            || contentType.hasPrefix("text/")
            || contentType.contains("json")
            || contentType.contains("xml")
            || contentType.contains("xhtml")
        if !isText {
            let shortType = contentType.split(separator: ";").first.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? ""
            throw ToolError("Unsupported content type: \(shortType). Only text and HTML pages can be read.")
        }
        let bytesTruncated = response.truncated
        let rawText = String(decoding: body, as: UTF8.self)
        let head = String(rawText.prefix(4000))
        let looksHtml = contentType.contains("html")
            || head.range(of: "<html[\\s>]|<body[\\s>]|<title[\\s>]", options: [.regularExpression, .caseInsensitive]) != nil
        var title = ""
        var text: String
        if looksHtml {
            if let rawTitle = firstCapture(regex("<title[^>]*>([\\s\\S]*?)</title>"), in: rawText, group: 1) {
                title = stripTags(rawTitle)
            }
            text = htmlToText(rawText)
        } else {
            text = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if text.isEmpty {
            return "\(result.url.absoluteString)\n\n(No readable text found on the page.)"
        }
        var clipped = text.count > maxChars
        if clipped { text = String(text.prefix(maxChars)) }
        let header = "\(title.isEmpty ? "" : title + "\n")URL: \(result.url.absoluteString)"
        var notes: [String] = []
        if clipped { notes.append("[Truncated to \(maxChars) characters.]") }
        if bytesTruncated { notes.append("[Response body truncated at 2 MB.]") }
        return "\(header)\n\n\(text)\(notes.isEmpty ? "" : "\n\n" + notes.joined(separator: " "))"
    }

    // MARK: - web_download

    static func webDownload(args: [String: Any], workspace: Workspace, cancel: CancellationToken?) throws -> String {
        guard let rawUrl = args["url"] as? String else { throw ToolError("Invalid URL.") }
        guard let relPath = args["path"] as? String, !relPath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw ToolError("path is required.")
        }
        let overwrite = (args["overwrite"] as? Bool) == true
        let preflight = try workspace.resolveForWrite(relPath)
        if preflight.exists && !overwrite {
            throw WorkspaceError(
                "\(preflight.rel) already exists. Choose a different path or set overwrite to true.",
                "already_exists"
            )
        }
        var finalResponse: PinnedHTTP.Response?
        var finalURL = URL(string: rawUrl) ?? URL(string: "https://example.invalid")!
        let saved = try workspace.writeStream(
            path: relPath,
            maxBytes: Workspace.maxDownloadBytes,
            overwrite: overwrite
        ) { write in
            let result = try PinnedHTTP.fetchPublicResponse(
                rawUrl: rawUrl,
                headers: [
                    "User-Agent": userAgent,
                    "Accept": "*/*",
                    "Accept-Language": "en-US,en;q=0.9",
                ],
                timeoutMs: downloadTimeoutMs,
                timeoutLabel: "Download",
                cancel: cancel,
                maxBytes: Workspace.maxDownloadBytes,
                onBody: { try write($0) }
            )
            if !result.response.ok {
                if result.response.status == 429 {
                    throw ToolError("The server is temporarily limiting requests (HTTP 429). Try again shortly.")
                }
                let statusText = result.response.statusText.isEmpty ? "" : " \(result.response.statusText)"
                throw ToolError("The server returned HTTP \(result.response.status)\(statusText).")
            }
            if result.response.truncated {
                throw ToolError("File is too large (download limit is \(Workspace.maxDownloadBytes) bytes).")
            }
            finalResponse = result.response
            finalURL = result.url
        }
        guard let response = finalResponse else {
            throw ToolError("Download failed.")
        }
        let contentType = (response.header("content-type") ?? "")
            .split(separator: ";").first
            .map { $0.trimmingCharacters(in: .whitespaces) } ?? ""
        let contentNote = contentType.isEmpty ? "" : " (\(contentType))"
        let replacedNote = saved.replaced ? ", replaced existing file" : ""
        return ToolRunner.withFileLinkReminder(
            "Downloaded \(finalURL.absoluteString)\(contentNote) to \(saved.rel) (\(saved.bytes) bytes\(replacedNote)).",
            relPath: saved.rel,
            workspace: workspace
        )
    }
}
