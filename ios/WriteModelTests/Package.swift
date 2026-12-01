// swift-tools-version:6.0
// Unit tests for the Write page model (ios/YanLevin/YanLevin/Features/Write/Model).
// Sources/WriteModel is a symlink to that folder, so the app target needs no test
// target and the free Personal Team needs nothing new. Run on Mac Catalyst:
//   xcodebuild test -scheme WriteModel -destination 'platform=macOS,variant=Mac Catalyst'
import PackageDescription

let package = Package(
    name: "WriteModel",
    platforms: [.iOS(.v18), .macCatalyst(.v18)],
    products: [.library(name: "WriteModel", targets: ["WriteModel"])],
    targets: [
        .target(name: "WriteModel", path: "Sources/WriteModel"),
        .testTarget(name: "WriteModelTests", dependencies: ["WriteModel"], path: "Tests/WriteModelTests"),
    ],
    swiftLanguageModes: [.v5]
)
