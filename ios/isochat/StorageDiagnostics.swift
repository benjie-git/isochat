import Foundation
import WebKit

/// Writes a non-sensitive snapshot of the app's persistent storage to
/// Documents/isochat-storage-diagnostics.json after launch. This helps diagnose
/// cases where settings survive while chats or Keychain keys appear missing.
enum StorageDiagnostics {
    static func schedule(webView: WKWebView, serverPort: UInt16?) {
        for delay in [3.0, 10.0] {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak webView] in
                guard let webView else { return }
                Task { @MainActor in
                    await write(webView: webView, serverPort: serverPort)
                }
            }
        }
    }

    @MainActor
    private static func write(webView: WKWebView, serverPort: UInt16?) async {
        let fm = FileManager.default
        guard let docs = fm.urls(for: .documentDirectory, in: .userDomainMask).first else { return }

        let bundle = Bundle.main
        var report: [String: Any] = [
            "generatedAt": ISO8601DateFormatter().string(from: Date()),
            "bundleIdentifier": bundle.bundleIdentifier ?? "",
            "shortVersion": bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "",
            "build": bundle.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "",
            "serverPort": serverPort.map { Int($0) } ?? 0,
            "keychainAPI": keychainSummary(KeychainStore.load()),
            "keychainSearch": keychainSummary(KeychainStore.loadSearchKey()),
            "documents": directoryListing(docs, maxDepth: 2),
            "libraryWebKit": directoryListing(
                fm.urls(for: .libraryDirectory, in: .userDomainMask).first?
                    .appendingPathComponent("WebKit", isDirectory: true),
                maxDepth: 5
            ),
        ]

        do {
            let jsResult = try await webView.callAsyncJavaScript(
                "return await window.__isochatStorageDiagnostics();",
                arguments: [:],
                in: nil,
                contentWorld: .page
            )
            report["renderer"] = jsResult
        } catch {
            report["rendererError"] = error.localizedDescription
        }

        report["websiteDataRecords"] = await websiteDataRecords()

        do {
            let data = try JSONSerialization.data(
                withJSONObject: report,
                options: [.prettyPrinted, .sortedKeys]
            )
            let destination = docs.appendingPathComponent("isochat-storage-diagnostics.json")
            try data.write(to: destination, options: .atomic)
        } catch {
            // Diagnostics must never interfere with startup.
        }
    }

    private static func keychainSummary(_ result: KeyLoadResult) -> [String: Any] {
        [
            "ok": result.ok,
            "hasKey": result.ok && !result.key.isEmpty,
            "encrypted": result.encrypted,
            "message": result.message ?? "",
        ]
    }

    @MainActor
    private static func websiteDataRecords() async -> [[String: Any]] {
        let types = WKWebsiteDataStore.allWebsiteDataTypes()
        let records: [WKWebsiteDataRecord] = await withCheckedContinuation { continuation in
            WKWebsiteDataStore.default().fetchDataRecords(ofTypes: types) { records in
                continuation.resume(returning: records)
            }
        }
        return records
            .map { record in
                [
                    "displayName": record.displayName,
                    "types": record.dataTypes.sorted(),
                ]
            }
            .sorted { ($0["displayName"] as? String ?? "") < ($1["displayName"] as? String ?? "") }
    }

    private static func directoryListing(_ root: URL?, maxDepth: Int) -> [[String: Any]] {
        guard let root else { return [] }
        let fm = FileManager.default
        var results: [[String: Any]] = []
        let rootPath = root.standardizedFileURL.path
        guard let enumerator = fm.enumerator(
            at: root,
            includingPropertiesForKeys: [.isDirectoryKey, .isRegularFileKey, .fileSizeKey],
            options: [.skipsHiddenFiles]
        ) else { return [] }

        for case let url as URL in enumerator {
            let depth = url.standardizedFileURL.pathComponents.count - root.standardizedFileURL.pathComponents.count
            if depth > maxDepth {
                enumerator.skipDescendants()
                continue
            }
            guard let values = try? url.resourceValues(forKeys: [.isDirectoryKey, .isRegularFileKey, .fileSizeKey]) else {
                continue
            }
            let relative = String(url.standardizedFileURL.path.dropFirst(rootPath.count))
            var entry: [String: Any] = [
                "path": relative.isEmpty ? "." : relative,
                "directory": values.isDirectory == true,
            ]
            if values.isRegularFile == true {
                entry["bytes"] = values.fileSize ?? 0
            }
            results.append(entry)
            if results.count >= 400 {
                break
            }
        }
        return results
    }
}
