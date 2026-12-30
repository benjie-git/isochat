import Foundation

/// Native implementation of the agent tools. File execution stays inside the
/// Workspace sandbox; web tools go through PinnedHTTP's SSRF checks.
enum ToolRunner {
    static let blockedOpenExtensions: Set<String> = [
        ".app", ".action", ".applescript", ".bash", ".bat", ".cmd", ".command", ".csh", ".desktop",
        ".dmg", ".fish", ".inetloc", ".jnlp", ".ksh", ".mpkg", ".osa", ".pkg", ".prefpane",
        ".ps1", ".scpt", ".sh", ".tcsh", ".terminal", ".tool", ".url", ".vbs", ".webloc", ".workflow",
        ".xip", ".zsh",
    ]
    static let maxImageBytes = 8 * 1024 * 1024
    static let maxAttachTextBytes = 256 * 1024

    static func fileLinkDetails(relPath: String, workspace: Workspace) -> (label: String, url: String)? {
        let cleaned = relPath.trimmingCharacters(in: .whitespacesAndNewlines)
        var normalized = cleaned
        if normalized.hasPrefix("./") { normalized.removeFirst(2) }
        if normalized.isEmpty || normalized.contains("\0") || normalized.contains("\\") || normalized.hasPrefix("/") {
            return nil
        }
        // Normalize POSIX path and refuse escapes, mirroring path.posix.normalize.
        var stack: [String] = []
        for part in normalized.split(separator: "/", omittingEmptySubsequences: true) {
            let component = String(part)
            if component == "." { continue }
            if component == ".." {
                if let last = stack.last, last != ".." { stack.removeLast() } else { stack.append("..") }
            } else {
                stack.append(component)
            }
        }
        let joined = stack.joined(separator: "/")
        if joined.isEmpty || joined == "." || joined == ".." || joined.hasPrefix("../") { return nil }
        let fileURL = URL(fileURLWithPath: workspace.realRoot ?? workspace.root)
            .appendingPathComponent(joined)
        var urlString = fileURL.absoluteString
        urlString = urlString
            .replacingOccurrences(of: "(", with: "%28")
            .replacingOccurrences(of: ")", with: "%29")
        let label = (joined as NSString).lastPathComponent
            .replacingOccurrences(of: "[", with: "")
            .replacingOccurrences(of: "]", with: "")
        return (label.isEmpty ? "file" : label, urlString)
    }

    static func withFileLinkReminder(_ content: String, relPath: String, workspace: Workspace, htmlPage: Bool = false) -> String {
        guard let link = fileLinkDetails(relPath: relPath, workspace: workspace) else { return content }
        if htmlPage {
            return "\(content)\nFile link: [\(link.label)](\(link.url)) — HTML page. If this is the site’s starting page, include this link in your reply."
        }
        return "\(content)\nFile link: [\(link.label)](\(link.url)) — include this clickable link when mentioning the file."
    }

    static func currentTimeString(now: Date = Date()) -> String {
        let timeZone = TimeZone.current
        let locale = Locale.current
        let formatter = DateFormatter()
        formatter.locale = locale
        formatter.timeZone = timeZone
        formatter.setLocalizedDateFormatFromTemplate("EEE yMMMd HHmmss zzz")
        let localTime = formatter.string(from: now)
        let seconds = timeZone.secondsFromGMT(for: now)
        let sign = seconds >= 0 ? "+" : "-"
        let absoluteSeconds = abs(seconds)
        let offset = String(
            format: "UTC%@%02d:%02d",
            sign,
            absoluteSeconds / 3600,
            (absoluteSeconds % 3600) / 60
        )
        let isoFormatter = ISO8601DateFormatter()
        isoFormatter.timeZone = TimeZone(secondsFromGMT: 0)
        isoFormatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let localeId = locale.identifier.replacingOccurrences(of: "_", with: "-")
        return [
            "Current local time: \(localTime)",
            "Time zone: \(timeZone.identifier)",
            "UTC offset: \(offset)",
            "Locale: \(localeId)",
            "UTC time (ISO 8601): \(isoFormatter.string(from: now))",
        ].joined(separator: "\n")
    }

    static func execute(
        name: String,
        rawArguments: Any?,
        allowFiles: Bool,
        allowWeb: Bool,
        workspace: Workspace,
        cancel: CancellationToken?
    ) async -> [String: Any] {
        if name == "file_check_syntax" {
            // The renderer intercepts file_check_syntax and runs the bundled JS
            // parsers in a Web Worker after reading the file through
            // Bridge's workspace sandbox.
            return ["ok": false, "error": "Syntax checking must be run through the app UI."]
        }
        guard let tool = ToolCatalog.find(name) else {
            return ["ok": false, "error": "Unknown tool: \(name)"]
        }
        if !allowFiles && (tool.groups.contains("read") || tool.groups.contains("write")) {
            return ["ok": false, "error": "File access is disabled in Settings."]
        }
        if !allowWeb && tool.groups.contains("web") {
            return ["ok": false, "error": "Web search is disabled in Settings."]
        }
        var args: [String: Any] = [:]
        if let string = rawArguments as? String {
            guard let data = string.data(using: .utf8),
                  let parsed = try? JSONSerialization.jsonObject(with: data) else {
                return ["ok": false, "error": "Tool arguments were not valid JSON."]
            }
            if let dict = parsed as? [String: Any] {
                args = dict
            } else {
                args = [:]
            }
        } else if let dict = rawArguments as? [String: Any] {
            args = dict
        }
        do {
            try cancel?.throwIfCancelled()
            let content: String
            switch name {
            case "file_list":
                content = try workspace.listFiles(path: args["path"], depth: args["depth"])
            case "file_glob":
                content = try workspace.globFiles(pattern: args["pattern"], path: args["path"])
            case "file_read":
                content = try workspace.readFile(path: args["path"], offset: args["offset"], limit: args["limit"])
            case "file_info":
                content = try workspace.fileInfo(path: args["path"])
            case "file_diff":
                content = try workspace.fileDiff(pathA: args["path_a"], pathB: args["path_b"])
            case "file_attach":
                let result = try attachFile(args: args, workspace: workspace, cancel: cancel)
                return result
            case "file_search":
                content = try workspace.searchFiles(
                    pattern: args["pattern"],
                    path: args["path"],
                    include: args["include"]
                )
            case "file_write":
                let result = try workspace.writeFile(path: args["path"], content: args["content"])
                content = withFileLinkReminder(result, relPath: args["path"] as? String ?? "", workspace: workspace)
            case "file_edit":
                let result = try workspace.editFile(
                    path: args["path"],
                    oldString: args["old_string"],
                    newString: args["new_string"],
                    replaceAll: (args["replace_all"] as? Bool) == true
                )
                content = withFileLinkReminder(result, relPath: args["path"] as? String ?? "", workspace: workspace)
            case "file_patch":
                let result = try workspace.patchFile(path: args["path"], edits: args["edits"])
                content = withFileLinkReminder(result, relPath: args["path"] as? String ?? "", workspace: workspace)
            case "file_move":
                let result = try workspace.moveFile(
                    source: args["source"],
                    destination: args["destination"],
                    overwrite: (args["overwrite"] as? Bool) == true
                )
                content = withFileLinkReminder(result, relPath: args["destination"] as? String ?? "", workspace: workspace)
            case "file_convert":
                let result = try workspace.convertFile(
                    source: args["source"],
                    destination: args["destination"],
                    overwrite: (args["overwrite"] as? Bool) == true,
                    cancel: cancel
                )
                content = withFileLinkReminder(result, relPath: args["destination"] as? String ?? "", workspace: workspace)
            case "web_search":
                content = try WebTools.webSearch(args: args, cancel: cancel)
            case "web_fetch":
                content = try WebTools.fetchUrl(args: args, cancel: cancel)
            case "web_download":
                content = try WebTools.webDownload(args: args, workspace: workspace, cancel: cancel)
            case "time_now":
                content = currentTimeString()
            default:
                return ["ok": false, "error": "Unknown tool: \(name)"]
            }
            try cancel?.throwIfCancelled()
            return ["ok": true, "content": content]
        } catch let error as WorkspaceError {
            return ["ok": false, "error": error.message]
        } catch let error as PdfError {
            return ["ok": false, "error": error.message]
        } catch let error as ToolError {
            if cancel?.isCancelled == true {
                return ["ok": false, "error": "Tool call was stopped by the user."]
            }
            return ["ok": false, "error": error.message]
        } catch {
            if cancel?.isCancelled == true {
                return ["ok": false, "error": "Tool call was stopped by the user."]
            }
            return ["ok": false, "error": error.localizedDescription]
        }
    }

    // MARK: - file_attach

    static func detectImageMime(_ data: Data) -> String {
        if data.count >= 8, data.prefix(8) == Data([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) {
            return "image/png"
        }
        if data.count >= 3, data.prefix(3) == Data([0xff, 0xd8, 0xff]) {
            return "image/jpeg"
        }
        if data.count >= 6 {
            let header = String(decoding: data.prefix(6), as: UTF8.self)
            if header == "GIF87a" || header == "GIF89a" { return "image/gif" }
        }
        if data.count >= 12,
           data.subdata(in: 0..<4) == Data("RIFF".utf8),
           data.subdata(in: 8..<12) == Data("WEBP".utf8) {
            return "image/webp"
        }
        return ""
    }

    static func isPdfBytes(_ data: Data) -> Bool {
        data.count >= 5 && data.prefix(5) == Data("%PDF-".utf8)
    }

    static func safeAttachmentName(_ name: String) -> String {
        var out = name.isEmpty ? "file" : name
        for ch in ["<", ">", "\r", "\n", "\""] {
            out = out.replacingOccurrences(of: ch, with: "_")
        }
        return out
    }

    private static func attachFile(args: [String: Any], workspace: Workspace, cancel: CancellationToken?) throws -> [String: Any] {
        guard let path = args["path"] as? String, !path.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw ToolError("path is required.")
        }
        let requestedPath = path.trimmingCharacters(in: .whitespacesAndNewlines)
        let read = try workspace.readBytes(path: requestedPath, maxBytes: Workspace.maxAttachBytes)
        let data = read.data
        let name = (requestedPath as NSString).lastPathComponent
        let safeName = safeAttachmentName(name)
        let lowerName = name.lowercased()

        if isPdfBytes(data) || lowerName.hasSuffix(".pdf") {
            var result: [String: Any]
            do {
                result = try PDFService.extractPdf(data: data, cancel: cancel)
            } catch let error as PdfError {
                throw ToolError(error.message)
            }
            let kind = result["kind"] as? String ?? ""
            let pages = max(1, (result["pages"] as? NSNumber)?.intValue ?? 1)
            if kind == "text" {
                let text = result["text"] as? String ?? ""
                let truncated = (result["truncated"] as? Bool) == true
                let pageWord = pages == 1 ? "page" : "pages"
                let truncNote = truncated ? ", text truncated" : ""
                return [
                    "ok": true,
                    "content": "Attached PDF (\(pages) \(pageWord)\(truncNote)): \(name)\n<file name=\"\(safeName)\">\n\(text)\n</file>",
                ]
            }
            let images = result["images"] as? [[String: Any]] ?? []
            let renderedPages = (result["renderedPages"] as? NSNumber)?.intValue ?? images.count
            let truncated = (result["truncated"] as? Bool) == true || renderedPages < pages
            let pageWord = pages == 1 ? "page" : "pages"
            let truncNote = truncated ? ", first \(renderedPages) page images included" : ""
            return [
                "ok": true,
                "content": "Attached scanned PDF: \(name) (\(pages) \(pageWord)\(truncNote)). The page images follow in the next user message.",
                "attachments": [[
                    "kind": "image",
                    "format": "pdf",
                    "name": name,
                    "mime": "application/pdf",
                    "size": data.count,
                    "pages": pages,
                    "renderedPages": renderedPages,
                    "truncated": truncated,
                    "images": images,
                ] as [String: Any]],
            ]
        }

        let imageMime = detectImageMime(data)
        if !imageMime.isEmpty {
            if data.count > maxImageBytes {
                throw ToolError("\(name) is larger than 8 MB.")
            }
            return [
                "ok": true,
                "content": "Attached image: \(name) (\(imageMime)). The image follows in the next user message.",
                "attachments": [[
                    "kind": "image",
                    "name": name,
                    "mime": imageMime,
                    "size": data.count,
                    "dataUrl": "data:\(imageMime);base64,\(data.base64EncodedString())",
                ] as [String: Any]],
            ]
        }

        if data.count > maxAttachTextBytes {
            throw ToolError("\(name) is too large to attach as text (limit 256 KB).")
        }
        let unsupported = "\(name) is not a supported attachment. file_attach supports PDFs, images (PNG, JPEG, WebP, GIF), and UTF-8 text files."
        if data.contains(0) { throw ToolError(unsupported) }
        guard let text = String(data: data, encoding: .utf8) else { throw ToolError(unsupported) }
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            throw ToolError("\(name) is empty.")
        }
        return [
            "ok": true,
            "content": "Attached file: \(name)\n<file name=\"\(safeName)\">\n\(text)\n</file>",
        ]
    }
}
