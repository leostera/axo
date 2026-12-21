// swift-tools-version: 6.0
import PackageDescription

let swift5: [SwiftSetting] = [
  .swiftLanguageMode(.v5),
  .enableUpcomingFeature("BareSlashRegexLiterals"),
]

let package = Package(
  name: "AxoApple",
  platforms: [
    .macOS(.v14),
    .iOS(.v18),
    .watchOS(.v11),
  ],
  products: [
    .library(name: "AxoProtocol", targets: ["AxoProtocol"]),
    .library(name: "AxoClient", targets: ["AxoClient"]),
    .library(name: "AxoSearch", targets: ["AxoSearch"]),
    .library(name: "AxoMascotVector", targets: ["AxoMascotVector"]),
    .library(name: "AxoMascot", targets: ["AxoMascot"]),
    .library(name: "AxoKit", targets: ["AxoKit"]),
    .library(name: "AxoSessionUI", targets: ["AxoSessionUI"]),
    .library(name: "AxoCompanion", targets: ["AxoCompanion"]),
    .library(name: "AxoDaemonManager", targets: ["AxoDaemonManager"]),
    .library(name: "AxoRubber", targets: ["AxoRubber"]),
    .library(name: "AxoSquishy", targets: ["AxoSquishy"]),
    .library(name: "AxoMobileModel", targets: ["AxoMobileModel"]),
    .library(name: "AxoMigrationUI", targets: ["AxoMigrationUI"]),
    .library(name: "AxoVoiceUI", targets: ["AxoVoiceUI"]),
    .library(name: "AxoWatchModel", targets: ["AxoWatchModel"]),
    .library(name: "AxoMac", targets: ["AxoMac"]),
    .library(name: "AxoMascotRive", targets: ["AxoMascotRive"]),
    .library(name: "AxoMacMainLib", targets: ["AxoMacMainLib"]),
  ],
  dependencies: [
    .package(path: "../third_party"),
    .package(url: "https://github.com/ordo-one/FuzzyMatch.git", from: "1.4.0"),
    .package(url: "https://github.com/rive-app/rive-ios.git", exact: "6.28.1"),
    .package(url: "https://github.com/FluidInference/FluidAudio.git", exact: "0.18.7"),
  ],
  targets: [
    // MARK: - C++ Physics Bridges
    .target(
      name: "AxoRubber",
      dependencies: [.product(name: "LiquidFun", package: "third_party")],
      path: "AxoRubber",
      exclude: ["Tests"],
      sources: ["src"],
      publicHeadersPath: "include",
      cxxSettings: [.unsafeFlags(["-O2"])]
    ),
    .target(
      name: "AxoSquishy",
      dependencies: [.product(name: "Bullet", package: "third_party")],
      path: "AxoSquishy",
      sources: ["src"],
      publicHeadersPath: "include",
      cxxSettings: [.unsafeFlags(["-O2"])]
    ),

    // MARK: - Shared Libraries
    .target(
      name: "AxoProtocol",
      path: "AxoProtocol/Sources/AxoProtocol",
      swiftSettings: swift5
    ),
    .target(
      name: "AxoClient",
      dependencies: ["AxoProtocol"],
      path: "AxoClient/Sources/AxoClient",
      swiftSettings: swift5
    ),
    .target(
      name: "AxoSearch",
      dependencies: [.product(name: "FuzzyMatch", package: "FuzzyMatch")],
      path: "AxoSearch/Sources/AxoSearch",
      swiftSettings: swift5
    ),
    .target(
      name: "AxoMascotVector",
      path: "AxoMascot/Sources/AxoMascotVector",
      swiftSettings: swift5
    ),
    .target(
      name: "AxoMascot",
      path: "AxoMascot/Sources/AxoMascot",
      swiftSettings: swift5
    ),
    .target(
      name: "AxoKit",
      path: "AxoKit/Sources",
      swiftSettings: swift5
    ),
    .target(
      name: "AxoSessionUI",
      dependencies: ["AxoClient", "AxoKit", "AxoProtocol"],
      path: "AxoSessionUI/Sources",
      swiftSettings: swift5
    ),
    .target(
      name: "AxoCompanion",
      dependencies: [
        .product(
          name: "FluidAudio",
          package: "FluidAudio",
          condition: .when(platforms: [.iOS, .macOS])
        ),
      ],
      path: "AxoCompanion/Sources",
      swiftSettings: swift5
    ),
    .target(
      name: "AxoDaemonManager",
      dependencies: ["AxoProtocol", "AxoClient"],
      path: "AxoDaemonManager/Sources/AxoDaemonManager",
      swiftSettings: swift5
    ),
    .target(
      name: "AxoMobileModel",
      dependencies: ["AxoSearch", "AxoClient", "AxoProtocol", .product(name: "FuzzyMatch", package: "FuzzyMatch")],
      path: "AxoMobile/Sources/AxoMobileModel",
      swiftSettings: swift5
    ),
    .target(
      name: "AxoMigrationUI",
      dependencies: ["AxoMobileModel"],
      path: "AxoMigrationUI/Sources",
      swiftSettings: swift5
    ),
    .target(
      name: "AxoVoiceUI",
      dependencies: ["AxoMobileModel"],
      path: "AxoVoiceUI/Sources",
      swiftSettings: swift5
    ),
    .target(
      name: "AxoWatchModel",
      dependencies: ["AxoClient", "AxoMobileModel", "AxoProtocol"],
      path: "AxoWatchModel/Sources",
      swiftSettings: swift5
    ),

    // MARK: - macOS App Libraries
    .target(
      name: "AxoMac",
      dependencies: [
        "AxoSquishy",
        "AxoDaemonManager",
        "AxoProtocol",
        "AxoClient",
        "AxoMascot",
        "AxoSearch",
        "AxoSessionUI",
      ],
      path: "AxoMac/Sources/AxoMac",
      swiftSettings: swift5
    ),
    .target(
      name: "AxoMascotRive",
      dependencies: [
        "AxoMac",
        "AxoMascot",
        .product(name: "RiveRuntime", package: "rive-ios"),
      ],
      path: "AxoMac/Sources/AxoMascotRive",
      swiftSettings: swift5
    ),
    .target(
      name: "AxoMacMainLib",
      dependencies: ["AxoMac", "AxoMascotRive"],
      path: "AxoMac/Sources/AxoMacMain",
      swiftSettings: swift5
    ),

    // MARK: - Unit & Interop Tests
    .testTarget(
      name: "AxoProtocolTests",
      dependencies: ["AxoProtocol"],
      path: "AxoProtocol/Tests/AxoProtocolTests",
      swiftSettings: swift5
    ),
    .testTarget(
      name: "AxoClientTests",
      dependencies: ["AxoClient", "AxoProtocol"],
      path: "AxoClient/Tests/AxoClientTests",
      swiftSettings: swift5
    ),
    .testTarget(
      name: "AxoClientDaemonInteropTests",
      dependencies: ["AxoClient", "AxoProtocol"],
      path: "AxoClient/Tests/AxoClientDaemonInteropTests",
      swiftSettings: swift5
    ),
    .testTarget(
      name: "AxoSearchTests",
      dependencies: ["AxoSearch"],
      path: "AxoSearch/Tests/AxoSearchTests",
      swiftSettings: swift5
    ),
    .testTarget(
      name: "AxoMascotVectorTests",
      dependencies: ["AxoMascotVector"],
      path: "AxoMascot/Tests/AxoMascotVectorTests",
      swiftSettings: swift5
    ),
    .testTarget(
      name: "AxoMascotTests",
      dependencies: ["AxoMascot"],
      path: "AxoMascot/Tests/AxoMascotTests",
      swiftSettings: swift5
    ),
    .testTarget(
      name: "AxoKitTests",
      dependencies: ["AxoKit"],
      path: "AxoKit/Tests",
      swiftSettings: swift5
    ),
    .testTarget(
      name: "AxoSessionUITests",
      dependencies: ["AxoSessionUI", "AxoClient", "AxoProtocol"],
      path: "AxoSessionUI/Tests",
      swiftSettings: swift5
    ),
    .testTarget(
      name: "AxoCompanionTests",
      dependencies: ["AxoCompanion"],
      path: "AxoCompanion/Tests",
      swiftSettings: swift5
    ),
    .testTarget(
      name: "AxoDaemonManagerTests",
      dependencies: ["AxoDaemonManager"],
      path: "AxoDaemonManager/Tests/AxoDaemonManagerTests",
      swiftSettings: swift5
    ),
    .testTarget(
      name: "AxoMobileModelTests",
      dependencies: ["AxoMobileModel", "AxoClient", "AxoProtocol"],
      path: "AxoMobile/Tests/AxoMobileModelTests",
      exclude: ["EndToEndTests.swift"],
      swiftSettings: swift5
    ),
    .testTarget(
      name: "AxoWatchModelTests",
      dependencies: ["AxoWatchModel", "AxoClient", "AxoMobileModel", "AxoProtocol"],
      path: "AxoWatchModel/Tests",
      swiftSettings: swift5
    ),
    .testTarget(
      name: "AxoRubberTests",
      dependencies: ["AxoRubber"],
      path: "AxoRubber/Tests",
      swiftSettings: swift5
    ),
    .testTarget(
      name: "AxoMacTests",
      dependencies: ["AxoMac"],
      path: "AxoMac/Tests/AxoMacTests",
      swiftSettings: swift5
    ),
  ],
  cxxLanguageStandard: .cxx17
)
