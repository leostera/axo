#if DEBUG && targetEnvironment(simulator)
import AxoMobileModel
import AxoProtocol
import Foundation

struct PreviewActivity: ActivityService {
  func log(service: String?, limit: Int, before: String?) async throws -> [CallRecord] {
    [
      CallRecord(callId: "mcpfs-call", at: "2026-12-22T10:00:00Z",
        service: "mcpfs:linear", tool: "search_issues", input: .object(["query": .string("sidebar")])),
      CallRecord(callId: "terminal-call", at: "2026-12-22T10:01:00Z",
        service: "bash", tool: "run", input: .object(["command": .string("git status --short")])),
    ]
  }

  func integrity() async throws -> CallLogIntegrity { CallLogIntegrity(verified: true, events: 2) }
}
#endif
