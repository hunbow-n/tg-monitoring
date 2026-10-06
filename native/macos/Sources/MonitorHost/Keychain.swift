import Foundation
import Security
import MonitorCore
struct MonitorKeychain: KeyStore {
    func load() throws -> Data {
        let base:[String:Any] = [kSecClass as String:kSecClassGenericPassword,kSecAttrService as String:"com.aiant.monitor.protected.v1",kSecAttrAccount as String:"dataset-key",kSecAttrSynchronizable as String:false]
        let query=base.merging([kSecReturnData as String:true,kSecMatchLimit as String:kSecMatchLimitOne,kSecUseAuthenticationUI as String:kSecUseAuthenticationUIFail]) {$1}
        var result:CFTypeRef?
        let status=SecItemCopyMatching(query as CFDictionary,&result)
        if status == errSecSuccess, let key=result as? Data, key.count == 32 {return key}
        guard status == errSecItemNotFound else {throw HostError.unavailable}
        var trusted:SecTrustedApplication?
        guard SecTrustedApplicationCreateFromPath(nil,&trusted) == errSecSuccess, let trusted else {throw HostError.unavailable}
        var access:SecAccess?
        guard SecAccessCreate("Monitor encrypted dataset" as CFString,[trusted] as CFArray,&access) == errSecSuccess, let access else {throw HostError.unavailable}
        var key=Data(count:32)
        let randomStatus=key.withUnsafeMutableBytes {SecRandomCopyBytes(kSecRandomDefault,32,$0.baseAddress!)}
        guard randomStatus == errSecSuccess else {throw HostError.unavailable}
        let item=base.merging([kSecAttrAccess as String:access,kSecValueData as String:key]) {$1}
        guard SecItemAdd(item as CFDictionary,nil) == errSecSuccess else {throw HostError.unavailable}
        return key
    }
}
