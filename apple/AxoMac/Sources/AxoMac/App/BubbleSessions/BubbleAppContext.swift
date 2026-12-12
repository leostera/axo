import AxoProtocol

extension BubbleChatMessage {
  /// Only this invocation's arguments and output cross the bridge. Never pass the
  /// transcript, session identifiers, tool execution metadata or nested HTML.
  var appContext: BubbleAppToolContext? {
    guard role == .tool, appHTML != nil else { return nil }
    var arguments = toolArguments?.appJSON.objectValue
    arguments?["html"] = nil
    arguments?["appHTML"] = nil
    return BubbleAppToolContext(arguments: arguments, result: appResult?.appJSON.objectValue)
  }
}

private extension JSONValue {
  var appJSON: BubbleAppJSON {
    switch self {
    case .null: .null
    case .bool(let flag): .bool(flag)
    case .number(let n): .double(n)
    case .string(let text): .string(text)
    case .array(let values): .array(values.map(\.appJSON))
    case .object(let fields): .object(fields.mapValues(\.appJSON))
    }
  }
}
