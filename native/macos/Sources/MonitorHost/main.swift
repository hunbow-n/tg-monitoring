import Foundation
import AppKit
import Security
import MonitorCore
import Darwin
func validateBundle() throws {
    let bundle=Bundle.main
    guard bundle.bundleURL.path == "/Applications/Monitor.app",let team=bundle.object(forInfoDictionaryKey:"MonitorTeamID") as? String,team.range(of:"^[A-Z0-9]{10}$",options:.regularExpression) != nil else {throw HostError.denied}
    let enumerator=FileManager.default.enumerator(at:bundle.bundleURL,includingPropertiesForKeys:nil)!
    for case let url as URL in enumerator {
        let attributes=try FileManager.default.attributesOfItem(atPath:url.path)
        guard attributes[.type] as? FileAttributeType != .typeSymbolicLink,attributes[.ownerAccountID] as? Int == 0,let mode=attributes[.posixPermissions] as? Int,mode & 0o022 == 0 else {throw HostError.denied}
    }
    var code:SecStaticCode?,requirement:SecRequirement?
    guard SecStaticCodeCreateWithPath(bundle.bundleURL as CFURL,[],&code) == errSecSuccess,
          SecRequirementCreateWithString("anchor apple generic and identifier \"com.aiant.monitor\" and certificate leaf[subject.OU] = \"\(team)\"" as CFString,[],&requirement) == errSecSuccess,
          SecStaticCodeCheckValidity(code!,SecCSFlags(rawValue:kSecCSCheckAllArchitectures|kSecCSStrictValidate|kSecCSCheckNestedCode),requirement) == errSecSuccess else {throw HostError.denied}
}
func newPair() throws -> String {
    var random=Data(count:32)
    guard random.withUnsafeMutableBytes({SecRandomCopyBytes(kSecRandomDefault,32,$0.baseAddress!)}) == errSecSuccess else {throw HostError.unavailable}
    return random.map {String(format:"%02x",$0)}.joined()
}
func openUI(_ pair:String) {NSWorkspace.shared.open(URL(string:"http://127.0.0.1:7373/#pair=\(pair)")!)}
final class HostDelegate: NSObject, NSApplicationDelegate {
    let channel:FileHandle
    init(channel:FileHandle) {self.channel=channel}
    // Opening Monitor.app again sends the running server a fresh one-time login code; the previous one stops working.
    func applicationShouldHandleReopen(_ sender:NSApplication, hasVisibleWindows:Bool) -> Bool {
        do {
            let pair=try newPair()
            var frame=try Bootstrap.pairFrame(pair:pair)
            try channel.write(contentsOf:frame);frame.resetBytes(in:0..<frame.count)
            openUI(pair)
        } catch {exit(1)}
        return false
    }
}
var hostDelegate:HostDelegate? // NSApplication.delegate is weak.
do {
    let pair=try newPair()
    var frame=try Bootstrap.frame(store:MonitorKeychain(),verify:validateBundle,pair:pair)
    let bundle=Bundle.main.bundleURL
    let resources=bundle.appendingPathComponent("Contents/Resources/backend")
    let data=FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Monitor")
    try FileManager.default.createDirectory(at:data,withIntermediateDirectories:true,attributes:[.posixPermissions:0o700])
    let pipe=Pipe(),child=Process()
    // Frame fits inside the pipe; prewrite prevents partial trusted bootstrap from blocking startup.
    try pipe.fileHandleForWriting.write(contentsOf:frame);frame.resetBytes(in:0..<frame.count)
    child.executableURL=bundle.appendingPathComponent("Contents/MacOS/monitor-node")
    child.arguments=[resources.appendingPathComponent("src/server.mjs").path]
    child.currentDirectoryURL=resources
    child.environment=["HOME":FileManager.default.homeDirectoryForCurrentUser.path,"PATH":"/usr/bin:/bin","PORT":"7373","MONITOR_PRIVATE_DIR":data.path,"MONITOR_STORAGE_MODE":"protected","MONITOR_HOST_FD":"0"]
    child.standardInput=pipe;child.standardOutput=FileHandle.nullDevice;child.standardError=FileHandle.nullDevice
    try child.run()
    // UI bootstrap stays in host memory until passed as a fragment; no code file or console output.
    DispatchQueue.main.asyncAfter(deadline:.now()+2) {openUI(pair)}
    child.terminationHandler={_ in exit(1)}
    let app=NSApplication.shared
    app.setActivationPolicy(.accessory) // No windows: no Dock icon, but reopen events still arrive.
    hostDelegate=HostDelegate(channel:pipe.fileHandleForWriting)
    app.delegate=hostDelegate
    app.run()
} catch {fputs("Monitor protected launch unavailable; data was not opened.\n",stderr);exit(1)}
