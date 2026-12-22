// swift-tools-version: 6.0
import PackageDescription

// ThinkingOrbsKit from https://github.com/Jakubantalik/Libraries.dev
// revision bad63221ebafa08d830586aa1721ecbd4ea02fcb.
// The upstream manifest lists iOS 17 and macOS 14. This one adds watchOS 11
// so the Watch target can call orbFrame. The sources are that revision.
// Snapshot.swift already skips watchOS. The frame files import Foundation.
// ThinkingOrb.swift is marked watchOS 11 so the SwiftUI view compiles there.
// .watchOS(.v11) needs tools 6.0. The package stays in Swift 5.
// MIT, copyright 2026 Jakub Antalik. See LICENSE.

let package = Package(
    name: "ThinkingOrbsKit",
    platforms: [
        .iOS(.v17),
        .watchOS(.v11),
    ],
    products: [
        .library(name: "ThinkingOrbsKit", targets: ["ThinkingOrbsKit"]),
    ],
    targets: [
        .target(
            name: "ThinkingOrbsKit",
            path: "Sources/ThinkingOrbsKit"
        ),
    ],
    swiftLanguageModes: [.v5]
)
