// swift-tools-version: 5.9
// The iPhone app's native runtime: StitchNative.xcframework (llama.cpp + the C API in ios/native, built by
// mobile/scripts/native-ios.mjs — not in git) and a thin Swift target that re-exports it and links what it needs.
import PackageDescription

let package = Package(
    name: "StitchNative",
    platforms: [.iOS(.v16)],
    products: [
        .library(name: "StitchNativeKit", targets: ["StitchNativeKit"])
    ],
    targets: [
        .binaryTarget(name: "StitchNative", path: "StitchNative.xcframework"),
        .target(
            name: "StitchNativeKit",
            dependencies: ["StitchNative"],
            path: "Sources/StitchNativeKit",
            linkerSettings: [
                .linkedFramework("Metal"),
                .linkedFramework("MetalKit"),
                .linkedFramework("Accelerate"),
                .linkedFramework("CoreML"),
                .linkedFramework("Foundation"),
                .linkedLibrary("c++")
            ]
        )
    ]
)
