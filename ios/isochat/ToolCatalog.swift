import Foundation

/// Loads the tool definitions emitted from lib/tool-definitions.js by
/// ios/scripts/sync-web.mjs, and filters them the same way as the desktop app.
enum ToolCatalog {
    struct Entry {
        let groups: [String]
        let definition: [String: Any]
        let name: String
    }

    static let entries: [Entry] = {
        // The JSON lives alongside the web assets inside the bundled `Web`
        // folder reference, not at the bundle root.
        let url = Bundle.main.url(forResource: "tool-definitions", withExtension: "json", subdirectory: "Web")
            ?? Bundle.main.url(forResource: "tool-definitions", withExtension: "json")
        guard let url = url,
              let data = try? Data(contentsOf: url),
              let json = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else {
            return []
        }
        var out: [Entry] = []
        for item in json {
            guard let groups = item["groups"] as? [String],
                  let definition = item["definition"] as? [String: Any],
                  let fn = definition["function"] as? [String: Any],
                  let name = fn["name"] as? String else { continue }
            out.append(Entry(groups: groups, definition: definition, name: name))
        }
        return out
    }()

    static var names: Set<String> { Set(entries.map { $0.name }) }

    static func allowed(_ entry: Entry, allowFiles: Bool, allowWeb: Bool, allowAgent: Bool = false) -> Bool {
        if !allowFiles && (entry.groups.contains("read") || entry.groups.contains("write")) {
            return false
        }
        if !allowWeb && entry.groups.contains("web") {
            return false
        }
        if !allowAgent && entry.groups.contains("agent") {
            return false
        }
        return true
    }

    static func definitions(allowFiles: Bool, allowWeb: Bool, allowAgent: Bool = false) -> [[String: Any]] {
        entries
            .filter { allowed($0, allowFiles: allowFiles, allowWeb: allowWeb, allowAgent: allowAgent) }
            .map { $0.definition }
    }

    static func find(_ name: String) -> Entry? {
        entries.first { $0.name == name }
    }
}
