import CoreGraphics
import Foundation

/// Side effects produced by the MCP Apps protocol bridge for the host view to execute.
public enum BubbleAppBridgeEffect: Equatable, Sendable {
  case send([String: BubbleAppJSON])
  case resizeHeight(CGFloat)
  case didInitialize
  case didTearDown
}

/// Pure, deterministic MCP Apps JSON-RPC 2.0 protocol state machine for an isolated embedded view.
///
/// Enforces:
/// - Strict `ui/initialize` -> `ui/notifications/initialized` lifecycle ordering
/// - Truthful host capabilities (inline-only, zero tools/network/links/downloads/messages/context-write)
/// - Explicit JSON-RPC error denial (`-32601`) for all unsupported requests
/// - Safe clamping of `ui/notifications/size-changed`
/// - Spec-ordered delivery of `tool-input-partial`, `tool-input`, `tool-result`, and `tool-cancelled`
/// - Graceful `ui/resource-teardown` handshake
public final class BubbleAppBridge {
  public private(set) var lifecycleState: BubbleAppLifecycleState = .idle
  public let hostInfo: BubbleAppHostInfo
  public let hostCapabilities: BubbleAppHostCapabilities
  public private(set) var hostContext: BubbleAppHostContext
  public private(set) var negotiatedProtocolVersion: String?
  public private(set) var appName: String?
  public private(set) var appVersion: String?
  public private(set) var appAvailableDisplayModes: [BubbleAppDisplayMode]?
  public private(set) var reportedHeight: CGFloat?

  private var toolContext: BubbleAppToolContext?
  private var lastSentHostContext: BubbleAppHostContext?
  private var lastSentPartialArguments: [String: BubbleAppJSON]?
  private var sentToolInput = false
  private var sentToolResult = false
  private var sentToolCancelled = false
  private var nextHostRequestID = 1
  private var pendingTeardownRequestID: Int?

  public init(
    hostInfo: BubbleAppHostInfo = .current,
    hostCapabilities: BubbleAppHostCapabilities = BubbleAppHostCapabilities(),
    hostContext: BubbleAppHostContext,
    toolContext: BubbleAppToolContext? = nil
  ) {
    self.hostInfo = hostInfo
    self.hostCapabilities = hostCapabilities
    var resolvedContext = hostContext
    if resolvedContext.toolInfo == nil, let toolInfo = toolContext?.toolInfo {
      resolvedContext.toolInfo = toolInfo
    }
    self.hostContext = resolvedContext
    self.toolContext = toolContext
  }

  public func reset(
    hostContext: BubbleAppHostContext,
    toolContext: BubbleAppToolContext? = nil
  ) {
    lifecycleState = .idle
    negotiatedProtocolVersion = nil
    appName = nil
    appVersion = nil
    appAvailableDisplayModes = nil
    reportedHeight = nil
    var resolvedContext = hostContext
    if resolvedContext.toolInfo == nil, let toolInfo = toolContext?.toolInfo {
      resolvedContext.toolInfo = toolInfo
    }
    self.hostContext = resolvedContext
    self.toolContext = toolContext
    lastSentHostContext = nil
    lastSentPartialArguments = nil
    sentToolInput = false
    sentToolResult = false
    sentToolCancelled = false
    pendingTeardownRequestID = nil
  }

  /// Parses and dispatches a serialized JSON-RPC 2.0 message from the sandboxed iframe.
  public func receive(jsonString: String) -> [BubbleAppBridgeEffect] {
    guard jsonString.utf8.count <= BubbleAppLimits.maxIncomingMessageBytes,
      let parsed = BubbleAppJSON.parse(jsonString: jsonString),
      let object = parsed.objectValue
    else {
      return []
    }
    return receive(message: object)
  }

  /// Dispatches a decoded JSON-RPC 2.0 message object from the sandboxed iframe.
  public func receive(message: [String: BubbleAppJSON]) -> [BubbleAppBridgeEffect] {
    guard message["jsonrpc"]?.stringValue == "2.0" else {
      return []
    }

    // Handle JSON-RPC responses sent by the View (e.g. reply to ui/resource-teardown).
    if message["method"] == nil, message["result"] != nil || message["error"] != nil {
      return handleResponse(message)
    }

    let hasID = message["id"] != nil
    let requestID = message["id"]

    guard let method = message["method"]?.stringValue, !method.isEmpty else {
      if hasID {
        let replyID = isValidRequestID(requestID) ? requestID! : .null
        return [
          .send(
            errorResponse(
              id: replyID,
              code: BubbleAppProtocol.invalidRequestErrorCode,
              message: "Invalid JSON-RPC request: missing method"))
        ]
      }
      return []
    }

    if hasID, !isValidRequestID(requestID) {
      return [
        .send(
          errorResponse(
            id: .null,
            code: BubbleAppProtocol.invalidRequestErrorCode,
            message: "Invalid JSON-RPC request: invalid id"))
      ]
    }

    // Reserved sandbox proxy notifications are never accepted from untrusted app frames.
    if method.hasPrefix(BubbleAppProtocol.sandboxNotificationPrefix) {
      if let id = requestID {
        return [
          .send(
            errorResponse(
              id: id,
              code: BubbleAppProtocol.methodNotFoundErrorCode,
              message: "Method not supported: \(method)"))
        ]
      }
      return []
    }

    switch method {
    case BubbleAppProtocol.pingMethod:
      guard let id = requestID else { return [] }
      return [.send(resultResponse(id: id, result: .object([:])))]

    case BubbleAppProtocol.initializeMethod:
      guard let id = requestID else { return [] }
      return handleInitialize(id: id, params: message["params"])

    case BubbleAppProtocol.initializedMethod:
      // Notification; ignore if sent with an unexpected id, otherwise transition.
      guard !hasID else {
        return [
          .send(
            errorResponse(
              id: requestID!,
              code: BubbleAppProtocol.invalidRequestErrorCode,
              message: "\(method) is a notification and must not include an id"))
        ]
      }
      return handleInitialized()

    case BubbleAppProtocol.sizeChangedMethod:
      guard !hasID else {
        return [
          .send(
            errorResponse(
              id: requestID!,
              code: BubbleAppProtocol.invalidRequestErrorCode,
              message: "\(method) is a notification and must not include an id"))
        ]
      }
      return handleSizeChanged(params: message["params"])

    case BubbleAppProtocol.requestDisplayModeMethod:
      guard let id = requestID else { return [] }
      return handleRequestDisplayMode(id: id, params: message["params"])

    case BubbleAppProtocol.requestTeardownMethod:
      guard !hasID else {
        return [
          .send(
            errorResponse(
              id: requestID!,
              code: BubbleAppProtocol.invalidRequestErrorCode,
              message: "\(method) is a notification and must not include an id"))
        ]
      }
      guard lifecycleState == .initialized else { return [] }
      return beginTeardown(reason: "app requested teardown")

    default:
      // Deny every unsupported request (tools/call, resources/read, ui/open-link,
      // ui/download-file, ui/message, ui/update-model-context, sampling/createMessage, etc.).
      if let id = requestID {
        return [
          .send(
            errorResponse(
              id: id,
              code: BubbleAppProtocol.methodNotFoundErrorCode,
              message: "Method not supported: \(method)"))
        ]
      }
      // Per JSON-RPC 2.0, never send error responses to notifications.
      return []
    }
  }

  /// Updates the host color theme and emits `ui/notifications/host-context-changed` if initialized.
  public func updateTheme(_ theme: BubbleAppTheme) -> [BubbleAppBridgeEffect] {
    guard hostContext.theme != theme else { return [] }
    hostContext.theme = theme
    return flushHostContextChangeIfInitialized()
  }

  /// Updates the host container dimensions and emits `ui/notifications/host-context-changed` if initialized.
  public func updateContainerSize(width: Int?, maxHeight: Int) -> [BubbleAppBridgeEffect] {
    let normalizedWidth = width.flatMap { $0 > 0 ? $0 : nil }
    let normalizedMaxHeight = max(
      Int(BubbleAppLimits.minHeight),
      min(Int(BubbleAppLimits.maxHeight), maxHeight))
    guard hostContext.containerWidth != normalizedWidth || hostContext.maxHeight != normalizedMaxHeight
    else { return [] }
    hostContext.containerWidth = normalizedWidth
    hostContext.maxHeight = normalizedMaxHeight
    return flushHostContextChangeIfInitialized()
  }

  /// Updates tool invocation context and flushes any newly available tool notifications if initialized.
  public func updateToolContext(_ context: BubbleAppToolContext?) -> [BubbleAppBridgeEffect] {
    self.toolContext = context
    var effects: [BubbleAppBridgeEffect] = []
    if let toolInfo = context?.toolInfo, hostContext.toolInfo != toolInfo {
      hostContext.toolInfo = toolInfo
      effects.append(contentsOf: flushHostContextChangeIfInitialized())
    }
    if lifecycleState == .initialized {
      effects.append(contentsOf: flushToolNotifications())
    }
    return effects
  }

  /// Initiates graceful teardown (`ui/resource-teardown`) when the view is initialized.
  public func beginTeardown(reason: String = "host unmount") -> [BubbleAppBridgeEffect] {
    switch lifecycleState {
    case .initialized:
      let requestID = nextHostRequestID
      nextHostRequestID += 1
      pendingTeardownRequestID = requestID
      lifecycleState = .tearingDown
      let request: [String: BubbleAppJSON] = [
        "jsonrpc": .string("2.0"),
        "id": .int(requestID),
        "method": .string(BubbleAppProtocol.resourceTeardownMethod),
        "params": .object(["reason": .string(reason)]),
      ]
      return [.send(request)]
    case .tearingDown, .tornDown:
      return []
    case .idle, .initializing:
      lifecycleState = .tornDown
      return []
    }
  }

  // MARK: - Private handlers

  private func handleResponse(_ message: [String: BubbleAppJSON]) -> [BubbleAppBridgeEffect] {
    guard lifecycleState == .tearingDown,
      let pendingID = pendingTeardownRequestID,
      message["id"]?.intValue == pendingID
    else {
      return []
    }
    pendingTeardownRequestID = nil
    lifecycleState = .tornDown
    return [.didTearDown]
  }

  private func handleInitialize(
    id: BubbleAppJSON,
    params: BubbleAppJSON?
  ) -> [BubbleAppBridgeEffect] {
    guard lifecycleState != .tearingDown, lifecycleState != .tornDown else {
      return [
        .send(
          errorResponse(
            id: id,
            code: BubbleAppProtocol.invalidRequestErrorCode,
            message: "View is shutting down"))
      ]
    }
    guard let paramsObject = params?.objectValue else {
      return [
        .send(
          errorResponse(
            id: id,
            code: BubbleAppProtocol.invalidParamsErrorCode,
            message: "ui/initialize requires a params object"))
      ]
    }
    guard let requestedVersion = paramsObject["protocolVersion"]?.stringValue,
      !requestedVersion.isEmpty
    else {
      return [
        .send(
          errorResponse(
            id: id,
            code: BubbleAppProtocol.invalidParamsErrorCode,
            message: "ui/initialize requires protocolVersion string"))
      ]
    }

    // Negotiate protocol version: respond with our supported version.
    let negotiated =
      requestedVersion == BubbleAppProtocol.protocolVersion
      ? requestedVersion
      : BubbleAppProtocol.protocolVersion
    negotiatedProtocolVersion = negotiated

    if let info = paramsObject["appInfo"]?.objectValue {
      appName = info["name"]?.stringValue
      appVersion = info["version"]?.stringValue
    }
    if let caps = paramsObject["appCapabilities"]?.objectValue,
      let modes = caps["availableDisplayModes"]?.arrayValue
    {
      appAvailableDisplayModes = modes.compactMap {
        $0.stringValue.flatMap(BubbleAppDisplayMode.init(rawValue:))
      }
    }

    if lifecycleState == .idle {
      lifecycleState = .initializing
    }
    lastSentHostContext = hostContext

    let result: [String: BubbleAppJSON] = [
      "protocolVersion": .string(negotiated),
      "hostInfo": .object(hostInfo.toJSON()),
      "hostCapabilities": .object(hostCapabilities.toJSON()),
      "hostContext": .object(hostContext.toJSON()),
    ]
    return [.send(resultResponse(id: id, result: .object(result)))]
  }

  private func handleInitialized() -> [BubbleAppBridgeEffect] {
    guard lifecycleState == .initializing else { return [] }
    lifecycleState = .initialized

    var effects: [BubbleAppBridgeEffect] = [.didInitialize]
    effects.append(contentsOf: flushHostContextChangeIfInitialized())
    effects.append(contentsOf: flushToolNotifications())
    return effects
  }

  private func handleSizeChanged(params: BubbleAppJSON?) -> [BubbleAppBridgeEffect] {
    guard lifecycleState == .initializing || lifecycleState == .initialized else {
      return []
    }
    guard let paramsObject = params?.objectValue,
      let rawHeight = paramsObject["height"]?.doubleValue,
      rawHeight.isFinite,
      rawHeight >= 0
    else {
      return []
    }
    let clamped = BubbleAppLimits.clampHeight(
      rawHeight,
      fallback: reportedHeight ?? BubbleAppLimits.defaultHeight,
      maxHeight: CGFloat(hostContext.maxHeight))
    guard clamped != reportedHeight else { return [] }
    reportedHeight = clamped
    return [.resizeHeight(clamped)]
  }

  private func handleRequestDisplayMode(
    id: BubbleAppJSON,
    params: BubbleAppJSON?
  ) -> [BubbleAppBridgeEffect] {
    guard lifecycleState == .initialized else {
      return [
        .send(
          errorResponse(
            id: id,
            code: BubbleAppProtocol.notInitializedErrorCode,
            message: "View not initialized"))
      ]
    }
    guard let modeString = params?["mode"]?.stringValue,
      BubbleAppDisplayMode(rawValue: modeString) != nil
    else {
      return [
        .send(
          errorResponse(
            id: id,
            code: BubbleAppProtocol.invalidParamsErrorCode,
            message: "Invalid display mode"))
      ]
    }
    // Truthfully remain in `.inline` mode per spec (Host returns actual display mode set).
    return [
      .send(
        resultResponse(
          id: id,
          result: .object(["mode": .string(BubbleAppDisplayMode.inline.rawValue)])))
    ]
  }

  private func flushHostContextChangeIfInitialized() -> [BubbleAppBridgeEffect] {
    guard lifecycleState == .initialized else { return [] }
    let delta: [String: BubbleAppJSON]?
    if let previous = lastSentHostContext {
      delta = hostContext.diffJSON(from: previous)
    } else {
      delta = hostContext.toJSON()
    }
    guard let delta, !delta.isEmpty else { return [] }
    lastSentHostContext = hostContext
    return [.send(notification(method: BubbleAppProtocol.hostContextChangedMethod, params: delta))]
  }

  private func flushToolNotifications() -> [BubbleAppBridgeEffect] {
    guard lifecycleState == .initialized, let toolContext else { return [] }
    var effects: [BubbleAppBridgeEffect] = []

    // 1. Streaming partial arguments (only before complete tool-input is sent).
    if !sentToolInput,
      toolContext.arguments == nil,
      toolContext.result == nil,
      let partial = toolContext.partialArguments,
      partial != lastSentPartialArguments
    {
      lastSentPartialArguments = partial
      effects.append(
        .send(
          notification(
            method: BubbleAppProtocol.toolInputPartialMethod,
            params: ["arguments": .object(partial)])))
    }

    // 2. Complete tool input (sent at most once; required before tool-result).
    if !sentToolInput, (toolContext.arguments != nil || toolContext.result != nil) {
      sentToolInput = true
      let args = toolContext.arguments ?? [:]
      effects.append(
        .send(
          notification(
            method: BubbleAppProtocol.toolInputMethod,
            params: ["arguments": .object(args)])))
    }

    // 3. Tool result OR tool cancelled (mutually exclusive terminal notifications, at most once).
    if !sentToolResult && !sentToolCancelled {
      if let result = toolContext.result {
        sentToolResult = true
        effects.append(
          .send(
            notification(
              method: BubbleAppProtocol.toolResultMethod,
              params: result)))
      } else if let reason = toolContext.cancelledReason {
        sentToolCancelled = true
        effects.append(
          .send(
            notification(
              method: BubbleAppProtocol.toolCancelledMethod,
              params: ["reason": .string(reason)])))
      }
    }

    return effects
  }

  private func isValidRequestID(_ id: BubbleAppJSON?) -> Bool {
    guard let id else { return false }
    switch id {
    case .string, .int:
      return true
    case .double(let value):
      return value.isFinite
    case .null, .bool, .array, .object:
      return false
    }
  }

  private func resultResponse(id: BubbleAppJSON, result: BubbleAppJSON) -> [String: BubbleAppJSON] {
    [
      "jsonrpc": .string("2.0"),
      "id": id,
      "result": result,
    ]
  }

  private func errorResponse(
    id: BubbleAppJSON,
    code: Int,
    message: String
  ) -> [String: BubbleAppJSON] {
    [
      "jsonrpc": .string("2.0"),
      "id": id,
      "error": .object([
        "code": .int(code),
        "message": .string(message),
      ]),
    ]
  }

  private func notification(
    method: String,
    params: [String: BubbleAppJSON]
  ) -> [String: BubbleAppJSON] {
    [
      "jsonrpc": .string("2.0"),
      "method": .string(method),
      "params": .object(params),
    ]
  }
}
