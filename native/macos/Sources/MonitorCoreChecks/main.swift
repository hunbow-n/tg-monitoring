import Foundation
import MonitorCore
final class FakeStore: KeyStore {var reads=0;var locked=false;func load() throws -> Data {reads += 1;if locked {throw HostError.unavailable};return Data(repeating:7,count:32)}}
let store=FakeStore(),pair=String(repeating:"a",count:64)
func expectFailure(_ action:() throws -> Void) {do {try action();fatalError("Expected rejection")}catch{}}
expectFailure {_ = try Bootstrap.frame(store:store,verify:{throw HostError.denied},pair:pair)}
precondition(store.reads == 0)
store.locked=true;expectFailure {_ = try Bootstrap.frame(store:store,verify:{},pair:pair)}
store.locked=false
let first=try Bootstrap.frame(store:store,verify:{},pair:pair),second=try Bootstrap.frame(store:store,verify:{},pair:pair)
let left=try JSONSerialization.jsonObject(with:first.dropFirst(4)) as! NSDictionary
let right=try JSONSerialization.jsonObject(with:second.dropFirst(4)) as! NSDictionary
precondition(left == right)
expectFailure {_ = try Bootstrap.frame(store:store,verify:{},pair:"invalid")}
let reopen=try JSONSerialization.jsonObject(with:try Bootstrap.pairFrame(pair:pair).dropFirst(4)) as! NSDictionary
precondition(reopen == ["version":1,"pair":pair] as NSDictionary) // Never key material after bootstrap.
expectFailure {_ = try Bootstrap.pairFrame(pair:"invalid")}
print("6 bootstrap fixture checks passed; real Keychain ACL was not exercised.")
