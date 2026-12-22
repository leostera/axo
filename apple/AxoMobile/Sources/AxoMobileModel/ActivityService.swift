import AxoClient
import AxoProtocol

/// Read-only account activity; independent of integration catalog and sign-in state.
public protocol ActivityService: Sendable {
  func log(service: String?, limit: Int, before: String?) async throws -> [CallRecord]
  func integrity() async throws -> CallLogIntegrity
}

extension ActivityClient: ActivityService {}
