import Foundation
public enum HostError: Error { case denied, unavailable, malformed }
public protocol KeyStore { func load() throws -> Data }
public struct Bootstrap {
    public static func frame(store: any KeyStore, verify: () throws -> Void, pair: String) throws -> Data {
        try verify() // Never read Keychain before validating the entire immutable bundle.
        let key = try store.load()
        guard key.count == 32 else { throw HostError.malformed }
        return try encode(["version":1,"key":key.base64EncodedString(),"pair":try checked(pair)])
    }
    // Later frame on the same pipe: a fresh login code only, never key material.
    public static func pairFrame(pair: String) throws -> Data {
        try encode(["version":1,"pair":try checked(pair)])
    }
    static func checked(_ pair: String) throws -> String {
        guard pair.count == 64, pair.allSatisfy({"0123456789abcdef".contains($0)}) else { throw HostError.malformed }
        return pair
    }
    static func encode(_ object: [String: Any]) throws -> Data {
        let body = try JSONSerialization.data(withJSONObject:object)
        var size = UInt32(body.count).bigEndian
        return withUnsafeBytes(of:&size) { Data($0) } + body
    }
}
