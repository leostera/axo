import Foundation
import Observation

/// A card's transient sign-in state. No API key, authorization code or PKCE verifier is retained.
@MainActor @Observable
public final class CloudProviderConnection {
  public enum Form: Equatable, Sendable { case none, apiKey, login(CloudProviderLogin) }
  public private(set) var form: Form = .none
  public private(set) var isBusy = false
  public private(set) var notice: String?
  public private(set) var hasError = false
  public let provider: CloudProviderID

  private let service: any CloudProvidersService
  private let onSnapshot: @MainActor (CloudProvidersSnapshot) -> Void
  private let onFailure: @MainActor (Error) -> Void
  private let pause: @Sendable (Duration) async throws -> Void
  private let now: @Sendable () -> Double
  private var generation = UUID()
  @ObservationIgnored private var action: Task<Result, Error>?
  @ObservationIgnored private var pollTask: Task<Void, Never>?
  @ObservationIgnored private var expiryTask: Task<Void, Never>?
  private enum Result: Sendable { case login(CloudProviderLogin), snapshot(CloudProvidersSnapshot), tested(CloudProvidersSnapshot) }

  public init(provider: CloudProviderID, service: any CloudProvidersService,
    onSnapshot: @escaping @MainActor (CloudProvidersSnapshot) -> Void,
    onFailure: @escaping @MainActor (Error) -> Void = { _ in },
    pause: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
    now: @escaping @Sendable () -> Double = { Date.now.timeIntervalSince1970 * 1000 }
  ) {
    self.provider = provider; self.service = service; self.onSnapshot = onSnapshot
    self.onFailure = onFailure; self.pause = pause; self.now = now
  }

  deinit { action?.cancel(); pollTask?.cancel(); expiryTask?.cancel() }

  public func showAPIKey() { cancel(); form = .apiKey }
  public func cancel() {
    generation = UUID()
    action?.cancel(); action = nil
    pollTask?.cancel(); pollTask = nil
    expiryTask?.cancel(); expiryTask = nil
    form = .none; isBusy = false; notice = nil; hasError = false
  }

  public func start(label: String? = nil) async {
    await act { [service, provider] in .login(try await service.start(provider: provider, label: label)) }
  }
  public func connectAPIKey(_ apiKey: String, label: String? = nil, cloudflareAccountId: String? = nil, cloudflareGatewayId: String? = nil) async {
    await act { [service, provider] in
      .snapshot(try await service.connectAPIKey(provider: provider, apiKey: apiKey, label: label, cloudflareAccountId: cloudflareAccountId, cloudflareGatewayId: cloudflareGatewayId))
    }
  }
  public func complete(code: String) async {
    guard case .login(let login) = form, case .oauthCode = login else { return }
    guard now() < login.expiresAt else { expire(); return }
    await act { [service, provider] in
      .snapshot(try await service.complete(provider: provider, flowId: login.flowId, code: code))
    }
  }
  public func disconnect(accountId: UUID) async {
    await act { [service, provider] in .snapshot(try await service.disconnect(provider: provider, accountId: accountId)) }
  }
  public func test(accountId: UUID) async {
    await act { [service, provider] in
      try await service.test(provider: provider, accountId: accountId)
      // A successful test clears server cooldowns; refresh so badges agree immediately.
      return .tested(try await service.get())
    }
  }
  public func rename(accountId: UUID, label: String) async {
    await act { [service, provider] in
      .snapshot(try await service.rename(provider: provider, accountId: accountId, label: label))
    }
  }
  public func setAccountDefault(accountId: UUID, model: CloudAccountDefault?) async {
    await act { [service, provider] in
      .snapshot(try await service.setAccountDefault(provider: provider, accountId: accountId, model: model))
    }
  }

  private func act(_ work: @escaping @MainActor () async throws -> Result) async {
    guard !isBusy else { return }
    let ticket = generation
    isBusy = true; notice = nil; hasError = false
    let task = Task { try await work() }
    action = task
    defer { if generation == ticket { action = nil; isBusy = false } }
    do {
      let result = try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
      try Task.checkCancellation()
      guard generation == ticket, !task.isCancelled else { return }
      switch result {
      case .snapshot(let snapshot):
        finish(snapshot, text: "Updated.")
      case .tested(let snapshot): finish(snapshot, text: "Connection works.")
      case .login(let login):
        guard now() < login.expiresAt else { expire(); return }
        form = .login(login)
        watch(login)
      }
    } catch is CancellationError {
      MobileDiagnostics.providers.debug("cloud_provider.operation.cancelled")
    } catch {
      guard generation == ticket else { return }
      fail(error)
    }
  }

  private func finish(_ snapshot: CloudProvidersSnapshot, text: String) {
    cancel()
    onSnapshot(snapshot)
    notice = text
  }
  private func fail(_ error: Error) {
    onFailure(error)
    notice = CloudProvidersModel.describe(error)
    hasError = true
  }
  private func expire() {
    cancel()
    fail(CloudProviderError.expired)
  }

  private func watch(_ login: CloudProviderLogin) {
    let ticket = generation
    let remaining = max(0, login.expiresAt - now())
    // Expiry is independent of a hanging poll or code exchange.
    expiryTask = Task { [weak self, pause] in
      do { try await pause(.milliseconds(remaining)) } catch { return }
      guard !Task.isCancelled, let self, self.generation == ticket else { return }
      self.expire()
    }
    guard case .deviceCode(_, _, _, _, let initialInterval) = login else { return }
    pollTask = Task { [weak self, service, provider, pause, now] in
      var interval = initialInterval
      do {
        while !Task.isCancelled {
          try await pause(.milliseconds(min(max(250, interval), max(0, login.expiresAt - now()))))
          try Task.checkCancellation()
          guard self?.generation == ticket else { return }
          guard now() < login.expiresAt else { self?.expire(); return }
          let result = try await service.poll(provider: provider, flowId: login.flowId)
          try Task.checkCancellation()
          guard self?.generation == ticket else { return }
          guard now() < login.expiresAt else { self?.expire(); return }
          switch result {
          case .pending(let next): interval = next
          case .connected:
            let snapshot = try await service.get()
            try Task.checkCancellation()
            guard self?.generation == ticket else { return }
            self?.finish(snapshot, text: "Connected.")
            return
          }
        }
      } catch is CancellationError {
        MobileDiagnostics.providers.debug("cloud_provider.poll.cancelled")
      } catch {
        guard let self, self.generation == ticket else { return }
        self.cancel()
        self.fail(error)
      }
    }
  }
}
