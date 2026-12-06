import AxoProtocol
import Foundation

/// One interactive page stored for a `webview` tool result. The HTML stays in the account's assets.
public struct AgentPage: Equatable, Sendable {
  public let hex: String
  public let title: String
  public let alt: String
  public let height: Int
  public let byteCount: Int

  public var asset: String { "sha256:\(hex)" }
  public var openURL: URL { URL(string: "https://axo.leostera.dev/w/sha256:\(hex)")! }

  public static func parse(_ value: JSONValue?) -> AgentPage? {
    guard value?["webview"]?.numberValue == 1,
      let asset = value?["asset"]?.stringValue, asset.hasPrefix("sha256:"),
      let hex = hex(asset.dropFirst(7)),
      let title = bounded(value?["title"]?.stringValue, max: 120),
      let alt = bounded(value?["alt"]?.stringValue, max: 2_000),
      let height = whole(value?["height"]?.numberValue, min: 80, max: 2_000),
      let byteCount = whole(value?["size"]?.numberValue, min: 1, max: 8 * 1024 * 1024)
    else { return nil }
    return AgentPage(hex: hex, title: title, alt: alt, height: height, byteCount: byteCount)
  }

  public static func shownHeight(_ reported: Double, reserved: Int) -> Int {
    guard reported.isFinite else { return min(4_000, max(40, reserved)) }
    return min(4_000, max(40, Int(reported.rounded())))
  }

  public static func openLink(_ value: String) -> URL? {
    guard value.count <= 2_000, let url = URL(string: value), url.scheme == "https" else { return nil }
    return url
  }

  private static func hex(_ value: Substring) -> String? {
    let text = String(value)
    guard text.count == 64, text.allSatisfy({ $0.isHexDigit && !$0.isUppercase }) else { return nil }
    return text
  }

  private static func bounded(_ value: String?, max: Int) -> String? {
    guard let value else { return nil }
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return !trimmed.isEmpty && trimmed.count <= max ? trimmed : nil
  }

  private static func whole(_ value: Double?, min: Int, max: Int) -> Int? {
    guard let value, value.isFinite, value.rounded() == value else { return nil }
    let whole = Int(value)
    return (min...max).contains(whole) ? whole : nil
  }
}
