import AxoClient
import AxoProtocol
import Foundation
import Observation

public enum TimersError: Error, Equatable, LocalizedError, Sendable {
  case unexpectedResponse
  public var errorDescription: String? { "Axo returned an unexpected timers response." }
}

/// One runtime timer from the account's focused `/mcp/timers` profile.
public struct ManagedTimer: Decodable, Equatable, Identifiable, Sendable {
  public let id: String
  public let kind: String
  public let status: String
  public let target: String
  public let delivery: String
  public let delayMs: Int?
  public let intervalMs: Int?
  public let maxFirings: Int?
  public let firedCount: Int?
  public let createdAt: String?
  public let nextFireAt: String?
  public let lastFiredAt: String?
  public let durable: Bool?

  public init(
    id: String, kind: String, status: String, target: String, delivery: String = "followUp",
    delayMs: Int? = nil, intervalMs: Int? = nil, maxFirings: Int? = nil, firedCount: Int? = nil,
    createdAt: String? = nil, nextFireAt: String? = nil, lastFiredAt: String? = nil, durable: Bool? = nil
  ) {
    self.id = id; self.kind = kind; self.status = status; self.target = target
    self.delivery = delivery; self.delayMs = delayMs; self.intervalMs = intervalMs
    self.maxFirings = maxFirings; self.firedCount = firedCount; self.createdAt = createdAt
    self.nextFireAt = nextFireAt; self.lastFiredAt = lastFiredAt; self.durable = durable
  }

  private enum CodingKeys: String, CodingKey {
    case id, kind, status, target, delivery, delayMs, intervalMs, maxFirings, firedCount,
      createdAt, nextFireAt, lastFiredAt, durable
  }

  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let id = try c.decode(String.self, forKey: .id)
    guard !id.isEmpty else { throw TimersError.unexpectedResponse }
    self.id = id
    kind = try c.decode(String.self, forKey: .kind)
    status = try c.decode(String.self, forKey: .status)
    target = try c.decode(String.self, forKey: .target)
    delivery = try c.decodeIfPresent(String.self, forKey: .delivery) ?? "followUp"
    delayMs = try c.decodeIfPresent(Int.self, forKey: .delayMs)
    intervalMs = try c.decodeIfPresent(Int.self, forKey: .intervalMs)
    maxFirings = try c.decodeIfPresent(Int.self, forKey: .maxFirings)
    firedCount = try c.decodeIfPresent(Int.self, forKey: .firedCount)
    createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt)
    nextFireAt = try c.decodeIfPresent(String.self, forKey: .nextFireAt)
    lastFiredAt = try c.decodeIfPresent(String.self, forKey: .lastFiredAt)
    durable = try c.decodeIfPresent(Bool.self, forKey: .durable)
  }

  public var isCancellable: Bool {
    status == "scheduled" || status == "firing"
  }

  public var kindTitle: String {
    switch kind {
    case "interval":
      if let intervalMs { return "Every \(Self.duration(intervalMs))" }
      return "Repeating"
    case "after":
      if let delayMs { return "After \(Self.duration(delayMs))" }
      return "One-shot"
    default: return kind.isEmpty ? "Timer" : kind
    }
  }

  public var nextFireDate: Date? { AccountWire.parseTimestamp(nextFireAt) }

  public var targetLabel: String {
    guard let separator = target.firstIndex(of: ":") else { return target }
    let host = String(target[..<separator])
    let id = String(target[target.index(after: separator)...])
    return "\(host) · \(id.prefix(8))"
  }

  public static func duration(_ milliseconds: Int) -> String {
    let seconds = max(0, milliseconds / 1000)
    if seconds >= 3600, seconds % 3600 == 0 { return "\(seconds / 3600)h" }
    if seconds >= 60, seconds % 60 == 0 { return "\(seconds / 60)m" }
    if seconds >= 60 { return "\(seconds / 60)m \(seconds % 60)s" }
    return "\(seconds)s"
  }
}

public protocol TimersService: Sendable {
  func list() async throws -> [ManagedTimer]
  func cancel(timerID: String) async throws
}

public struct TimersClient: TimersService, Sendable {
  private let mcp: AccountMcpClient

  public init(endpoint: RelayEndpoint = .production, tokens: any SessionTokenProvider,
    loader: any HTTPDataLoading = RelayCredentials.makeURLSession()) {
    mcp = AccountMcpClient(endpoint: endpoint, tokens: tokens, loader: loader, profile: "timers")
  }

  public init(mcp: AccountMcpClient) { self.mcp = mcp }

  public func list() async throws -> [ManagedTimer] {
    struct Answer: Decodable { let timers: [ManagedTimer] }
    let value = try await mcp.callTool("timers_list", arguments: .object(["limit": .number(200)]))
    return try AccountWire.decode(Answer.self, from: value).timers
  }

  public func cancel(timerID: String) async throws {
    _ = try await mcp.callTool("timers_cancel", arguments: .object(["timerId": .string(timerID)]))
  }
}

@MainActor @Observable
public final class TimersModel {
  public private(set) var timers: [ManagedTimer] = []
  public private(set) var loading = false
  public private(set) var loaded = false
  public private(set) var cancelling: String?
  public private(set) var error: String?
  public private(set) var notice: String?

  private let service: any TimersService

  public init(service: any TimersService) { self.service = service }

  public var busy: Bool { cancelling != nil }

  public func refresh() async {
    guard !loading, !busy else { return }
    loading = true
    defer { loading = false }
    do {
      timers = try await service.list()
      loaded = true
      error = nil
    } catch is CancellationError {
      return
    } catch let failure {
      error = AccountWire.describe(failure)
    }
  }

  public func cancel(_ timer: ManagedTimer) async {
    guard !busy else { return }
    cancelling = timer.id
    error = nil
    notice = nil
    defer { cancelling = nil }
    do {
      try await service.cancel(timerID: timer.id)
      timers.removeAll { $0.id == timer.id }
      notice = "Cancelled timer."
    } catch is CancellationError {
      return
    } catch let failure {
      error = AccountWire.describe(failure)
    }
  }
}
