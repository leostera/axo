import AxoProtocol
import Foundation

/// A command's durable progress, independent of both assistant turns and the approval inbox.
public struct ShareStatus: Equatable, Sendable {
  public enum Stage: String, Sendable {
    case preparing, redacting, awaitingApproval, publishing, shared, failed, cancelled, uncertain

    public var label: String {
      switch self {
      case .preparing: "Preparing share…"
      case .redacting: "Redacting private details…"
      case .awaitingApproval: "Waiting for publication approval"
      case .publishing: "Publishing…"
      case .shared: "Shared"
      case .failed: "Share failed"
      case .cancelled: "Share cancelled"
      case .uncertain: "Publication could not be confirmed"
      }
    }
  }

  public let operationID: UUID
  public let stage: Stage
  public let redacted: Bool
  public let url: URL?
  public let error: String?

  init?(_ data: JSONValue?) {
    guard let id = data?["operationId"]?.stringValue.flatMap(UUID.init(uuidString:)),
      let stage = data?["stage"]?.stringValue.flatMap(Stage.init(rawValue:)), let redacted = data?["redacted"]?.boolValue
    else { return nil }
    operationID = id
    self.stage = stage
    self.redacted = redacted
    error = [.failed, .cancelled, .uncertain].contains(stage) ? data?["error"]?.stringValue.map { String($0.prefix(240)) } : nil
    url = stage == .shared ? Self.shareLink(data?["url"]?.stringValue, shareID: data?["shareId"]?.stringValue) : nil
  }

  private static func shareLink(_ value: String?, shareID: String?) -> URL? {
    guard let value, value.count <= 2000, let url = URL(string: value), url.scheme == "https", url.host != nil,
      url.user == nil, url.password == nil,
      let match = url.path.wholeMatch(of: /\/s\/([A-Za-z0-9_-]{22})(?:\/[^\/]+)?\/?/),
      shareID == nil || shareID == String(match.1)
    else { return nil }
    return url
  }
}
