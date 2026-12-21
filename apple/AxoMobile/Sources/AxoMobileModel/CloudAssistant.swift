import AxoClient
import AxoProtocol
import Foundation

public enum CloudAssistant {
  public static let setupMessage = "Connect a cloud provider to use Axo Cloud."

  /// Only the authenticated directory grants a cloud destination; labels are never identity.
  public static func host(in hosts: [RemoteHost]) -> RemoteHost? { hosts.first(where: \.isCloud) }

  public static func providerRequired(_ error: Error, isCloud: Bool) -> Bool {
    guard isCloud, case AxoClientError.serverRejected(-32010, _) = error else { return false }
    return true
  }

  /// Claim before creation and bind before sending. Never send to an unbound orphan on a retry.
  @MainActor
  static func prepare(
    request: (AssistantRequest) async throws -> AssistantSnapshot,
    create: () async throws -> AssistantSession,
    checkCurrent: () throws -> Void,
    retryDelays: [Duration] = [.zero, .milliseconds(150), .milliseconds(500), .seconds(1)]
  ) async throws -> AssistantSession {
    let token = UUID()
    let claim = try await request(.claim(token))
    if let session = claim.session { return session }
    guard claim.claimed else { throw Failure.startingElsewhere }
    do {
      try checkCurrent()
      let session = try await create()
      // Bind a successfully created session even if navigation changed, but never prompt it.
      for delay in retryDelays {
        if delay > .zero { try await Task.sleep(for: delay) }
        do {
          let bound = try await request(.bind(token, session))
          guard bound.session == session else { throw Failure.bindingChanged }
          return session
        } catch AxoClientError.serverRejected(-32018, _) { continue }
      }
      throw Failure.syncing
    } catch {
      _ = try? await request(.release(token))
      throw error
    }
  }

  enum Failure: LocalizedError {
    case startingElsewhere, bindingChanged, syncing, createFailed
    var errorDescription: String? {
      switch self {
      case .startingElsewhere: "Axo is starting on another device. Try again in a moment."
      case .bindingChanged: "The assistant changed on another device. Reopen Ask Axo."
      case .syncing: "Your assistant is still syncing. Your draft is saved. Try again in a moment."
      case .createFailed: "Could not create your assistant. Your draft is saved."
      }
    }
  }
}
