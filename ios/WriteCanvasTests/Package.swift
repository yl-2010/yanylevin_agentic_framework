// swift-tools-version:6.0
// Unit tests for the pure Write canvas rules
// (ios/YanLevin/YanLevin/Features/Write/Canvas/WriteCanvasLogic.swift).
// Sources/WriteCanvas/Model and WriteCanvasLogic.swift are symlinks to the app
// sources, so the app target needs no test target. Run on Mac Catalyst:
//   xcodebuild test -scheme WriteCanvas -destination 'platform=macOS,variant=Mac Catalyst'
import PackageDescription

let package = Package(
    name: "WriteCanvas",
    platforms: [.iOS(.v18), .macCatalyst(.v18)],
    products: [.library(name: "WriteCanvas", targets: ["WriteCanvas"])],
    targets: [
        .target(name: "WriteCanvas", path: "Sources/WriteCanvas"),
        .testTarget(name: "WriteCanvasTests", dependencies: ["WriteCanvas"], path: "Tests/WriteCanvasTests"),
    ],
    swiftLanguageModes: [.v5]
)
