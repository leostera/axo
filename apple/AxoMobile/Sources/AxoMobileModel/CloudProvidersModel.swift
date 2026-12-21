import AxoClient
import Foundation
import Observation

/// Editable routing rows have identity independent of their account/model and position.
public struct CloudRouteDraft: Equatable, Identifiable, Sendable {
  public let id = UUID()
  public var accountId: UUID?
  public var model: String
  public var thinking: CloudThinking?
  public init(target: CloudProviderTarget? = nil) {
    accountId = target?.accountId; model = target?.model ?? ""; thinking = target?.thinking
  }
  public func target(in snapshot: CloudProvidersSnapshot) -> CloudProviderTarget? {
    guard let account = snapshot.accounts.first(where: { $0.accountId == accountId && $0.connected }) else { return nil }
    return account.target(model: model, thinking: thinking)
  }
  public mutating func selectAccount(in snapshot: CloudProvidersSnapshot) {
    let account = snapshot.accounts.first { $0.accountId == accountId && $0.connected }
    model = account?.defaultModel?.model ?? account?.models.first?.id ?? ""
    thinking = account?.defaultModel?.thinking
  }
}

public struct CloudRoutingDraft: Equatable, Sendable {
  public var enabled: Bool
  public var thinking: CloudThinking?
  public var primary: CloudRouteDraft
  public var fallbacks: [CloudRouteDraft]
  public var cooldownSeconds: String
  public init(policy: CloudFallbackPolicy) {
    enabled = policy.enabled; thinking = policy.thinking
    primary = CloudRouteDraft(target: policy.primary)
    fallbacks = policy.fallbacks.map { CloudRouteDraft(target: $0) }
    cooldownSeconds = policy.cooldownMs.map { String(Double($0) / 1000) } ?? ""
  }
  public func policy(in snapshot: CloudProvidersSnapshot) -> CloudFallbackPolicy? {
    let primaryTarget = primary.target(in: snapshot)
    guard primary.accountId == nil || primaryTarget != nil else { return nil }
    let targets = fallbacks.compactMap { $0.target(in: snapshot) }
    guard targets.count == fallbacks.count else { return nil }
    let cooldown: Int?
    if cooldownSeconds.isEmpty { cooldown = nil }
    else {
      let scanner = Scanner(string: cooldownSeconds)
      scanner.locale = Locale(identifier: "en_US_POSIX")
      guard let seconds = scanner.scanDecimal(), scanner.isAtEnd, seconds >= 1, seconds <= 86400 else { return nil }
      let milliseconds = NSDecimalNumber(decimal: seconds * 1000)
      guard milliseconds == NSDecimalNumber(value: milliseconds.intValue) else { return nil }
      cooldown = milliseconds.intValue
    }
    return CloudFallbackPolicy(enabled: enabled, thinking: thinking, primary: primaryTarget,
      fallbacks: targets, cooldownMs: cooldown)
  }
  public mutating func addFallback(in snapshot: CloudProvidersSnapshot) {
    guard fallbacks.count < 64, let target = snapshot.accounts.filter(\.connected).compactMap(\.firstTarget).first else { return }
    fallbacks.append(CloudRouteDraft(target: target))
  }
  public mutating func moveUp(_ id: UUID) {
    guard let index = fallbacks.firstIndex(where: { $0.id == id }) else { return }
    if index > 0 { fallbacks.swapAt(index, index - 1) }
    else { promoteFirstFallback() }
  }
  public mutating func moveDown(_ id: UUID) {
    guard let index = fallbacks.firstIndex(where: { $0.id == id }), index + 1 < fallbacks.count else { return }
    fallbacks.swapAt(index, index + 1)
  }
  public mutating func promoteFirstFallback() {
    guard !fallbacks.isEmpty else { return }
    let first = fallbacks.removeFirst()
    if primary.accountId != nil { fallbacks.insert(primary, at: 0) }
    primary = first
  }
}

@MainActor @Observable
public final class CloudProvidersModel {
  public private(set) var snapshot: CloudProvidersSnapshot?
  public private(set) var isLoading = false
  public private(set) var isSaving = false
  public private(set) var notice: String?
  public let service: any CloudProvidersService
  private let onFailure: @MainActor (Error) -> Void
  private var revision = UUID()

  public init(service: any CloudProvidersService, onFailure: @escaping @MainActor (Error) -> Void = { _ in }) {
    self.service = service; self.onFailure = onFailure
  }

  public func refresh() async {
    guard !isLoading, !isSaving else { return }
    let ticket = revision
    isLoading = true
    notice = nil
    defer { isLoading = false }
    do {
      let value = try await service.get()
      try Task.checkCancellation()
      guard revision == ticket else { return }
      adopt(value)
    } catch is CancellationError {
      MobileDiagnostics.providers.debug("cloud_providers.refresh.cancelled")
    } catch {
      guard revision == ticket else { return }
      report(error)
    }
  }

  /// A mutation wins over an older listing request, including a read started before sign-in.
  public func adopt(_ snapshot: CloudProvidersSnapshot) {
    revision = UUID()
    self.snapshot = snapshot
  }

  public func saveDefault(_ selection: CloudDefaultSelection?) async {
    if case .pinned(let target) = selection, snapshot?.contains(target) != true { return }
    await mutate(notice: selection == nil ? "Cloud default cleared." : "Cloud default saved.") {
      try await self.service.setDefaultSelection(selection)
    }
  }

  public func savePolicy(_ policy: CloudFallbackPolicy) async {
    guard policy.targets.allSatisfy({ snapshot?.contains($0) == true }) else { return }
    await mutate(notice: "Routing policy saved.") { try await self.service.setFallbackPolicy(policy) }
  }

  public func clearCooldowns(target: CloudProviderTarget? = nil) async {
    await mutate(notice: "Cooldowns cleared.") { try await self.service.clearCooldowns(target: target) }
  }

  private func mutate(notice success: String, _ work: () async throws -> CloudProvidersSnapshot) async {
    guard !isSaving else { return }
    // Invalidate reads already in flight before starting the write.
    revision = UUID()
    isSaving = true
    notice = nil
    defer { isSaving = false }
    do {
      let value = try await work()
      try Task.checkCancellation()
      adopt(value)
      notice = success
    } catch is CancellationError {
      MobileDiagnostics.providers.debug("cloud_providers.update.cancelled")
    } catch { report(error) }
  }

  public func report(_ error: Error) {
    onFailure(error)
    notice = Self.describe(error)
  }

  public static func describe(_ error: Error) -> String {
    if let safe = error as? CloudProviderError { return safe.localizedDescription }
    if (error as? RelayError) == .signInRequired { return "Sign in to Axo again to manage providers." }
    return "Could not reach Axo. Try again."
  }
}
