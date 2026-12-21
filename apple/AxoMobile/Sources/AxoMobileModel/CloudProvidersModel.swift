import AxoClient
import Foundation
import Observation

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
    guard !isLoading else { return }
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
    } catch { report(error) }
  }

  /// A mutation wins over an older listing request, including a read started before sign-in.
  public func adopt(_ snapshot: CloudProvidersSnapshot) {
    revision = UUID()
    self.snapshot = snapshot
  }

  public func saveDefault(_ model: CloudDefaultModel?) async {
    guard !isSaving else { return }
    if let model, snapshot?.providers.contains(where: { $0.id == model.provider && $0.connected }) != true { return }
    isSaving = true
    notice = nil
    defer { isSaving = false }
    do {
      let value = try await service.setDefault(model)
      try Task.checkCancellation()
      adopt(value)
      notice = model == nil ? "Cloud default cleared." : "Cloud default saved."
    } catch is CancellationError {
      MobileDiagnostics.providers.debug("cloud_providers.default_update.cancelled")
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
