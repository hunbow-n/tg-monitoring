import XCTest
@testable import MonitorCore
final class BootstrapTests: XCTestCase {
    final class Store: KeyStore { var reads=0; var locked=false; func load() throws -> Data { reads += 1; if locked {throw HostError.unavailable}; return Data(repeating:7,count:32) } }
    func testTamperedPackageNeverReadsKey() throws {let store=Store();XCTAssertThrowsError(try Bootstrap.frame(store:store,verify:{throw HostError.denied},pair:String(repeating:"a",count:64)));XCTAssertEqual(store.reads,0)}
    func testLockedKeychainDoesNotFallback() throws {let store=Store();store.locked=true;XCTAssertThrowsError(try Bootstrap.frame(store:store,verify:{},pair:String(repeating:"a",count:64)))}
    func testRestartUsesSameKey() throws {let store=Store();let a=try Bootstrap.frame(store:store,verify:{},pair:String(repeating:"a",count:64));let b=try Bootstrap.frame(store:store,verify:{},pair:String(repeating:"a",count:64));XCTAssertEqual(try JSONSerialization.jsonObject(with:a.dropFirst(4)) as! NSDictionary,try JSONSerialization.jsonObject(with:b.dropFirst(4)) as! NSDictionary);XCTAssertEqual(store.reads,2)}
    func testPairFrameCarriesOnlyCode() throws {let frame=try Bootstrap.pairFrame(pair:String(repeating:"c",count:64));XCTAssertEqual(try JSONSerialization.jsonObject(with:frame.dropFirst(4)) as! NSDictionary,["version":1,"pair":String(repeating:"c",count:64)] as NSDictionary);XCTAssertThrowsError(try Bootstrap.pairFrame(pair:"invalid"))}
}
