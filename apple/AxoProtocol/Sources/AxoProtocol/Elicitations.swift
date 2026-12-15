import Foundation

/// What an agent on a Mac asks its person (RFD0029). Only the person answers, from a signed-in
/// client: the agent waits for Yes or No.
public struct Elicitation: Decodable, Equatable, Hashable, Sendable, Identifiable {
  public enum Kind: String, Decodable, Sendable {
    case confirm
    /// Values the agent must not see, for a form on the Mac (RFD0029): sealed to its key.
    case input
    /// Standard MCP form-mode elicitation (`requestedSchema`).
    case form
    /// Standard MCP URL-mode elicitation (`https://` out-of-band link).
    case url
  }

  public struct FormRequest: Decodable, Equatable, Hashable, Sendable {
    public let requestedSchema: JSONValue
    public init(requestedSchema: JSONValue) {
      self.requestedSchema = requestedSchema
    }
  }

  public struct UrlRequest: Decodable, Equatable, Hashable, Sendable {
    public let url: String
    public init(url: String) {
      self.url = url
    }

    /// Parses the URL only if it uses an explicit `https://` scheme with a non-empty host.
    public var httpsURL: URL? {
      guard let parsed = URL(string: url),
        parsed.scheme?.lowercased() == "https",
        let host = parsed.host, !host.isEmpty
      else { return nil }
      return parsed
    }
  }

  /// Who asks: the agent, in its own words, or Axo's computer-use gate, describing what it is about
  /// to do. axod lets only its own tools ask as one.
  public enum Asker: String, Decodable, Sendable {
    case agent
    case computerUse
  }

  /// A lowercase UUID.
  public let id: String
  public let sessionId: SessionID
  public let kind: Kind
  public let askedBy: Asker
  public let title: String?
  /// The asker's words, shown as theirs.
  public let message: String
  /// For `input`: the fields, where they go, and the key to seal them to.
  public let input: InputRequest?
  /// For `form`: standard MCP flat JSON Schema (`requestedSchema`).
  public let form: FormRequest?
  /// For `url`: standard MCP out-of-band `https://` URL.
  public let url: UrlRequest?
  /// Unix milliseconds.
  public let createdAt: Int64
  public let expiresAt: Int64

  public init(
    id: String, sessionId: SessionID, kind: Kind = .confirm, askedBy: Asker = .agent, message: String, title: String? = nil, input: InputRequest? = nil, form: FormRequest? = nil, url: UrlRequest? = nil,
    createdAt: Int64, expiresAt: Int64
  ) {
    self.id = id
    self.sessionId = sessionId
    self.kind = kind
    self.askedBy = askedBy
    self.title = title
    self.message = message
    self.input = input
    self.form = form
    self.url = url
    self.createdAt = createdAt
    self.expiresAt = expiresAt
  }

  private enum CodingKeys: String, CodingKey {
    case id, sessionId, kind, askedBy, title, message, input, form, url, createdAt, expiresAt
  }

  /// An older axod sends no `askedBy`: its questions are all the agent's.
  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    id = try container.decode(String.self, forKey: .id)
    sessionId = try container.decode(SessionID.self, forKey: .sessionId)
    kind = try container.decode(Kind.self, forKey: .kind)
    askedBy = try container.decodeIfPresent(Asker.self, forKey: .askedBy) ?? .agent
    title = try container.decodeIfPresent(String.self, forKey: .title)
    message = try container.decode(String.self, forKey: .message)
    input = try container.decodeIfPresent(InputRequest.self, forKey: .input)
    form = try container.decodeIfPresent(FormRequest.self, forKey: .form)
    url = try container.decodeIfPresent(UrlRequest.self, forKey: .url)
    createdAt = try container.decode(Int64.self, forKey: .createdAt)
    expiresAt = try container.decode(Int64.self, forKey: .expiresAt)
  }
}

/// Where an input request's values go: all of it the Mac's own reading of the window.
public struct InputRequest: Decodable, Equatable, Hashable, Sendable {
  public struct Field: Decodable, Equatable, Hashable, Sendable, Identifiable {
    public enum Kind: String, Decodable, Sendable {
      case username, email, password, code, text
    }
    /// `f0`, `f1`, …: the key of its value.
    public let id: String
    public let label: String
    public let kind: Kind

    public init(id: String, label: String, kind: Kind) {
      self.id = id
      self.label = label
      self.kind = kind
    }
  }

  public let app: String
  public let window: String
  /// The page's origin, from the browser itself; nil outside a browser.
  public let origin: String?
  public let fields: [Field]
  public let submit: String?
  /// The Mac's input key: base64 of an uncompressed P-256 point.
  public let key: String

  public init(app: String, window: String, origin: String?, fields: [Field], submit: String? = nil, key: String) {
    self.app = app
    self.window = window
    self.origin = origin
    self.fields = fields
    self.submit = submit
    self.key = key
  }
}

/// Values sealed to a Mac's input key, as base64.
public struct SealedInput: Codable, Equatable, Sendable {
  public let enc: String
  public let ciphertext: String

  public init(enc: String, ciphertext: String) {
    self.enc = enc
    self.ciphertext = ciphertext
  }
}

/// What a person may answer.
public enum ElicitationAnswer: String, Codable, Sendable {
  case accept
  case decline
}

/// How an elicitation ended: the person's answer, or `cancel` when nobody answered in time, the
/// asker went away, or its Mac went offline.
public enum ElicitationAction: String, Decodable, Sendable {
  case accept
  case decline
  case cancel
}

/// `ELICITATION_ERRORS` of `@axo/protocol`.
public enum ElicitationError {
  /// Answered already, expired, or never asked.
  public static let notPending = -32011
  /// Only the person answers: on a Mac, only Axo.app, by code signature.
  public static let notAPerson = -32012
  /// An input answer that is missing, did not open, or does not fit its fields; it still waits.
  public static let badInput = -32014
  /// Not signed by its device for this answer; it still waits.
  public static let badSignature = -32015
  /// From a device the person has not allowed at that Mac, or signed before it was (RFD0077);
  /// it still waits.
  public static let unknownDevice = -32016
}

/// `axo.elicitation.list`: what waits for the person on this Mac, oldest first.
public struct PendingElicitations: Decodable, Sendable {
  public let elicitations: [Elicitation]
}

/// `axo.elicitation.resolve` on `axod.sock`, from Axo.app.
public struct LocalElicitationAnswer: Encodable, Sendable {
  public let elicitationId: String
  public let action: ElicitationAnswer
  /// An input request's values by field id: on this Mac's own socket, in the clear.
  public let values: [String: String]?
  /// A standard MCP form-mode elicitation's accepted field values.
  public let content: [String: JSONValue]?

  public init(
    elicitationId: String,
    action: ElicitationAnswer,
    values: [String: String]? = nil,
    content: [String: JSONValue]? = nil
  ) {
    self.elicitationId = elicitationId
    self.action = action
    self.values = values
    self.content = content
  }

  private enum CodingKeys: String, CodingKey {
    case elicitationId, action, values, content
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(elicitationId, forKey: .elicitationId)
    try container.encode(action, forKey: .action)
    try container.encodeIfPresent(values, forKey: .values)
    try container.encodeIfPresent(content, forKey: .content)
  }
}

/// `axo.elicitation.resolve`'s result.
public struct ElicitationResolution: Decodable, Sendable {
  public let resolved: Bool
}

// MARK: - Standard MCP form-mode schema parsing & validation

/// One choice in a single-select or multi-select MCP form field.
public struct ElicitationFormOption: Equatable, Hashable, Sendable, Identifiable {
  public let value: String
  public let label: String
  public var id: String { value }

  public init(value: String, label: String) {
    self.value = value
    self.label = label
  }
}

/// One primitive field from a standard MCP `requestedSchema` object.
public struct ElicitationFormField: Equatable, Hashable, Sendable, Identifiable {
  public enum Kind: Equatable, Hashable, Sendable {
    case string(format: String?, minLength: Int?, maxLength: Int?, defaultValue: String?)
    case number(isInteger: Bool, minimum: Double?, maximum: Double?, defaultValue: Double?)
    case boolean(defaultValue: Bool?)
    case singleSelect(options: [ElicitationFormOption], defaultValue: String?)
    case multiSelect(options: [ElicitationFormOption], defaultValue: [String]?)
  }

  public let key: String
  public let title: String
  public let description: String?
  public let required: Bool
  public let kind: Kind

  public var id: String { key }

  public init(key: String, title: String, description: String?, required: Bool, kind: Kind) {
    self.key = key
    self.title = title
    self.description = description
    self.required = required
    self.kind = kind
  }
}

/// Parses and validates a standard MCP flat-primitive `requestedSchema` JSON object.
public struct ElicitationFormSchema: Equatable, Sendable {
  public let fields: [ElicitationFormField]

  public init(requestedSchema: JSONValue) {
    guard let properties = requestedSchema["properties"]?.objectValue else {
      self.fields = []
      return
    }
    let requiredList = requestedSchema["required"]?.arrayValue?.compactMap(\.stringValue) ?? []
    let requiredSet = Set(requiredList)
    // Required fields first (in required order), then remaining properties alphabetically.
    let orderedKeys: [String] = {
      var seen = Set<String>()
      var keys: [String] = []
      for key in requiredList where properties[key] != nil && seen.insert(key).inserted {
        keys.append(key)
      }
      for key in properties.keys.sorted() where seen.insert(key).inserted {
        keys.append(key)
      }
      return keys
    }()

    var parsed: [ElicitationFormField] = []
    for key in orderedKeys {
      guard let prop = properties[key], let kind = Self.parseKind(prop) else { continue }
      let title = prop["title"]?.stringValue ?? key
      let description = prop["description"]?.stringValue
      parsed.append(
        ElicitationFormField(
          key: key, title: title, description: description,
          required: requiredSet.contains(key), kind: kind))
    }
    self.fields = parsed
  }

  /// Initial draft values populated from schema defaults (and `false` for boolean fields).
  public func initialValues() -> [String: JSONValue] {
    var values: [String: JSONValue] = [:]
    for field in fields {
      switch field.kind {
      case .boolean(let def):
        values[field.key] = .bool(def ?? false)
      case .string(_, _, _, let def):
        if let def { values[field.key] = .string(def) }
      case .number(_, _, _, let def):
        if let def { values[field.key] = .number(def) }
      case .singleSelect(_, let def):
        if let def { values[field.key] = .string(def) }
      case .multiSelect(_, let def):
        if let def { values[field.key] = .array(def.map(JSONValue.string)) }
      }
    }
    return values
  }

  /// Builds the validated wire `content` dictionary from draft text/bool/array inputs.
  /// Returns `nil` if any required field is missing or any provided value fails schema constraints.
  public func validatedContent(
    strings: [String: String],
    booleans: [String: Bool],
    multiSelections: [String: Set<String>]
  ) -> [String: JSONValue]? {
    var content: [String: JSONValue] = [:]
    for field in fields {
      switch field.kind {
      case .boolean(let def):
        content[field.key] = .bool(booleans[field.key] ?? def ?? false)

      case .string(_, let minLength, let maxLength, _):
        let raw = strings[field.key] ?? ""
        if raw.isEmpty {
          if field.required { return nil }
          continue
        }
        if let minLength, raw.count < minLength { return nil }
        if let maxLength, raw.count > maxLength { return nil }
        content[field.key] = .string(raw)

      case .number(let isInteger, let minimum, let maximum, _):
        let raw = (strings[field.key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.isEmpty {
          if field.required { return nil }
          continue
        }
        guard let num = Double(raw), num.isFinite else { return nil }
        if isInteger, num.rounded() != num { return nil }
        if let minimum, num < minimum { return nil }
        if let maximum, num > maximum { return nil }
        content[field.key] = .number(num)

      case .singleSelect(let options, _):
        let raw = strings[field.key] ?? ""
        if raw.isEmpty {
          if field.required { return nil }
          continue
        }
        guard options.contains(where: { $0.value == raw }) else { return nil }
        content[field.key] = .string(raw)

      case .multiSelect(let options, _):
        let selected = multiSelections[field.key] ?? []
        if selected.isEmpty {
          if field.required { return nil }
          continue
        }
        let ordered = options.map(\.value).filter { selected.contains($0) }
        if ordered.isEmpty, field.required { return nil }
        content[field.key] = .array(ordered.map(JSONValue.string))
      }
    }
    return content
  }

  private static func parseKind(_ prop: JSONValue) -> ElicitationFormField.Kind? {
    let typeName = prop["type"]?.stringValue
    if typeName == "boolean" {
      return .boolean(defaultValue: prop["default"]?.boolValue)
    }
    if typeName == "number" || typeName == "integer" {
      return .number(
        isInteger: typeName == "integer",
        minimum: prop["minimum"]?.numberValue,
        maximum: prop["maximum"]?.numberValue,
        defaultValue: prop["default"]?.numberValue)
    }
    if typeName == "array" {
      let options = parseOptions(from: prop["items"])
      guard !options.isEmpty else { return nil }
      let def = prop["default"]?.arrayValue?.compactMap(\.stringValue)
      return .multiSelect(options: options, defaultValue: def)
    }
    if typeName == "string" {
      let options = parseOptions(from: prop)
      if !options.isEmpty {
        return .singleSelect(options: options, defaultValue: prop["default"]?.stringValue)
      }
      return .string(
        format: prop["format"]?.stringValue,
        minLength: prop["minLength"]?.numberValue.map(Int.init),
        maxLength: prop["maxLength"]?.numberValue.map(Int.init),
        defaultValue: prop["default"]?.stringValue)
    }
    return nil
  }

  private static func parseOptions(from schema: JSONValue?) -> [ElicitationFormOption] {
    guard let schema else { return [] }
    if let choices = (schema["oneOf"] ?? schema["anyOf"])?.arrayValue {
      let mapped = choices.compactMap { entry -> ElicitationFormOption? in
        guard let value = entry["const"]?.stringValue else { return nil }
        return ElicitationFormOption(value: value, label: entry["title"]?.stringValue ?? value)
      }
      if !mapped.isEmpty { return mapped }
    }
    if let values = schema["enum"]?.arrayValue?.compactMap(\.stringValue), !values.isEmpty {
      let names = schema["enumNames"]?.arrayValue?.compactMap(\.stringValue) ?? []
      return values.enumerated().map { idx, value in
        let label = idx < names.count ? names[idx] : value
        return ElicitationFormOption(value: value, label: label)
      }
    }
    return []
  }
}
