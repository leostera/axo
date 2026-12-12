import Foundation

/// Self-contained JSON value representation for the MCP Apps postMessage JSON-RPC bridge.
public enum BubbleAppJSON: Equatable, Hashable, Sendable {
  case null
  case bool(Bool)
  case int(Int)
  case double(Double)
  case string(String)
  case array([BubbleAppJSON])
  case object([String: BubbleAppJSON])

  public var stringValue: String? {
    guard case .string(let value) = self else { return nil }
    return value
  }

  public var boolValue: Bool? {
    guard case .bool(let value) = self else { return nil }
    return value
  }

  public var intValue: Int? {
    switch self {
    case .int(let value):
      return value
    case .double(let value) where value.isFinite && value.rounded() == value:
      return Int(exactly: value)
    default:
      return nil
    }
  }

  public var doubleValue: Double? {
    switch self {
    case .int(let value):
      return Double(value)
    case .double(let value) where value.isFinite:
      return value
    default:
      return nil
    }
  }

  public var arrayValue: [BubbleAppJSON]? {
    guard case .array(let value) = self else { return nil }
    return value
  }

  public var objectValue: [String: BubbleAppJSON]? {
    guard case .object(let value) = self else { return nil }
    return value
  }

  public subscript(key: String) -> BubbleAppJSON? {
    guard case .object(let dict) = self else { return nil }
    return dict[key]
  }

  public static func parse(jsonString: String) -> BubbleAppJSON? {
    guard let data = jsonString.data(using: .utf8) else { return nil }
    return parse(jsonData: data)
  }

  public static func parse(jsonData: Data) -> BubbleAppJSON? {
    guard let raw = try? JSONSerialization.jsonObject(with: jsonData, options: [.fragmentsAllowed])
    else { return nil }
    return fromFoundation(raw)
  }

  public static func fromFoundation(_ raw: Any) -> BubbleAppJSON? {
    if raw is NSNull {
      return .null
    }
    if let number = raw as? NSNumber {
      if CFGetTypeID(number) == CFBooleanGetTypeID() {
        return .bool(number.boolValue)
      }
      let double = number.doubleValue
      guard double.isFinite else { return .null }
      if CFNumberIsFloatType(number) == false {
        return .int(number.intValue)
      }
      return .double(double)
    }
    if let string = raw as? String {
      return .string(string)
    }
    if let array = raw as? [Any] {
      var result: [BubbleAppJSON] = []
      result.reserveCapacity(array.count)
      for element in array {
        guard let converted = fromFoundation(element) else { return nil }
        result.append(converted)
      }
      return .array(result)
    }
    if let dict = raw as? [String: Any] {
      var result: [String: BubbleAppJSON] = [:]
      result.reserveCapacity(dict.count)
      for (key, value) in dict {
        guard let converted = fromFoundation(value) else { return nil }
        result[key] = converted
      }
      return .object(result)
    }
    return nil
  }

  public func toFoundation() -> Any {
    switch self {
    case .null:
      return NSNull()
    case .bool(let value):
      return value
    case .int(let value):
      return value
    case .double(let value):
      return value.isFinite ? value : NSNull()
    case .string(let value):
      return value
    case .array(let array):
      return array.map { $0.toFoundation() }
    case .object(let dict):
      return dict.mapValues { $0.toFoundation() }
    }
  }

  /// Encodes to a deterministic UTF-8 JSON string safe for embedding in JavaScript evaluation.
  public func toJSONString() -> String? {
    let foundation = toFoundation()
    let options: JSONSerialization.WritingOptions = [
      .sortedKeys, .fragmentsAllowed, .withoutEscapingSlashes,
    ]
    guard JSONSerialization.isValidJSONObject(foundation) || isFragment,
      let data = try? JSONSerialization.data(withJSONObject: foundation, options: options),
      var string = String(data: data, encoding: .utf8)
    else { return nil }
    string = string
      .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
      .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
      .replacingOccurrences(of: "<", with: "\\u003c")
    return string
  }

  private var isFragment: Bool {
    switch self {
    case .array, .object:
      return false
    case .null, .bool, .int, .double, .string:
      return true
    }
  }
}

extension BubbleAppJSON: Codable {
  public init(from decoder: Decoder) throws {
    let container = try decoder.singleValueContainer()
    if container.decodeNil() {
      self = .null
    } else if let value = try? container.decode(Bool.self) {
      self = .bool(value)
    } else if let value = try? container.decode(Int.self) {
      self = .int(value)
    } else if let value = try? container.decode(Double.self) {
      self = value.isFinite ? .double(value) : .null
    } else if let value = try? container.decode(String.self) {
      self = .string(value)
    } else if let value = try? container.decode([BubbleAppJSON].self) {
      self = .array(value)
    } else if let value = try? container.decode([String: BubbleAppJSON].self) {
      self = .object(value)
    } else {
      throw DecodingError.dataCorruptedError(
        in: container, debugDescription: "Unsupported JSON value")
    }
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.singleValueContainer()
    switch self {
    case .null:
      try container.encodeNil()
    case .bool(let value):
      try container.encode(value)
    case .int(let value):
      try container.encode(value)
    case .double(let value):
      if value.isFinite {
        try container.encode(value)
      } else {
        try container.encodeNil()
      }
    case .string(let value):
      try container.encode(value)
    case .array(let value):
      try container.encode(value)
    case .object(let value):
      try container.encode(value)
    }
  }
}
