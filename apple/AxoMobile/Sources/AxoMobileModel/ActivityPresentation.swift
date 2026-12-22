import AxoProtocol
import Foundation

public enum ActivityPresentation {
  private static let serviceTitles = [
    "bash": "Terminal", "computer": "Computer use", "hosts": "Macs",
    "assets": "Assets", "notify": "Notifications", "ai": "Local AI", "mcpfs": "mcpfs",
  ]

  public static func count(_ n: Int, _ noun: String, _ plural: String) -> String {
    n == 0 ? "No \(plural)" : n == 1 ? "1 \(noun)" : "\(n) \(plural)"
  }

  public static func title(_ record: CallRecord) -> String {
    let words = record.tool.replacingOccurrences(of: "_", with: " ")
    let tool = words.prefix(1).uppercased() + words.dropFirst()
    let service = record.service.hasPrefix("mcpfs:")
      ? "mcpfs (\(record.service.dropFirst(6)))"
      : serviceTitles[record.service] ?? record.service
    return "\(service) · \(tool)"
  }

  /// A bounded single line, with a terminal command or account followed by argument values.
  public static func summary(_ record: CallRecord) -> String {
    let what: String
    if case .object(var input) = record.input {
      if case .string(let command)? = input["command"] {
        what = command
      } else {
        let account = input.removeValue(forKey: "account")?.stringValue
        let values = input.keys.sorted().compactMap { key -> String? in
          guard let value = input[key], value != .null else { return nil }
          if case .string(let text) = value { return text.isEmpty ? nil : text }
          return json(value)
        }
        what = ([account].compactMap { $0 } + values).joined(separator: " · ")
      }
    } else {
      what = record.input == .null ? "" : json(record.input)
    }
    let line = String(what.split(whereSeparator: \.isWhitespace).joined(separator: " ").prefix(100))
    guard let error = record.error else { return line }
    return line.isEmpty ? String(error.prefix(80)) : "\(line) · \(error.prefix(80))"
  }

  private static func json(_ value: JSONValue) -> String {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    guard let data = try? encoder.encode(value) else { return "" }
    return String(decoding: data, as: UTF8.self)
  }
}
