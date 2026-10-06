// swift-tools-version: 6.0
import PackageDescription
let package = Package(name:"MonitorHost",platforms:[.macOS(.v13)],products:[.executable(name:"MonitorHost",targets:["MonitorHost"])],targets:[.target(name:"MonitorCore"),.executableTarget(name:"MonitorHost",dependencies:["MonitorCore"]),.executableTarget(name:"MonitorCoreChecks",dependencies:["MonitorCore"]),.testTarget(name:"MonitorCoreTests",dependencies:["MonitorCore"])])
