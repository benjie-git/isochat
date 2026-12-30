import Foundation
import Darwin

struct WorkspaceError: LocalizedError {
    let message: String
    let code: String

    init(_ message: String, _ code: String = "workspace_error") {
        self.message = message
        self.code = code
    }

    var errorDescription: String? { message }
}

/// Sandboxed filesystem layer for the iOS app. The workspace is the app's
/// Documents directory, which appears in the Files app as "isochat" thanks to
/// UIFileSharingEnabled / LSSupportsOpeningDocumentsInPlace.
final class Workspace {
    static let maxReadBytes = 2 * 1024 * 1024
    static let maxTextBytes = 5 * 1024 * 1024
    static let maxAttachBytes = 25 * 1024 * 1024
    static let maxDownloadBytes = 500 * 1024 * 1024
    static let maxWriteBytes = 2 * 1024 * 1024
    static let maxEditBytes = 50 * 1024 * 1024
    static let maxPatchEdits = 100
    static let maxSearchFileBytes = 1 * 1024 * 1024
    static let maxSearchFiles = 2000
    static let maxSearchBytes = 40 * 1024 * 1024
    static let maxSearchResults = 200
    static let maxListEntries = 500
    static let maxGlobResults = 500
    static let defaultReadLimit = 2000
    static let maxReadLimit = 5000
    static let maxDiffOutputChars = 200000
    static let maxDiffEditDistance = 2000
    static let maxAgentDocReadBytes = 1024 * 1024
    static let maxMemoryBytes = 64 * 1024
    private static let skipDirs: Set<String> = [".git"]
    // MEMORY.md is hidden from content/search tools and writes; metadata tools
    // (list, glob, info) can still see it. AGENT.md is a normal workspace file
    // that the user (or agent, when explicitly asked) can edit with file tools.
    private static let protectedAgentDocs: Set<String> = ["memory.md"]
    private static let agentMemoryAnnotation = "agent memory — managed via memory tools"

    private static func agentMemoryEntry(_ rel: String) -> String {
        "\(rel) (\(agentMemoryAnnotation))"
    }

    let root: String
    private(set) var realRoot: String?
    private let lock = NSRecursiveLock()
    let displayPath = "Files › isochat › Workspace"

    static let workspaceSubpath = "Workspace"

    static var documentsURL: URL {
        FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
    }

    static var documentsPath: String {
        documentsURL.path
    }

    static var workspaceURL: URL {
        documentsURL.appendingPathComponent(workspaceSubpath, isDirectory: true)
    }

    static var workspacePath: String {
        workspaceURL.path
    }

    init(root: String = Workspace.workspacePath) {
        var path = root
        if path.hasSuffix("/") && path.count > 1 { path.removeLast() }
        self.root = path
    }

    @discardableResult
    func initialize() throws -> String {
        lock.lock()
        defer { lock.unlock() }
        if let realRoot = realRoot { return realRoot }
        let targetExisted = FileManager.default.fileExists(atPath: root)
        try FileManager.default.createDirectory(atPath: root, withIntermediateDirectories: true)
        if !targetExisted && root == Self.workspacePath {
            Self.migrateLegacyWorkspace(to: root)
        }
        let resolved = try Self.realPath(root)
        realRoot = resolved
        return resolved
    }

    /// Earlier iOS builds used the Documents directory itself as the default
    /// workspace (and a brief build used `isoquant/Workspace`). On first launch
    /// after the move to `Workspace`, relocate existing files into it.
    private static func migrateLegacyWorkspace(to target: String) {
        let fm = FileManager.default
        let targetURL = URL(fileURLWithPath: target)
        let legacyIsoquant = documentsURL.appendingPathComponent("isoquant/Workspace", isDirectory: true)
        moveWorkspaceContents(
            from: legacyIsoquant,
            to: targetURL,
            skip: [".DS_Store"]
        )
        moveWorkspaceContents(
            from: documentsURL,
            to: targetURL,
            skip: ["Workspace", "isoquant", ".DS_Store"]
        )
        // Clean up the brief typo'd `isoquant/Workspace` layout if empty.
        let isoquantURL = documentsURL.appendingPathComponent("isoquant", isDirectory: true)
        for directory in [legacyIsoquant, isoquantURL] {
            if let items = try? fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil), items.isEmpty {
                try? fm.removeItem(at: directory)
            }
        }
    }

    private static func moveWorkspaceContents(from source: URL, to target: URL, skip: Set<String>) {
        let fm = FileManager.default
        guard let items = try? fm.contentsOfDirectory(at: source, includingPropertiesForKeys: nil) else { return }
        for item in items {
            let name = item.lastPathComponent
            if skip.contains(name) { continue }
            let destination = target.appendingPathComponent(name)
            if fm.fileExists(atPath: destination.path) { continue }
            try? fm.moveItem(at: item, to: destination)
        }
    }

    private func ensureInitialized() throws -> String {
        if let realRoot = realRoot { return realRoot }
        return try initialize()
    }

    // MARK: - Path helpers

    static func realPath(_ path: String) throws -> String {
        var buffer = [CChar](repeating: 0, count: Int(PATH_MAX))
        let result: UnsafeMutablePointer<CChar>? = buffer.withUnsafeMutableBufferPointer { ptr in
            realpath(path, ptr.baseAddress)
        }
        guard result != nil else {
            let err = errno
            if err == ELOOP {
                throw WorkspaceError("Path contains a symbolic link loop.", "outside_workspace")
            }
            if err == ENOENT || err == ENOTDIR {
                throw WorkspaceError("File not found.", "not_found")
            }
            throw WorkspaceError(String(cString: strerror(err)), "io_error")
        }
        return String(cString: buffer)
    }

    static func isInside(_ root: String, _ target: String) -> Bool {
        if root == target { return true }
        let prefix = root.hasSuffix("/") ? root : root + "/"
        return target.hasPrefix(prefix)
    }

    static func normalizeRelative(_ input: Any?, allowRoot: Bool) throws -> String {
        guard let raw = input as? String else {
            throw WorkspaceError("Path must be a string.", "invalid_arguments")
        }
        if raw.contains("\0") {
            throw WorkspaceError("Path contains an invalid character.", "invalid_path")
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            if allowRoot { return "." }
            throw WorkspaceError("Path is required.", "invalid_arguments")
        }
        if trimmed.contains("\\") {
            throw WorkspaceError("Use forward-slash paths relative to the workspace root.", "invalid_path")
        }
        if trimmed.hasPrefix("/") || trimmed.range(of: "^[a-zA-Z]:", options: .regularExpression) != nil {
            throw WorkspaceError(
                "Paths must be relative to the workspace root (absolute paths are not allowed).",
                "outside_workspace"
            )
        }
        var stack: [String] = []
        var escaped = false
        for part in trimmed.split(separator: "/", omittingEmptySubsequences: false) {
            let component = String(part)
            if component.isEmpty || component == "." { continue }
            if component == ".." {
                if let last = stack.last, last != ".." {
                    stack.removeLast()
                } else {
                    escaped = true
                    stack.append("..")
                }
            } else {
                stack.append(component)
            }
        }
        let normalized = stack.joined(separator: "/")
        if escaped || normalized == ".." || normalized.hasPrefix("../") {
            throw WorkspaceError("Path escapes the workspace root.", "outside_workspace")
        }
        if !allowRoot && (normalized.isEmpty || normalized == ".") {
            throw WorkspaceError("Specify a file path relative to the workspace root.", "invalid_path")
        }
        return normalized.isEmpty ? "." : normalized
    }

    private static func isTempFileName(_ name: String) -> Bool {
        return name.hasPrefix(".isochat-") && name.hasSuffix(".tmp")
    }

    static func isHiddenAgentDoc(_ rel: String) -> Bool {
        let text = rel.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return !text.contains("/") && protectedAgentDocs.contains(text)
    }

    static func normalizeAgentDocName(_ value: Any?) throws -> String {
        guard let raw = value as? String else {
            throw WorkspaceError("File name must be a string.", "invalid_arguments")
        }
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "agent.md": return "AGENT.md"
        case "memory.md": return "MEMORY.md"
        default:
            throw WorkspaceError("Only AGENT.md and MEMORY.md are agent documents.", "invalid_arguments")
        }
    }

    private func lstat(_ path: String) throws -> [FileAttributeKey: Any] {
        do {
            return try FileManager.default.attributesOfItem(atPath: path)
        } catch {
            throw WorkspaceError("File not found.", "not_found")
        }
    }

    private func isSymlink(_ attrs: [FileAttributeKey: Any]) -> Bool {
        (attrs[.type] as? FileAttributeType) == .typeSymbolicLink
    }

    private func isDirectory(_ attrs: [FileAttributeKey: Any]) -> Bool {
        (attrs[.type] as? FileAttributeType) == .typeDirectory
    }

    private func isRegular(_ attrs: [FileAttributeKey: Any]) -> Bool {
        (attrs[.type] as? FileAttributeType) == .typeRegular
    }

    private func linkCount(_ attrs: [FileAttributeKey: Any]) -> UInt64 {
        (attrs[.referenceCount] as? NSNumber)?.uint64Value ?? 1
    }

    private func fileSize(_ attrs: [FileAttributeKey: Any]) -> UInt64 {
        (attrs[.size] as? NSNumber)?.uint64Value ?? 0
    }

    private func modificationDate(_ attrs: [FileAttributeKey: Any]) -> String {
        let date = attrs[.modificationDate] as? Date ?? Date(timeIntervalSince1970: 0)
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: date)
    }

    // MARK: - Resolution

    func resolveExisting(_ input: Any?, allowRoot: Bool = false, allowAgentDoc: Bool = false) throws -> (rel: String, abs: String) {
        let root = try ensureInitialized()
        let rel = try Self.normalizeRelative(input, allowRoot: allowRoot)
        if !allowAgentDoc && Self.isHiddenAgentDoc(rel) {
            let name = try Self.normalizeAgentDocName(rel)
            throw WorkspaceError("\(name) is protected and cannot be accessed through the normal file tools. Use the agent layer memory tools instead.", "hidden_agent_doc")
        }
        let candidate = Self.join(root, rel == "." ? "" : rel)
        if !Self.isInside(root, candidate) {
            throw WorkspaceError("Path escapes the workspace root.", "outside_workspace")
        }
        let real: String
        do {
            real = try Self.realPath(candidate)
        } catch let error as WorkspaceError {
            if error.code == "not_found" {
                throw WorkspaceError("File not found: \(rel)", "not_found")
            }
            throw error
        }
        if !Self.isInside(root, real) {
            throw WorkspaceError("Path resolves outside the workspace root (symlink blocked).", "outside_workspace")
        }
        if !allowRoot && real == root {
            throw WorkspaceError("Specify a file path relative to the workspace root.", "invalid_path")
        }
        let cleanRel = (rel == "." || (!allowRoot && rel.isEmpty)) ? "" : rel
        return (cleanRel, real)
    }

    func resolveForWrite(_ input: Any?, allowExistingDirectory: Bool = false, allowAgentDoc: Bool = false) throws -> (rel: String, abs: String, exists: Bool) {
        let root = try ensureInitialized()
        let rel = try Self.normalizeRelative(input, allowRoot: false)
        if !allowAgentDoc && Self.isHiddenAgentDoc(rel) {
            let name = try Self.normalizeAgentDocName(rel)
            throw WorkspaceError("\(name) is protected and cannot be accessed through the normal file tools. Use the agent layer memory tools instead.", "hidden_agent_doc")
        }
        let candidate = Self.join(root, rel == "." ? "" : rel)
        if !Self.isInside(root, candidate) {
            throw WorkspaceError("Path escapes the workspace root.", "outside_workspace")
        }
        var probe = candidate
        for _ in 0..<1024 {
            let attrs: [FileAttributeKey: Any]?
            if FileManager.default.fileExists(atPath: probe) || (try? FileManager.default.attributesOfItem(atPath: probe)) != nil {
                attrs = try lstat(probe)
            } else {
                attrs = nil
            }
            if let attrs = attrs {
                if probe == candidate {
                    if isSymlink(attrs) {
                        throw WorkspaceError("Refusing to write through a symbolic link.", "outside_workspace")
                    }
                    if isDirectory(attrs) && !allowExistingDirectory {
                        throw WorkspaceError("\(rel) is a directory, not a file.", "is_directory")
                    }
                    let real = try Self.realPath(candidate)
                    if !Self.isInside(root, real) {
                        throw WorkspaceError("Path resolves outside the workspace root (symlink blocked).", "outside_workspace")
                    }
                    return (rel, real, true)
                }
                let realParent: String
                do {
                    realParent = try Self.realPath(probe)
                } catch {
                    throw WorkspaceError("Parent path contains a broken or looping symbolic link.", "outside_workspace")
                }
                if !Self.isInside(root, realParent) {
                    throw WorkspaceError("Parent directory resolves outside the workspace root (symlink blocked).", "outside_workspace")
                }
                let parentAttrs = try lstat(realParent)
                if !isDirectory(parentAttrs) {
                    throw WorkspaceError("A parent path component is not a directory.", "invalid_path")
                }
                let prefix = probe.hasSuffix("/") ? probe : probe + "/"
                let tail = candidate.hasPrefix(prefix) ? String(candidate.dropFirst(prefix.count)) : ""
                let abs = tail.isEmpty ? realParent : Self.join(realParent, tail)
                if !Self.isInside(root, abs) {
                    throw WorkspaceError("Path escapes the workspace root.", "outside_workspace")
                }
                return (rel, abs, false)
            }
            let parent = Self.dirname(probe)
            if parent == probe {
                throw WorkspaceError("Invalid path.", "invalid_path")
            }
            // A parent component that exists as a file (ENOTDIR) shows up here as
            // a non-directory nearest existing ancestor.
            if FileManager.default.fileExists(atPath: parent) {
                let parentAttrs = try? lstat(parent)
                if let parentAttrs = parentAttrs, !isDirectory(parentAttrs), !isSymlink(parentAttrs) {
                    throw WorkspaceError("A parent path component is not a directory.", "invalid_path")
                }
            }
            probe = parent
        }
        throw WorkspaceError("Invalid path.", "invalid_path")
    }

    private func prepareTarget(_ abs: String) throws -> (target: String, tmp: String) {
        let root = try ensureInitialized()
        let dir = Self.dirname(abs)
        try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        let realDir = try Self.realPath(dir)
        if !Self.isInside(root, realDir) {
            throw WorkspaceError("Target directory resolves outside the workspace root.", "outside_workspace")
        }
        let name = Self.basename(abs)
        let target = Self.join(realDir, name)
        let tmp = Self.join(realDir, ".isochat-\(getpid())-\(UUID().uuidString.lowercased()).tmp")
        return (target, tmp)
    }

    private func atomicWrite(_ abs: String, data: Data) throws {
        let (target, tmp) = try prepareTarget(abs)
        let fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL, 0o644)
        if fd < 0 {
            throw WorkspaceError("Could not create the file.", "io_error")
        }
        var ok = false
        defer {
            close(fd)
            if !ok { unlink(tmp) }
        }
        try Self.writeAll(fd: fd, data: data)
        if rename(tmp, target) != 0 {
            throw WorkspaceError("Could not write the file.", "io_error")
        }
        ok = true
    }

    // MARK: - Small POSIX helpers

    private static func join(_ base: String, _ rel: String) -> String {
        if rel.isEmpty { return base }
        if base.hasSuffix("/") { return base + rel }
        return base + "/" + rel
    }

    private static func dirname(_ path: String) -> String {
        guard let index = path.lastIndex(of: "/") else { return "." }
        if index == path.startIndex { return "/" }
        return String(path[..<index])
    }

    private static func basename(_ path: String) -> String {
        guard let index = path.lastIndex(of: "/") else { return path }
        return String(path[path.index(after: index)...])
    }

    private static func writeAll(fd: Int32, data: Data) throws {
        try data.withUnsafeBytes { raw in
            guard let base = raw.bindMemory(to: UInt8.self).baseAddress else { return }
            var offset = 0
            while offset < data.count {
                let written = Darwin.write(fd, base + offset, data.count - offset)
                if written <= 0 {
                    throw WorkspaceError("Could not write the file.", "io_error")
                }
                offset += written
            }
        }
    }

    private func rawBytes(_ abs: String, label: String, maxBytes: Int) throws -> Data {
        let attrs = try lstat(abs)
        if isDirectory(attrs) {
            throw WorkspaceError("\(label) is a directory, not a file.", "is_directory")
        }
        if linkCount(attrs) > 1 {
            throw WorkspaceError("\(label) is a hard-linked file; hard links are not allowed in the workspace.", "outside_workspace")
        }
        if Int(fileSize(attrs)) > maxBytes {
            throw WorkspaceError("\(label) is too large (limit \(maxBytes) bytes).", "file_too_large")
        }
        let fd = open(abs, O_RDONLY | O_NOFOLLOW)
        if fd < 0 {
            let err = errno
            if err == ELOOP {
                throw WorkspaceError("Refusing to read through a symbolic link.", "outside_workspace")
            }
            throw WorkspaceError("File not found: \(label)", "not_found")
        }
        defer { close(fd) }
        var st = stat()
        if fstat(fd, &st) != 0 {
            throw WorkspaceError("Could not read \(label).", "io_error")
        }
        if (st.st_mode & S_IFMT) != S_IFREG {
            throw WorkspaceError("\(label) is not a regular file.", "invalid_path")
        }
        if st.st_nlink > 1 {
            throw WorkspaceError("\(label) is a hard-linked file; hard links are not allowed in the workspace.", "outside_workspace")
        }
        if Int(st.st_size) > maxBytes {
            throw WorkspaceError("\(label) is too large (limit \(maxBytes) bytes).", "file_too_large")
        }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 64 * 1024)
        while true {
            let count = read(fd, &buffer, buffer.count)
            if count < 0 {
                if errno == EINTR { continue }
                throw WorkspaceError("Could not read \(label).", "io_error")
            }
            if count == 0 { break }
            data.append(buffer, count: count)
            if data.count > maxBytes {
                throw WorkspaceError("\(label) is too large (limit \(maxBytes) bytes).", "file_too_large")
            }
        }
        return data
    }

    private func readUTF8(_ abs: String, rel: String, maxBytes: Int) throws -> String {
        let data = try rawBytes(abs, label: rel, maxBytes: maxBytes)
        if data.contains(0) {
            throw WorkspaceError("\(rel) looks like a binary file (contains NUL bytes).", "binary_file")
        }
        guard let text = String(data: data, encoding: .utf8) else {
            throw WorkspaceError("\(rel) is not valid UTF-8 text.", "binary_file")
        }
        return text
    }

    // MARK: - Tools

    func listFiles(path input: Any? = nil, depth: Any? = nil) throws -> String {
        lock.lock()
        defer { lock.unlock() }
        let raw = (input as? String) ?? ""
        let resolved = try resolveExisting(raw.isEmpty ? "" : raw, allowRoot: true, allowAgentDoc: true)
        let attrs = try lstat(resolved.abs)
        if !isDirectory(attrs) {
            throw WorkspaceError("\(resolved.rel.isEmpty ? raw : resolved.rel) is not a directory.", "not_directory")
        }
        var maxDepth: Int
        if let number = depth as? NSNumber {
            maxDepth = number.intValue
        } else if let string = depth as? String, let parsed = Int(string) {
            maxDepth = parsed
        } else {
            maxDepth = 2
        }
        maxDepth = min(max(maxDepth, 1), 6)
        let rootAbs = resolved.abs
        let rootRel = resolved.rel
        var lines: [String] = []
        var count = 0
        var truncated = false

        func walk(_ dirAbs: String, _ dirRel: String, _ level: Int) {
            if truncated { return }
            let names: [String]
            do {
                names = try FileManager.default.contentsOfDirectory(atPath: dirAbs)
            } catch {
                lines.append(String(repeating: "  ", count: level) + "[unreadable]")
                return
            }
            let sorted = names.filter { $0 != ".DS_Store" && !Self.isTempFileName($0) }.sorted { a, b in
                let aAttrs = try? lstat(Self.join(dirAbs, a))
                let bAttrs = try? lstat(Self.join(dirAbs, b))
                let aDir = aAttrs.map { isDirectory($0) && !isSymlink($0) } ?? false
                let bDir = bAttrs.map { isDirectory($0) && !isSymlink($0) } ?? false
                if aDir != bDir { return aDir }
                return a.localizedStandardCompare(b) == .orderedAscending
            }
            for name in sorted {
                if truncated { return }
                let childAbs = Self.join(dirAbs, name)
                let childRel = dirRel.isEmpty ? name : dirRel + "/" + name
                guard let attrs = try? lstat(childAbs) else { continue }
                if isDirectory(attrs) && !isSymlink(attrs) && Self.skipDirs.contains(name) { continue }
                count += 1
                if count > Self.maxListEntries {
                    truncated = true
                    return
                }
                let indent = String(repeating: "  ", count: level)
                if isSymlink(attrs) {
                    lines.append("\(indent)\(name) -> [symlink, not followed]")
                } else if isDirectory(attrs) {
                    lines.append("\(indent)\(name)/")
                    if level + 1 < maxDepth {
                        walk(childAbs, childRel, level + 1)
                    }
                } else if dirRel.isEmpty && Self.isHiddenAgentDoc(name) {
                    lines.append("\(indent)\(Self.agentMemoryEntry(name))")
                } else {
                    lines.append("\(indent)\(name) (\(fileSize(attrs)) bytes)")
                }
            }
        }
        walk(rootAbs, rootRel, 0)
        if lines.isEmpty { return "(empty directory)" }
        var out = lines.joined(separator: "\n")
        if truncated {
            out += "\n[Truncated after \(Self.maxListEntries) entries. List a subdirectory with a smaller depth.]"
        }
        return out
    }

    func readFile(path: Any?, offset: Any? = nil, limit: Any? = nil) throws -> String {
        lock.lock()
        defer { lock.unlock() }
        let resolved = try resolveExisting(path, allowRoot: false)
        let rel = resolved.rel
        let attrs = try lstat(resolved.abs)
        if isDirectory(attrs) {
            throw WorkspaceError("\(rel) is a directory. Use file_list to list it.", "is_directory")
        }
        if linkCount(attrs) > 1 {
            throw WorkspaceError("\(rel) is a hard-linked file; hard links are not allowed in the workspace.", "outside_workspace")
        }
        var start = 1
        if let number = offset as? NSNumber { start = number.intValue }
        else if let string = offset as? String, let parsed = Int(string) { start = parsed }
        start = max(1, start)
        var count = Self.defaultReadLimit
        if let number = limit as? NSNumber { count = number.intValue }
        else if let string = limit as? String, let parsed = Int(string) { count = parsed }
        count = min(max(count, 1), Self.maxReadLimit)

        let size = Int(fileSize(attrs))
        if size > Self.maxReadBytes {
            return try readLargeFileChunk(abs: resolved.abs, rel: rel, start: start, count: count)
        }
        let text = try readUTF8(resolved.abs, rel: rel, maxBytes: Self.maxReadBytes)
        var lines: [String]
        if text.isEmpty {
            lines = []
        } else {
            lines = text.components(separatedBy: "\n").map { line in
                line.hasSuffix("\r") ? String(line.dropLast()) : line
            }
            if text.hasSuffix("\n") { lines.removeLast() }
        }
        let total = lines.count
        if total == 0 { return "\(rel): (empty file)" }
        if start > total {
            return "\(rel) has \(total) lines; offset \(start) is past the end of the file."
        }
        let end = min(total, start + count - 1)
        let width = String(end).count
        var out: [String] = []
        for index in start...end {
            let number = String(index)
            let padded = String(repeating: " ", count: max(0, width - number.count)) + number
            out.append("\(padded)\t\(lines[index - 1])")
        }
        if end < total {
            out.append("[Showing lines \(start)-\(end) of \(total). Use offset=\(end + 1) to read more.]")
        }
        return out.joined(separator: "\n")
    }

    private func readLargeFileChunk(abs: String, rel: String, start: Int, count: Int) throws -> String {
        let maxBytes = Self.maxReadBytes
        let fd = open(abs, O_RDONLY | O_NOFOLLOW)
        if fd < 0 {
            let err = errno
            if err == ELOOP {
                throw WorkspaceError("Refusing to read through a symbolic link.", "outside_workspace")
            }
            throw WorkspaceError("File not found: \(rel)", "not_found")
        }
        defer { close(fd) }
        var st = stat()
        if fstat(fd, &st) != 0 { throw WorkspaceError("Could not read \(rel).", "io_error") }
        if (st.st_mode & S_IFMT) != S_IFREG {
            throw WorkspaceError("\(rel) is not a regular file.", "invalid_path")
        }
        if st.st_nlink > 1 {
            throw WorkspaceError("\(rel) is a hard-linked file; hard links are not allowed in the workspace.", "outside_workspace")
        }

        var lineNumber = 0
        var currentLine = ""
        var currentLineBytes = 0
        var lineTruncated = false
        var selected: [String] = []
        var hasMoreLines = false
        var capped = false
        var stopped = false
        var reachedEOF = false
        var pending = Data()
        var buffer = [UInt8](repeating: 0, count: 64 * 1024)

        func completeLine(terminated: Bool) {
            if selected.count >= count {
                hasMoreLines = true
                stopped = true
                currentLine = ""
                currentLineBytes = 0
                lineTruncated = false
                return
            }
            lineNumber += 1
            if lineNumber >= start && selected.count < count {
                var line = currentLine
                if terminated && line.hasSuffix("\r") { line.removeLast() }
                if lineTruncated {
                    line += "\n[Line truncated at \(maxBytes) bytes.]"
                    capped = true
                }
                selected.append(line)
                if lineTruncated {
                    hasMoreLines = true
                    stopped = true
                }
            }
            currentLine = ""
            currentLineBytes = 0
            lineTruncated = false
        }

        func process(_ text: String) {
            for character in text {
                if stopped { break }
                if character == "\n" {
                    completeLine(terminated: true)
                } else {
                    let potentialLine = lineNumber + 1
                    if potentialLine >= start && selected.count < count {
                        let byteCount = character.utf8.count
                        if currentLineBytes + byteCount <= maxBytes {
                            currentLine.append(character)
                            currentLineBytes += byteCount
                        } else {
                            lineTruncated = true
                        }
                    }
                }
            }
        }

        while !stopped {
            let readCount = read(fd, &buffer, buffer.count)
            if readCount < 0 {
                if errno == EINTR { continue }
                throw WorkspaceError("Could not read \(rel).", "io_error")
            }
            if readCount == 0 {
                reachedEOF = true
                break
            }
            let slice = Data(buffer[0..<readCount])
            if slice.contains(0) {
                throw WorkspaceError("\(rel) looks like a binary file (contains NUL bytes).", "binary_file")
            }
            pending.append(slice)
            // Decode the longest valid UTF-8 prefix, retaining up to 3 trailing bytes.
            if pending.isEmpty { continue }
            if let text = String(data: pending, encoding: .utf8) {
                pending.removeAll()
                process(text)
                continue
            }
            var decoded = false
            let maxTrim = min(3, pending.count)
            for trim in 1...max(maxTrim, 1) where trim <= pending.count {
                let end = pending.index(pending.endIndex, offsetBy: -trim)
                let prefix = pending[pending.startIndex..<end]
                if let text = String(data: prefix, encoding: .utf8) {
                    let tail = pending[end...]
                    pending = Data(tail)
                    if !text.isEmpty { process(text) }
                    decoded = true
                    break
                }
            }
            if !decoded && pending.count > 8 {
                throw WorkspaceError("\(rel) is not valid UTF-8 text.", "binary_file")
            }
            if pending.count > 8192 {
                throw WorkspaceError("\(rel) is not valid UTF-8 text.", "binary_file")
            }
        }
        if !stopped && reachedEOF {
            if !pending.isEmpty {
                guard let tail = String(data: pending, encoding: .utf8) else {
                    throw WorkspaceError("\(rel) is not valid UTF-8 text.", "binary_file")
                }
                process(tail)
            }
            if !stopped && !currentLine.isEmpty {
                completeLine(terminated: false)
            }
        }
        if selected.isEmpty {
            if lineNumber == 0 { return "\(rel): (empty file)" }
            return "\(rel) has \(lineNumber) lines; offset \(start) is past the end of the file."
        }
        let end = start + selected.count - 1
        let width = String(end).count
        var out: [String] = []
        for (index, line) in selected.enumerated() {
            let number = String(start + index)
            let padded = String(repeating: " ", count: max(0, width - number.count)) + number
            out.append("\(padded)\t\(line)")
        }
        if hasMoreLines || capped || !reachedEOF {
            if capped {
                out.append("[Showing lines \(start)-\(end). Chunk size limit reached (\(maxBytes) bytes). Use offset=\(end + 1) to read more.]")
            } else {
                out.append("[Showing lines \(start)-\(end). Use offset=\(end + 1) to read more.]")
            }
        }
        return out.joined(separator: "\n")
    }

    func readTextFile(path: Any?, maxBytes: Int = Workspace.maxTextBytes) throws -> (rel: String, content: String) {
        lock.lock()
        defer { lock.unlock() }
        let resolved = try resolveExisting(path, allowRoot: false)
        let attrs = try lstat(resolved.abs)
        if isDirectory(attrs) {
            throw WorkspaceError("\(resolved.rel) is a directory, not a file.", "is_directory")
        }
        if linkCount(attrs) > 1 {
            throw WorkspaceError("\(resolved.rel) is a hard-linked file; hard links are not allowed in the workspace.", "outside_workspace")
        }
        let limit = min(maxBytes, Self.maxTextBytes)
        if Int(fileSize(attrs)) > limit {
            throw WorkspaceError("\(resolved.rel) is too large to check (\(fileSize(attrs)) bytes; limit \(limit)).", "file_too_large")
        }
        let content = try readUTF8(resolved.abs, rel: resolved.rel, maxBytes: limit)
        return (resolved.rel, content)
    }

    func readBytes(path: Any?, maxBytes: Int = Workspace.maxAttachBytes) throws -> (rel: String, data: Data) {
        lock.lock()
        defer { lock.unlock() }
        let resolved = try resolveExisting(path, allowRoot: false)
        let attrs = try lstat(resolved.abs)
        if isDirectory(attrs) {
            throw WorkspaceError("\(resolved.rel) is a directory, not a file.", "is_directory")
        }
        if linkCount(attrs) > 1 {
            throw WorkspaceError("\(resolved.rel) is a hard-linked file; hard links are not allowed in the workspace.", "outside_workspace")
        }
        let limit = min(maxBytes, Self.maxAttachBytes)
        if Int(fileSize(attrs)) > limit {
            throw WorkspaceError("\(resolved.rel) is too large to attach (\(fileSize(attrs)) bytes; limit \(limit)).", "file_too_large")
        }
        let data = try rawBytes(resolved.abs, label: resolved.rel, maxBytes: limit)
        return (resolved.rel, data)
    }

    func fileInfo(path: Any?) throws -> String {
        lock.lock()
        defer { lock.unlock() }
        let raw = (path as? String) ?? ""
        let resolved = try resolveExisting(raw.isEmpty ? "" : raw, allowRoot: true, allowAgentDoc: true)
        let rel = resolved.rel.isEmpty ? "." : resolved.rel
        let abs = resolved.abs
        let attrs: [FileAttributeKey: Any]
        do {
            attrs = try lstat(abs)
        } catch {
            throw WorkspaceError("File not found: \(rel)", "not_found")
        }
        let modified = modificationDate(attrs)
        if isDirectory(attrs) {
            return "\(rel): directory, modified \(modified)"
        }
        if !isRegular(attrs) {
            throw WorkspaceError("\(rel) is not a regular file or directory.", "invalid_path")
        }
        if linkCount(attrs) > 1 {
            throw WorkspaceError("\(rel) is a hard-linked file; hard links are not allowed in the workspace.", "outside_workspace")
        }
        if Self.isHiddenAgentDoc(rel) {
            let size = fileSize(attrs)
            return "\(rel): file, \(size) \(size == 1 ? "byte" : "bytes"), \(Self.agentMemoryAnnotation), modified \(modified)"
        }
        let data = try rawBytes(abs, label: rel, maxBytes: Self.maxTextBytes)
        let size = data.count
        let base = "\(rel): file, \(size) \(size == 1 ? "byte" : "bytes")"
        let fileType = Self.describeFileType(data: data, path: abs)
        let typePart = fileType.isEmpty ? "" : ", file type: \(fileType)"
        if size == 0 {
            return "\(base), 0 lines, empty text\(typePart), modified \(modified)"
        }
        if data.contains(0) {
            return "\(base), binary\(typePart), modified \(modified)"
        }
        guard let text = String(data: data, encoding: .utf8) else {
            return "\(base), binary (non-UTF-8)\(typePart), modified \(modified)"
        }
        var lines = 0
        if !text.isEmpty {
            lines = text.components(separatedBy: "\n").count
            if text.hasSuffix("\n") { lines -= 1 }
        }
        return "\(base), \(lines) \(lines == 1 ? "line" : "lines"), UTF-8 text\(typePart), modified \(modified)"
    }

    private static func describeFileType(data: Data, path: String) -> String {
        if data.starts(with: Array("%PDF-".utf8)) { return "PDF document" }
        if data.starts(with: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) { return "PNG image data" }
        if data.starts(with: [0xff, 0xd8, 0xff]) { return "JPEG image data" }
        if data.starts(with: Array("GIF8".utf8)) { return "GIF image data" }
        if data.count >= 12,
           data.subdata(in: 0..<4) == Data("RIFF".utf8),
           data.subdata(in: 8..<12) == Data("WEBP".utf8) {
            return "RIFF (little-endian) data, Web/P image"
        }
        if data.starts(with: [0x50, 0x4b, 0x03, 0x04]) { return "Zip archive data" }
        if let text = String(data: data.prefix(4096), encoding: .utf8), !text.contains("\0") {
            return "UTF-8 Unicode text"
        }
        return "data"
    }

    func fileDiff(pathA: Any?, pathB: Any?) throws -> String {
        lock.lock()
        defer { lock.unlock() }
        guard let aPath = pathA as? String, !aPath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw WorkspaceError("file_diff requires path_a.", "invalid_arguments")
        }
        guard let bPath = pathB as? String, !bPath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw WorkspaceError("file_diff requires path_b.", "invalid_arguments")
        }
        let a = try readTextFile(path: aPath)
        let b = try readTextFile(path: bPath)
        func splitLines(_ text: String) -> [String] {
            if text.isEmpty { return [] }
            var lines = text.components(separatedBy: "\n").map { $0.hasSuffix("\r") ? String($0.dropLast()) : $0 }
            if lines.last == "" { lines.removeLast() }
            return lines
        }
        let aLines = splitLines(a.content)
        let bLines = splitLines(b.content)
        let ops = Self.diffLineOps(aLines, bLines)
        guard ops.contains(where: { $0.type != "=" }) else {
            return "No differences between \(a.rel) and \(b.rel)."
        }
        let context = 3
        let changeIndexes = ops.indices.filter { ops[$0].type != "=" }
        var ranges: [(start: Int, end: Int)] = []
        for index in changeIndexes {
            let start = max(0, index - context)
            let end = min(ops.count - 1, index + context)
            if var last = ranges.last, start <= last.end + 1 {
                last.end = max(last.end, end)
                ranges[ranges.count - 1] = last
            } else {
                ranges.append((start, end))
            }
        }
        var oldBefore = [Int](repeating: 0, count: ops.count + 1)
        var newBefore = [Int](repeating: 0, count: ops.count + 1)
        for i in 0..<ops.count {
            oldBefore[i + 1] = oldBefore[i] + ((ops[i].type == "=" || ops[i].type == "-") ? 1 : 0)
            newBefore[i + 1] = newBefore[i] + ((ops[i].type == "=" || ops[i].type == "+") ? 1 : 0)
        }
        var out = ["--- a/\(a.rel)", "+++ b/\(b.rel)"]
        var length = out[0].count + out[1].count + 2
        var truncated = false
        for range in ranges {
            if truncated { break }
            let oldCount = oldBefore[range.end + 1] - oldBefore[range.start]
            let newCount = newBefore[range.end + 1] - newBefore[range.start]
            let oldStart = oldCount == 0 ? oldBefore[range.start] : oldBefore[range.start] + 1
            let newStart = newCount == 0 ? newBefore[range.start] : newBefore[range.start] + 1
            let header = "@@ -\(oldStart),\(oldCount) +\(newStart),\(newCount) @@"
            var section = [header]
            for i in range.start...range.end {
                let op = ops[i]
                let prefix: String
                switch op.type {
                case "=": prefix = " "
                case "-": prefix = "-"
                default: prefix = "+"
                }
                section.append(prefix + op.text)
            }
            for line in section {
                if length + line.count + 1 > Self.maxDiffOutputChars {
                    truncated = true
                    break
                }
                out.append(line)
                length += line.count + 1
            }
        }
        if truncated {
            out.append("[Diff truncated at \(Self.maxDiffOutputChars) characters. Compare smaller files or inspect specific sections.]")
        }
        return out.joined(separator: "\n")
    }

    struct DiffOp {
        let type: String
        let text: String
    }

    static func diffMiddleOps(_ a: [String], _ b: [String]) -> [DiffOp] {
        let n = a.count
        let m = b.count
        if n == 0 { return b.map { DiffOp(type: "+", text: $0) } }
        if m == 0 { return a.map { DiffOp(type: "-", text: $0) } }
        let maxD = n + m
        let offset = maxD + 1
        var v = [Int](repeating: 0, count: 2 * maxD + 3)
        v[offset + 1] = 0
        var trace: [[Int]] = []
        let limit = min(maxD, maxDiffEditDistance)
        var found = -1
        for d in 0...limit {
            var snapshot = [Int](repeating: 0, count: 2 * d + 1)
            var k = -d
            while k <= d {
                var x: Int
                if k == -d || (k != d && v[offset + k - 1] < v[offset + k + 1]) {
                    x = v[offset + k + 1]
                } else {
                    x = v[offset + k - 1] + 1
                }
                var y = x - k
                while x < n && y < m && a[x] == b[y] {
                    x += 1
                    y += 1
                }
                v[offset + k] = x
                snapshot[k + d] = x
                if x >= n && y >= m {
                    found = d
                    break
                }
                k += 2
            }
            trace.append(snapshot)
            if found >= 0 { break }
        }
        if found < 0 {
            return a.map { DiffOp(type: "-", text: $0) } + b.map { DiffOp(type: "+", text: $0) }
        }
        var ops: [DiffOp] = []
        var x = n
        var y = m
        var d = found
        while d > 0 {
            let prev = trace[d - 1]
            let prevOffset = d - 1
            func getPrev(_ k: Int) -> Int {
                let index = k + prevOffset
                return index >= 0 && index < prev.count ? prev[index] : -1_000_000_000
            }
            let k = x - y
            let prevK: Int
            if k == -d || (k != d && getPrev(k - 1) < getPrev(k + 1)) {
                prevK = k + 1
            } else {
                prevK = k - 1
            }
            let prevX = getPrev(prevK)
            let prevY = prevX - prevK
            while x > prevX && y > prevY {
                ops.append(DiffOp(type: "=", text: a[x - 1]))
                x -= 1
                y -= 1
            }
            if x == prevX {
                ops.append(DiffOp(type: "+", text: b[y - 1]))
                y -= 1
            } else {
                ops.append(DiffOp(type: "-", text: a[x - 1]))
                x -= 1
            }
            d -= 1
        }
        while x > 0 && y > 0 {
            ops.append(DiffOp(type: "=", text: a[x - 1]))
            x -= 1
            y -= 1
        }
        while x > 0 {
            ops.append(DiffOp(type: "-", text: a[x - 1]))
            x -= 1
        }
        while y > 0 {
            ops.append(DiffOp(type: "+", text: b[y - 1]))
            y -= 1
        }
        return ops.reversed()
    }

    static func diffLineOps(_ a: [String], _ b: [String]) -> [DiffOp] {
        var prefix = 0
        while prefix < a.count && prefix < b.count && a[prefix] == b[prefix] { prefix += 1 }
        var suffix = 0
        while suffix < a.count - prefix && suffix < b.count - prefix && a[a.count - 1 - suffix] == b[b.count - 1 - suffix] {
            suffix += 1
        }
        var ops: [DiffOp] = []
        for i in 0..<prefix { ops.append(DiffOp(type: "=", text: a[i])) }
        let aMid = Array(a[prefix..<(a.count - suffix)])
        let bMid = Array(b[prefix..<(b.count - suffix)])
        ops.append(contentsOf: diffMiddleOps(aMid, bMid))
        for i in (a.count - suffix)..<a.count { ops.append(DiffOp(type: "=", text: a[i])) }
        return ops
    }

    func globFiles(pattern: Any?, path: Any? = nil) throws -> String {
        lock.lock()
        defer { lock.unlock() }
        guard let rawPattern = pattern as? String,
              !rawPattern.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw WorkspaceError("Glob pattern is required.", "invalid_arguments")
        }
        if rawPattern.count > 500 {
            throw WorkspaceError("Glob pattern is too long.", "invalid_arguments")
        }
        guard let match = Self.makeGlobMatcher(rawPattern) else {
            throw WorkspaceError("Invalid glob pattern.", "invalid_arguments")
        }
        let rawPath = (path as? String) ?? ""
        let resolved = try resolveExisting(rawPath.isEmpty ? "" : rawPath, allowRoot: true, allowAgentDoc: true)
        let rootAttrs = try lstat(resolved.abs)
        var results: [String] = []
        var truncated = false

        func consider(_ fileRel: String) {
            if truncated || !match(fileRel) { return }
            results.append(fileRel)
            if results.count >= Self.maxGlobResults { truncated = true }
        }

        func walk(_ dirAbs: String, _ dirRel: String) {
            if truncated { return }
            guard let names = try? FileManager.default.contentsOfDirectory(atPath: dirAbs) else { return }
            for name in names.sorted() {
                if truncated { return }
                if name == ".DS_Store" || Self.isTempFileName(name) { continue }
                let childAbs = Self.join(dirAbs, name)
                let childRel = dirRel.isEmpty ? name : dirRel + "/" + name
                guard let attrs = try? lstat(childAbs) else { continue }
                if isSymlink(attrs) { continue }
                if isDirectory(attrs) {
                    if Self.skipDirs.contains(name) { continue }
                    walk(childAbs, childRel)
                } else if isRegular(attrs) {
                    if linkCount(attrs) > 1 { continue }
                    consider(childRel)
                }
            }
        }

        if isDirectory(rootAttrs) {
            walk(resolved.abs, resolved.rel)
        } else if isRegular(rootAttrs) && linkCount(rootAttrs) <= 1 {
            consider(resolved.rel)
        }

        if results.isEmpty { return "No files match \(rawPattern)." }
        results.sort()
        var out = results.map { Self.isHiddenAgentDoc($0) ? Self.agentMemoryEntry($0) : $0 }.joined(separator: "\n")
        if truncated {
            out += "\n[Results truncated after \(Self.maxGlobResults) files. Use a narrower pattern or path.]"
        }
        return out
    }

    func searchFiles(pattern: Any?, path: Any? = nil, include: Any? = nil) throws -> String {
        lock.lock()
        defer { lock.unlock() }
        guard let pattern = pattern as? String, !pattern.isEmpty else {
            throw WorkspaceError("Search pattern is required.", "invalid_arguments")
        }
        if pattern.count > 500 {
            throw WorkspaceError("Search pattern is too long.", "invalid_arguments")
        }
        let regex: NSRegularExpression
        do {
            regex = try NSRegularExpression(pattern: pattern)
        } catch {
            throw WorkspaceError("Invalid regular expression: \(error.localizedDescription)", "invalid_arguments")
        }
        let includeMatch = Self.makeGlobMatcher(include as? String)
        let rawPath = (path as? String) ?? ""
        let resolved = try resolveExisting(rawPath.isEmpty ? "" : rawPath, allowRoot: true)
        let rootAttrs = try lstat(resolved.abs)
        var results: [String] = []
        var truncated = false
        var filesScanned = 0
        var bytesScanned = 0

        func searchOne(_ fileAbs: String, _ fileRel: String) {
            if truncated { return }
            if let includeMatch = includeMatch, !includeMatch(fileRel) { return }
            if filesScanned >= Self.maxSearchFiles || bytesScanned >= Self.maxSearchBytes {
                truncated = true
                return
            }
            guard let attrs = try? lstat(fileAbs) else { return }
            if !isRegular(attrs) || isSymlink(attrs) || linkCount(attrs) > 1 { return }
            let size = Int(fileSize(attrs))
            if size > Self.maxSearchFileBytes { return }
            filesScanned += 1
            bytesScanned += size
            guard let data = try? Data(contentsOf: URL(fileURLWithPath: fileAbs)), !data.contains(0),
                  let text = String(data: data, encoding: .utf8) else { return }
            let lines = text.components(separatedBy: "\n")
            for (index, rawLine) in lines.enumerated() {
                let line = rawLine.hasSuffix("\r") ? String(rawLine.dropLast()) : rawLine
                let range = NSRange(location: 0, length: (line as NSString).length)
                if regex.firstMatch(in: line, range: range) != nil {
                    let snippet = line.count > 300 ? String(line.prefix(300)) + "…" : line
                    results.append("\(fileRel):\(index + 1): \(snippet.trimmingCharacters(in: .whitespacesAndNewlines))")
                    if results.count >= Self.maxSearchResults {
                        truncated = true
                        return
                    }
                }
            }
        }

        func walk(_ dirAbs: String, _ dirRel: String) {
            if truncated { return }
            guard let names = try? FileManager.default.contentsOfDirectory(atPath: dirAbs) else { return }
            for name in names.sorted() {
                if truncated { return }
                if Self.isTempFileName(name) { continue }
                if dirRel.isEmpty && Self.isHiddenAgentDoc(name) { continue }
                let childAbs = Self.join(dirAbs, name)
                let childRel = dirRel.isEmpty ? name : dirRel + "/" + name
                guard let attrs = try? lstat(childAbs) else { continue }
                if isSymlink(attrs) { continue }
                if isDirectory(attrs) {
                    if Self.skipDirs.contains(name) { continue }
                    walk(childAbs, childRel)
                } else if isRegular(attrs) {
                    searchOne(childAbs, childRel)
                }
            }
        }

        if isDirectory(rootAttrs) {
            walk(resolved.abs, resolved.rel)
        } else {
            searchOne(resolved.abs, resolved.rel)
        }
        if results.isEmpty { return "No matches for /\(pattern)/." }
        var out = results.joined(separator: "\n")
        if truncated { out += "\n[Results truncated. Narrow the search or use include.]" }
        return out
    }

    private static func makeGlobMatcher(_ include: String?) -> ((String) -> Bool)? {
        guard let raw = include, !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        var glob = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if glob.hasPrefix("./") { glob.removeFirst(2) }
        var out = "^"
        var i = glob.startIndex
        while i < glob.endIndex {
            let ch = glob[i]
            if ch == "*" {
                let next = glob.index(after: i)
                if next < glob.endIndex && glob[next] == "*" {
                    out += ".*"
                    var after = glob.index(after: next)
                    if after < glob.endIndex && glob[after] == "/" {
                        after = glob.index(after: after)
                    }
                    i = after
                    continue
                } else {
                    out += "[^/]*"
                }
            } else if ch == "?" {
                out += "[^/]"
            } else if ".+^${}()|[]\\".contains(ch) {
                out += "\\\(ch)"
            } else {
                out.append(ch)
            }
            i = glob.index(after: i)
        }
        out += "$"
        guard let regex = try? NSRegularExpression(pattern: out) else { return nil }
        let hasSlash = glob.contains("/")
        return { relPath in
            let target: String
            if hasSlash {
                target = relPath
            } else if let slash = relPath.lastIndex(of: "/") {
                target = String(relPath[relPath.index(after: slash)...])
            } else {
                target = relPath
            }
            let range = NSRange(location: 0, length: (target as NSString).length)
            return regex.firstMatch(in: target, range: range) != nil
        }
    }

    func writeFile(path: Any?, content: Any?) throws -> String {
        lock.lock()
        defer { lock.unlock() }
        guard let content = content as? String else {
            throw WorkspaceError("content must be a string.", "invalid_arguments")
        }
        let data = Data(content.utf8)
        if data.count > Self.maxWriteBytes {
            throw WorkspaceError("Content is too large (\(data.count) bytes; limit \(Self.maxWriteBytes)).", "file_too_large")
        }
        let target = try resolveForWrite(path)
        var previousSize: Int?
        if target.exists, let attrs = try? lstat(target.abs) {
            previousSize = Int(fileSize(attrs))
        }
        try atomicWrite(target.abs, data: data)
        let lines = content.isEmpty ? 0 : content.components(separatedBy: "\n").count
        if target.exists {
            let prev = previousSize.map { ", was \($0) bytes" } ?? ""
            return "Updated \(target.rel) (\(data.count) bytes, \(lines) lines\(prev))."
        }
        return "Created \(target.rel) (\(data.count) bytes, \(lines) lines)."
    }

    func writeBytes(path: Any?, data: Data, maxBytes: Int = Workspace.maxAttachBytes, overwrite: Bool = true) throws -> String {
        lock.lock()
        defer { lock.unlock() }
        let limit = min(maxBytes, Self.maxAttachBytes)
        if data.count > limit {
            throw WorkspaceError("Content is too large (\(data.count) bytes; limit \(limit)).", "file_too_large")
        }
        let target = try resolveForWrite(path)
        if target.exists && !overwrite {
            throw WorkspaceError("\(target.rel) already exists. Choose a different path or set overwrite to true.", "already_exists")
        }
        try atomicWrite(target.abs, data: data)
        return "Saved \(target.rel) (\(data.count) bytes\(target.exists ? ", replaced existing file" : ""))."
    }

    /// Streams bytes into a temporary file and atomically renames it into place.
    func writeStream(
        path: Any?,
        maxBytes: Int = Workspace.maxDownloadBytes,
        overwrite: Bool = false,
        producer: (@escaping (Data) throws -> Void) throws -> Void
    ) throws -> (rel: String, bytes: Int, replaced: Bool) {
        lock.lock()
        defer { lock.unlock() }
        let limit = min(maxBytes, Self.maxDownloadBytes)
        let target = try resolveForWrite(path)
        if target.exists && !overwrite {
            throw WorkspaceError("\(target.rel) already exists. Choose a different path or set overwrite to true.", "already_exists")
        }
        let (finalTarget, tmp) = try prepareTarget(target.abs)
        let fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL, 0o644)
        if fd < 0 {
            throw WorkspaceError("Could not create the file.", "io_error")
        }
        var total = 0
        var completed = false
        defer {
            close(fd)
            if !completed { unlink(tmp) }
        }
        do {
            try producer { chunk in
                if chunk.isEmpty { return }
                total += chunk.count
                if total > limit {
                    throw WorkspaceError("File is too large (\(total) bytes so far; limit \(limit) bytes).", "file_too_large")
                }
                try Self.writeAll(fd: fd, data: chunk)
            }
            if rename(tmp, finalTarget) != 0 {
                throw WorkspaceError("Could not save the downloaded file.", "io_error")
            }
            completed = true
        } catch {
            throw error
        }
        return (target.rel, total, target.exists)
    }

    func moveFile(source: Any?, destination: Any?, overwrite: Bool = false) throws -> String {
        lock.lock()
        defer { lock.unlock() }
        let root = try ensureInitialized()
        let from = try resolveExisting(source, allowRoot: false)
        let lexicalSource = Self.join(root, from.rel)
        if lexicalSource != from.abs {
            throw WorkspaceError("Refusing to move a symbolic link or a path through one.", "outside_workspace")
        }
        let attrs = try lstat(from.abs)
        if isSymlink(attrs) {
            throw WorkspaceError("Refusing to move a symbolic link.", "outside_workspace")
        }
        let isDir = isDirectory(attrs)
        if !isDir && !isRegular(attrs) {
            throw WorkspaceError("\(from.rel) is not a regular file or directory.", "invalid_path")
        }
        if !isDir && linkCount(attrs) > 1 {
            throw WorkspaceError("\(from.rel) is a hard-linked file; hard links are not allowed in the workspace.", "outside_workspace")
        }
        let to = try resolveForWrite(destination, allowExistingDirectory: true)
        if to.abs == from.abs {
            throw WorkspaceError(isDir ? "Source and destination are the same directory." : "Source and destination are the same file.", "invalid_arguments")
        }
        if isDir && (Self.isInside(from.abs, to.abs) || Self.isInside(to.abs, from.abs)) {
            throw WorkspaceError("Cannot move a directory into itself, into its own subdirectory, or onto a parent directory.", "invalid_arguments")
        }
        if to.exists, let destAttrs = try? lstat(to.abs) {
            if isDir && !isDirectory(destAttrs) {
                throw WorkspaceError("\(to.rel) exists and is not a directory.", "not_directory")
            }
            if !isDir && isDirectory(destAttrs) {
                throw WorkspaceError("\(to.rel) is a directory, not a file.", "is_directory")
            }
            if !overwrite {
                throw WorkspaceError("\(to.rel) already exists. Choose a different destination or set overwrite to true.", "already_exists")
            }
        }
        let targetDir = Self.dirname(to.abs)
        try FileManager.default.createDirectory(atPath: targetDir, withIntermediateDirectories: true)
        let realDir = try Self.realPath(targetDir)
        if !Self.isInside(root, realDir) {
            throw WorkspaceError("Target directory resolves outside the workspace root.", "outside_workspace")
        }
        let targetAbs = Self.join(realDir, Self.basename(to.abs))
        if targetAbs == from.abs {
            throw WorkspaceError(isDir ? "Source and destination are the same directory." : "Source and destination are the same file.", "invalid_arguments")
        }
        if !overwrite && FileManager.default.fileExists(atPath: targetAbs) {
            throw WorkspaceError("\(to.rel) already exists. Choose a different destination or set overwrite to true.", "already_exists")
        }
        if rename(from.abs, targetAbs) != 0 {
            let code = errno
            if isDir && (code == ENOTEMPTY || code == EEXIST) {
                throw WorkspaceError("\(to.rel) is not empty; cannot overwrite a non-empty directory.", "already_exists")
            }
            throw WorkspaceError("Could not move \(from.rel).", "io_error")
        }
        return isDir ? "Moved \(from.rel) to \(to.rel) (directory)." : "Moved \(from.rel) to \(to.rel) (\(fileSize(attrs)) bytes)."
    }

    func editFile(path: Any?, oldString: Any?, newString: Any?, replaceAll: Bool = false) throws -> String {
        lock.lock()
        defer { lock.unlock() }
        guard let oldString = oldString as? String, !oldString.isEmpty else {
            throw WorkspaceError("old_string must be a non-empty string.", "invalid_arguments")
        }
        guard let newString = newString as? String else {
            throw WorkspaceError("new_string must be a string.", "invalid_arguments")
        }
        if oldString == newString {
            throw WorkspaceError("old_string and new_string are identical; nothing to change.", "invalid_arguments")
        }
        let oldNorm = oldString.replacingOccurrences(of: "\r\n", with: "\n")
        let newNorm = newString.replacingOccurrences(of: "\r\n", with: "\n")
        let resolved = try resolveExisting(path, allowRoot: false)
        let rel = resolved.rel
        let attrs = try lstat(resolved.abs)
        if isDirectory(attrs) {
            throw WorkspaceError("\(rel) is a directory, not a file.", "is_directory")
        }
        if linkCount(attrs) > 1 {
            throw WorkspaceError("\(rel) is a hard-linked file; hard links are not allowed in the workspace.", "outside_workspace")
        }
        if Int(fileSize(attrs)) > Self.maxEditBytes {
            throw WorkspaceError("\(rel) is too large to edit (limit \(Self.maxEditBytes) bytes).", "file_too_large")
        }
        let raw = try readUTF8(resolved.abs, rel: rel, maxBytes: Self.maxEditBytes)
        let usesCrlf = raw.contains("\r\n")
        let fileText = raw.replacingOccurrences(of: "\r\n", with: "\n")
        var positions: [Int] = []
        var searchStart = fileText.startIndex
        while let range = fileText.range(of: oldNorm, range: searchStart..<fileText.endIndex) {
            positions.append(fileText.distance(from: fileText.startIndex, to: range.lowerBound))
            searchStart = range.upperBound
            if positions.count > 1000 { break }
        }
        if positions.isEmpty {
            throw WorkspaceError(
                "old_string was not found in \(rel). Read the file again and copy the exact text (do not include line-number prefixes).",
                "no_match"
            )
        }
        if positions.count > 1 && !replaceAll {
            let lineNumbers = positions.prefix(5).map { pos -> Int in
                let endIndex = fileText.index(fileText.startIndex, offsetBy: pos)
                return fileText[fileText.startIndex..<endIndex].reduce(1) { $1 == "\n" ? $0 + 1 : $0 }
            }
            let more = positions.count > 5 ? ", …" : ""
            throw WorkspaceError(
                "old_string matches \(positions.count) locations in \(rel) (lines \(lineNumbers.map(String.init).joined(separator: ", "))\(more)). Include more surrounding text or set replace_all to true.",
                "ambiguous_match"
            )
        }
        var updated: String
        var replaced: Int
        if replaceAll {
            let parts = fileText.components(separatedBy: oldNorm)
            updated = parts.joined(separator: newNorm)
            replaced = parts.count - 1
        } else {
            let pos = positions[0]
            let start = fileText.index(fileText.startIndex, offsetBy: pos)
            let end = fileText.index(start, offsetBy: oldNorm.count)
            updated = String(fileText[..<start]) + newNorm + String(fileText[end...])
            replaced = 1
        }
        let out = usesCrlf ? updated.replacingOccurrences(of: "\n", with: "\r\n") : updated
        if out.utf8.count > Self.maxEditBytes {
            throw WorkspaceError("The edited file would exceed the size limit (\(Self.maxEditBytes) bytes).", "file_too_large")
        }
        try atomicWrite(resolved.abs, data: Data(out.utf8))
        let oldLines = oldNorm.components(separatedBy: "\n").count
        let newLines = newNorm.components(separatedBy: "\n").count
        let delta = (newLines - oldLines) * replaced
        let deltaText = delta == 0 ? "line count unchanged" : "\(delta > 0 ? "+" : "")\(delta) lines"
        return "Edited \(rel): replaced \(replaced) \(replaced == 1 ? "occurrence" : "occurrences") (\(deltaText))."
    }

    func patchFile(path: Any?, edits: Any?) throws -> String {
        guard let rawEdits = edits as? [Any], !rawEdits.isEmpty else {
            throw WorkspaceError("edits must be a non-empty array.", "invalid_arguments")
        }
        if rawEdits.count > Self.maxPatchEdits {
            throw WorkspaceError("Too many edits (\(rawEdits.count); limit \(Self.maxPatchEdits)).", "invalid_arguments")
        }
        struct Prepared {
            let oldNorm: String
            let newNorm: String
            let replaceAll: Bool
        }
        var prepared: [Prepared] = []
        for (index, raw) in rawEdits.enumerated() {
            let label = "Edit \(index + 1)"
            guard let edit = raw as? [String: Any] else {
                throw WorkspaceError("\(label) must be an object with old_string and new_string.", "invalid_arguments")
            }
            guard let oldString = edit["old_string"] as? String, !oldString.isEmpty else {
                throw WorkspaceError("\(label): old_string must be a non-empty string.", "invalid_arguments")
            }
            guard let newString = edit["new_string"] as? String else {
                throw WorkspaceError("\(label): new_string must be a string.", "invalid_arguments")
            }
            let oldNorm = oldString.replacingOccurrences(of: "\r\n", with: "\n")
            let newNorm = newString.replacingOccurrences(of: "\r\n", with: "\n")
            if oldNorm == newNorm {
                throw WorkspaceError("\(label): old_string and new_string are identical; nothing to change.", "invalid_arguments")
            }
            let replaceAll = (edit["replace_all"] as? Bool) == true
            prepared.append(Prepared(oldNorm: oldNorm, newNorm: newNorm, replaceAll: replaceAll))
        }
        lock.lock()
        defer { lock.unlock() }
        let resolved = try resolveExisting(path, allowRoot: false)
        let rel = resolved.rel
        let attrs = try lstat(resolved.abs)
        if isDirectory(attrs) {
            throw WorkspaceError("\(rel) is a directory, not a file.", "is_directory")
        }
        if linkCount(attrs) > 1 {
            throw WorkspaceError("\(rel) is a hard-linked file; hard links are not allowed in the workspace.", "outside_workspace")
        }
        if Int(fileSize(attrs)) > Self.maxEditBytes {
            throw WorkspaceError("\(rel) is too large to patch (limit \(Self.maxEditBytes) bytes).", "file_too_large")
        }
        let rawText = try readUTF8(resolved.abs, rel: rel, maxBytes: Self.maxEditBytes)
        let usesCrlf = rawText.contains("\r\n")
        let fileText = rawText.replacingOccurrences(of: "\r\n", with: "\n")

        struct RangeEdit {
            let start: Int
            let end: Int
            let replacement: String
            let editIndex: Int
        }
        let nsText = fileText as NSString
        let nsLength = nsText.length
        var ranges: [RangeEdit] = []
        var matchErrors: [String] = []
        for (editIndex, edit) in prepared.enumerated() {
            let needle = edit.oldNorm as NSString
            var positions: [Int] = []
            var from = 0
            while from <= nsLength {
                let searchRange = NSRange(location: from, length: nsLength - from)
                let found = nsText.range(of: edit.oldNorm, options: [], range: searchRange)
                if found.location == NSNotFound { break }
                positions.append(found.location)
                from = found.location + max(1, found.length)
                if !edit.replaceAll && positions.count > 1000 { break }
            }
            let label = "Edit \(editIndex + 1)"
            if positions.isEmpty {
                matchErrors.append("\(label): old_string was not found in \(rel). Read the file again and copy the exact text (do not include line-number prefixes).")
                continue
            }
            if positions.count > 1 && !edit.replaceAll {
                let lineNumbers = positions.prefix(5).map { pos -> Int in
                    nsText.substring(to: pos).reduce(1) { $1 == "\n" ? $0 + 1 : $0 }
                }
                let more = positions.count > 5 ? ", …" : ""
                matchErrors.append("\(label): old_string matches \(positions.count) locations in \(rel) (lines \(lineNumbers.map(String.init).joined(separator: ", "))\(more)). Include more surrounding text or set replace_all to true.")
                continue
            }
            let chosen = edit.replaceAll ? positions : [positions[0]]
            for pos in chosen {
                ranges.append(RangeEdit(
                    start: pos,
                    end: pos + needle.length,
                    replacement: edit.newNorm,
                    editIndex: editIndex
                ))
            }
        }
        if !matchErrors.isEmpty {
            throw WorkspaceError(matchErrors.joined(separator: "\n"), "no_match")
        }
        // Convert UTF-16 offsets (distance computed on String indices) consistently.
        ranges.sort { $0.start < $1.start || ($0.start == $1.start && $0.end < $1.end) }
        var overlapErrors: [String] = []
        for i in 1..<ranges.count {
            let previous = ranges[i - 1]
            let current = ranges[i]
            if current.start < previous.end {
                let left = previous.editIndex == current.editIndex
                    ? "Edit \(current.editIndex + 1)"
                    : "Edit \(previous.editIndex + 1) and edit \(current.editIndex + 1)"
                overlapErrors.append("\(left) overlap in \(rel); make each old_string context distinct and non-overlapping.")
            }
        }
        if !overlapErrors.isEmpty {
            throw WorkspaceError(overlapErrors.joined(separator: "\n"), "overlap")
        }
        var updated = ""
        var cursor = 0
        for range in ranges {
            if range.start < cursor { continue }
            updated += nsText.substring(with: NSRange(location: cursor, length: range.start - cursor))
            updated += range.replacement
            cursor = range.end
        }
        updated += nsText.substring(from: cursor)
        let out = usesCrlf ? updated.replacingOccurrences(of: "\n", with: "\r\n") : updated
        if out.utf8.count > Self.maxEditBytes {
            throw WorkspaceError("The edited file would exceed the size limit (\(Self.maxEditBytes) bytes).", "file_too_large")
        }
        try atomicWrite(resolved.abs, data: Data(out.utf8))
        let lineCount = { (text: String) -> Int in text.isEmpty ? 0 : text.components(separatedBy: "\n").count }
        let delta = lineCount(updated) - lineCount(fileText)
        // Positions computed with String.distance are UTF-16 code unit offsets
        // because String indices in Swift advance by Character, not UTF-16.
        _ = delta
        let applied = ranges.count
        let deltaText = delta == 0 ? "line count unchanged" : "\(delta > 0 ? "+" : "")\(delta) lines"
        return "Patched \(rel): applied \(prepared.count) \(prepared.count == 1 ? "edit" : "edits") (\(applied) \(applied == 1 ? "replacement" : "replacements"), \(deltaText))."
    }

    func convertFile(source: Any?, destination: Any?, overwrite: Bool = false, cancel: CancellationToken? = nil) throws -> String {
        lock.lock()
        defer { lock.unlock() }
        return try FileConvert.convert(workspace: self, source: source, destination: destination, overwrite: overwrite, cancel: cancel)
    }

    // MARK: - Agent documents (AGENT.md / MEMORY.md)

    func readAgentDoc(_ name: Any?) throws -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let docName = try Self.normalizeAgentDocName(name)
        let root = try ensureInitialized()
        let resolved: (rel: String, abs: String)
        do {
            resolved = try resolveExisting(docName, allowRoot: false, allowAgentDoc: true)
        } catch let error as WorkspaceError where error.code == "not_found" {
            return ["exists": false, "name": docName, "content": ""]
        }
        if Self.join(root, docName) != resolved.abs {
            throw WorkspaceError("Refusing to read an agent document through a symbolic link.", "outside_workspace")
        }
        let attrs = try lstat(resolved.abs)
        if !isRegular(attrs) {
            throw WorkspaceError("\(docName) is not a regular file.", "invalid_path")
        }
        if linkCount(attrs) > 1 {
            throw WorkspaceError("\(docName) is a hard-linked file; hard links are not allowed in the workspace.", "outside_workspace")
        }
        if Int(fileSize(attrs)) > Self.maxAgentDocReadBytes {
            throw WorkspaceError("\(docName) is too large (\(fileSize(attrs)) bytes; limit \(Self.maxAgentDocReadBytes)).", "file_too_large")
        }
        let content = try readUTF8(resolved.abs, rel: docName, maxBytes: Self.maxAgentDocReadBytes)
        return ["exists": true, "name": docName, "content": content]
    }

    func writeAgentDoc(_ name: Any?, content: Any?, allowAgentFile: Bool = false) throws -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let docName = try Self.normalizeAgentDocName(name)
        guard docName == "MEMORY.md" || (allowAgentFile && docName == "AGENT.md") else {
            throw WorkspaceError("AGENT.md is not editable with the memory tools; use the file tools instead.", "invalid_arguments")
        }
        guard let text = content as? String else {
            throw WorkspaceError("content must be a string.", "invalid_arguments")
        }
        let data = Data(text.utf8)
        let limit = docName == "AGENT.md" ? Self.maxAgentDocReadBytes : Self.maxMemoryBytes
        if data.count > limit {
            throw WorkspaceError("\(docName) would be \(data.count) bytes; the limit is \(limit) bytes.", "file_too_large")
        }
        let target = try resolveForWrite(docName, allowExistingDirectory: false, allowAgentDoc: true)
        if target.exists {
            let attrs = try lstat(target.abs)
            if isSymlink(attrs) {
                throw WorkspaceError("Refusing to write through a symbolic link.", "outside_workspace")
            }
            if !isRegular(attrs) {
                throw WorkspaceError("\(docName) is not a regular file.", "invalid_path")
            }
            if linkCount(attrs) > 1 {
                throw WorkspaceError("\(docName) is a hard-linked file; hard links are not allowed in the workspace.", "outside_workspace")
            }
        }
        try atomicWrite(target.abs, data: data)
        return ["name": docName, "bytes": data.count, "created": !target.exists]
    }

    func ensureAgentDocs(agentTemplate: Any?, memoryTemplate: Any?) throws -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        _ = try ensureInitialized()
        let templates: [(String, String)] = [
            ("AGENT.md", (agentTemplate as? String) ?? "<!-- AGENT.md -->\n"),
            ("MEMORY.md", (memoryTemplate as? String) ?? "# Memory\n"),
        ]
        var created: [String] = []
        for (docName, template) in templates {
            var exists = false
            do {
                _ = try resolveExisting(docName, allowRoot: false, allowAgentDoc: true)
                exists = true
            } catch let error as WorkspaceError where error.code == "not_found" {
                exists = false
            }
            if exists { continue }
            let target = try resolveForWrite(docName, allowExistingDirectory: false, allowAgentDoc: true)
            if target.exists { continue }
            try atomicWrite(target.abs, data: Data(template.utf8))
            created.append(docName)
        }
        return ["created": created, "names": ["AGENT.md", "MEMORY.md"]]
    }
}
