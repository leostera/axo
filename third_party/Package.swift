// swift-tools-version: 6.0
import PackageDescription

let package = Package(
  name: "AxoThirdParty",
  platforms: [
    .macOS(.v14),
    .iOS(.v18),
    .watchOS(.v11),
  ],
  products: [
    .library(name: "LiquidFun", targets: ["LiquidFun"]),
    .library(name: "Bullet", targets: ["Bullet"]),
  ],
  targets: [
    .target(
      name: "LiquidFun",
      path: "liquidfun",
      exclude: ["LICENSE", "README.md"],
      sources: ["Box2D"],
      publicHeadersPath: ".",
      cxxSettings: [
        .headerSearchPath("."),
        .unsafeFlags(["-O2", "-w"]),
      ]
    ),
    .target(
      name: "Bullet",
      path: "bullet",
      exclude: ["LICENSE", "README.md"],
      sources: ["src"],
      publicHeadersPath: "src",
      cxxSettings: [
        .headerSearchPath("src"),
        .unsafeFlags(["-O2", "-w"]),
      ]
    ),
  ],
  cxxLanguageStandard: .cxx14
)
