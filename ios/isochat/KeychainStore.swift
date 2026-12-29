import Foundation
import Security

struct KeyLoadResult {
    let ok: Bool
    let key: String
    let encrypted: Bool
    let message: String?
}

enum KeychainStore {
    private static let service = "ai.isoquant.isochat"
    private static let apiAccount = "api-key"
    private static let searchAccount = "brave-search-api-key"

    static func load() -> KeyLoadResult {
        load(account: apiAccount, label: "API key")
    }

    static func store(_ plaintext: String) -> [String: Any] {
        store(plaintext, account: apiAccount, label: "API key")
    }

    static func loadSearchKey() -> KeyLoadResult {
        load(account: searchAccount, label: "Brave Search API key")
    }

    static func storeSearchKey(_ plaintext: String) -> [String: Any] {
        store(plaintext, account: searchAccount, label: "Brave Search API key")
    }

    private static func load(account: String, label: String) -> KeyLoadResult {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound {
            return KeyLoadResult(ok: true, key: "", encrypted: false, message: nil)
        }
        if status != errSecSuccess {
            return KeyLoadResult(
                ok: false,
                key: "",
                encrypted: false,
                message: "The saved \(label) could not be read from the Keychain. Re-enter your key."
            )
        }
        guard let data = item as? Data, let text = String(data: data, encoding: .utf8) else {
            return KeyLoadResult(
                ok: false,
                key: "",
                encrypted: false,
                message: "The saved \(label) is damaged. Re-enter your key."
            )
        }
        return KeyLoadResult(ok: true, key: text, encrypted: true, message: nil)
    }

    /// Stores the key in the Keychain (removing it when empty).
    private static func store(_ plaintext: String, account: String, label: String) -> [String: Any] {
        let trimmed = plaintext.trimmingCharacters(in: .whitespacesAndNewlines)
        let baseQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        if trimmed.isEmpty {
            let status = SecItemDelete(baseQuery as CFDictionary)
            if status != errSecSuccess && status != errSecItemNotFound {
                return [
                    "ok": false,
                    "hasKey": false,
                    "encrypted": false,
                    "message": "Could not remove the \(label) from the Keychain.",
                ]
            }
            return ["ok": true, "hasKey": false, "encrypted": false]
        }
        let data = Data(trimmed.utf8)
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let updateStatus = SecItemUpdate(baseQuery as CFDictionary, attributes as CFDictionary)
        if updateStatus == errSecItemNotFound {
            var addQuery = baseQuery
            addQuery[kSecValueData as String] = data
            addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
            if addStatus != errSecSuccess {
                return [
                    "ok": false,
                    "hasKey": false,
                    "encrypted": false,
                    "message": "Could not save the \(label) to the Keychain (error \(addStatus)).",
                ]
            }
        } else if updateStatus != errSecSuccess {
            return [
                "ok": false,
                "hasKey": false,
                "encrypted": false,
                "message": "Could not save the \(label) to the Keychain (error \(updateStatus)).",
            ]
        }
        return ["ok": true, "hasKey": true, "encrypted": true]
    }
}
