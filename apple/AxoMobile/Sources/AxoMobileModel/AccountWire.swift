import AxoClient
import AxoProtocol
import Foundation

/// Shared decoding and display helpers for account HTTP/MCP surfaces.
enum AccountWire {
  static func decode<Value: Decodable>(_ type: Value.Type, from value: JSONValue) throws -> Value {
    do {
      return try JSONDecoder().decode(type, from: JSONEncoder().encode(value))
    } catch {
      throw AxoClientError.invalidResponse("could not decode \(Value.self)")
    }
  }

  static func parseTimestamp(_ text: String?) -> Date? {
    guard let text, !text.isEmpty else { return nil }
    return (try? Date(text, strategy: .iso8601))
      ?? (try? Date(text, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
  }

  static func validTimestamp(_ text: String) -> Bool { parseTimestamp(text) != nil }

  static func describe(_ error: any Error) -> String {
    if let refusal = error as? AccountMcpToolError { return String(refusal.message.prefix(300)) }
    if let localized = error as? LocalizedError, let description = localized.errorDescription {
      return String(description.prefix(300))
    }
    return "Axo is unavailable. Try again."
  }
}
