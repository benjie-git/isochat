import Foundation

/// Port of the validation helpers in lib/shared.js.
enum ApiConfig {
    static let defaultApiBase = "https://api.isoquant.ai/v1"

    static func parseLocalPort(_ value: Any?) -> Int? {
        let raw: String
        if let string = value as? String {
            raw = string.trimmingCharacters(in: .whitespacesAndNewlines)
        } else if let number = value as? NSNumber {
            raw = number.stringValue
        } else if let value = value {
            raw = String(describing: value).trimmingCharacters(in: .whitespacesAndNewlines)
        } else {
            raw = ""
        }
        if raw.isEmpty { return nil }
        if raw.range(of: "^\\d+$", options: .regularExpression) == nil {
            return nil
        }
        guard let port = Int(raw), port >= 1 && port <= 65535 else { return nil }
        return port
    }

    static func normalizeLocalPort(_ value: Any?) -> String {
        guard let port = parseLocalPort(value) else { return "" }
        return String(port)
    }

    static func localApiBase(port: Int) -> String {
        "http://127.0.0.1:\(port)/v1"
    }

    static func normalizeApiBase(_ value: Any?) throws -> String {
        var raw = ((value as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.isEmpty { raw = defaultApiBase }
        if raw.range(of: "^https?://", options: [.regularExpression, .caseInsensitive]) == nil {
            raw = "https://" + raw
        }
        guard let url = URL(string: raw), let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased(), !host.isEmpty else {
            throw ToolError("That API base URL is not valid.")
        }
        if scheme != "https" && scheme != "http" {
            throw ToolError("The API base URL must use http or https.")
        }
        let bareHost = host.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        let localHosts: Set<String> = ["localhost", "127.0.0.1", "::1"]
        if scheme == "http" && !localHosts.contains(bareHost) {
            throw ToolError("Use https for non-local API base URLs.")
        }
        var comps = URLComponents()
        comps.scheme = scheme
        comps.host = bareHost
        comps.port = url.port
        comps.path = url.path
        guard let built = comps.url else {
            throw ToolError("That API base URL is not valid.")
        }
        var out = built.absoluteString
        while out.hasSuffix("/") { out.removeLast() }
        return out
    }
}
