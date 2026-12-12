import CoreGraphics
import Foundation

/// Protocol constants for the MCP Apps extension (SEP-1865, 2026-01-26).
public enum BubbleAppProtocol {
  public static let protocolVersion = "2026-01-26"
  public static let extensionIdentifier = "io.modelcontextprotocol/ui"
  public static let resourceMIMEType = "text/html;profile=mcp-app"

  // Supported View -> Host requests
  public static let initializeMethod = "ui/initialize"
  public static let pingMethod = "ping"
  public static let requestDisplayModeMethod = "ui/request-display-mode"

  // Supported View -> Host notifications
  public static let initializedMethod = "ui/notifications/initialized"
  public static let sizeChangedMethod = "ui/notifications/size-changed"
  public static let requestTeardownMethod = "ui/notifications/request-teardown"

  // Supported Host -> View requests & notifications
  public static let hostContextChangedMethod = "ui/notifications/host-context-changed"
  public static let toolInputMethod = "ui/notifications/tool-input"
  public static let toolInputPartialMethod = "ui/notifications/tool-input-partial"
  public static let toolResultMethod = "ui/notifications/tool-result"
  public static let toolCancelledMethod = "ui/notifications/tool-cancelled"
  public static let resourceTeardownMethod = "ui/resource-teardown"

  // Reserved sandbox-proxy notifications (never accepted from an untrusted app)
  public static let sandboxNotificationPrefix = "ui/notifications/sandbox-"

  // Explicitly denied / unsupported requests (no tools, no navigation, no host mutation)
  public static let deniedMethods: Set<String> = [
    "tools/call",
    "tools/list",
    "resources/read",
    "resources/list",
    "resources/subscribe",
    "resources/unsubscribe",
    "prompts/get",
    "prompts/list",
    "sampling/createMessage",
    "ui/open-link",
    "ui/download-file",
    "ui/message",
    "ui/update-model-context",
  ]

  // JSON-RPC 2.0 error codes
  public static let invalidRequestErrorCode = -32600
  public static let methodNotFoundErrorCode = -32601
  public static let invalidParamsErrorCode = -32602
  public static let notInitializedErrorCode = -32002
}

/// Hard safety and layout bounds for embedded MCP App HTML surfaces.
public enum BubbleAppLimits {
  public static let defaultHeight: CGFloat = 320
  public static let minHeight: CGFloat = 40
  public static let maxHeight: CGFloat = 4_000
  /// Maximum accepted raw HTML payload size (2 MiB).
  public static let maxHTMLBytes: Int = 2 * 1024 * 1024
  /// Maximum accepted JSON-RPC postMessage payload size (256 KiB).
  public static let maxIncomingMessageBytes: Int = 256 * 1024

  public static func clampHeight(
    _ reported: Double?,
    fallback: CGFloat = defaultHeight,
    maxHeight: CGFloat = BubbleAppLimits.maxHeight
  ) -> CGFloat {
    let upperBound = max(minHeight, min(BubbleAppLimits.maxHeight, maxHeight))
    let clampedFallback = min(upperBound, max(minHeight, fallback.isFinite ? fallback : defaultHeight))
    guard let reported, reported.isFinite, reported >= 0 else {
      return clampedFallback.rounded()
    }
    let rounded = CGFloat(reported.rounded())
    return min(upperBound, max(minHeight, rounded))
  }
}

/// Color theme reported via MCP Apps `hostContext.theme` and `hostContext.styles.variables`.
public enum BubbleAppTheme: String, Equatable, Hashable, Sendable {
  case light
  case dark

  /// Concrete MCP Apps standardized CSS custom properties (`McpUiStyleVariableKey`).
  /// Uses resolved values per theme (rather than CSS `light-dark()`) for full macOS 14.0+ WebKit compatibility.
  public var styleVariables: [String: String] {
    switch self {
    case .light:
      return [
        // Background colors
        "--color-background-primary": "#ffffff",
        "--color-background-secondary": "#f5f5f7",
        "--color-background-tertiary": "#ebebf0",
        "--color-background-inverse": "#1c1c1e",
        "--color-background-ghost": "transparent",
        "--color-background-info": "#eaf3ff",
        "--color-background-danger": "#ffeceb",
        "--color-background-success": "#eaf8ee",
        "--color-background-warning": "#fff6e5",
        "--color-background-disabled": "#f2f2f7",
        // Text colors
        "--color-text-primary": "#1c1c1e",
        "--color-text-secondary": "#595962",
        "--color-text-tertiary": "#8e8e93",
        "--color-text-inverse": "#ffffff",
        "--color-text-ghost": "#595962",
        "--color-text-info": "#005abb",
        "--color-text-danger": "#c62828",
        "--color-text-success": "#1b7a3d",
        "--color-text-warning": "#9a5b00",
        "--color-text-disabled": "#aeaeb2",
        // Border colors
        "--color-border-primary": "#d1d1d6",
        "--color-border-secondary": "#e5e5ea",
        "--color-border-tertiary": "#f2f2f7",
        "--color-border-inverse": "#3a3a3c",
        "--color-border-ghost": "transparent",
        "--color-border-info": "#99c7ff",
        "--color-border-danger": "#f5b5b2",
        "--color-border-success": "#a7dfb8",
        "--color-border-warning": "#f5cf86",
        "--color-border-disabled": "#e5e5ea",
        // Ring colors
        "--color-ring-primary": "#007aff",
        "--color-ring-secondary": "#8e8e93",
        "--color-ring-inverse": "#ffffff",
        "--color-ring-info": "#007aff",
        "--color-ring-danger": "#d32f2f",
        "--color-ring-success": "#2e7d32",
        "--color-ring-warning": "#ed6c02",
        // Typography
        "--font-sans": "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", system-ui, sans-serif",
        "--font-mono": "\"SF Mono\", ui-monospace, Menlo, monospace",
        "--font-weight-normal": "400",
        "--font-weight-medium": "500",
        "--font-weight-semibold": "600",
        "--font-weight-bold": "700",
        "--font-text-xs-size": "11px",
        "--font-text-sm-size": "12px",
        "--font-text-md-size": "13px",
        "--font-text-lg-size": "15px",
        "--font-heading-xs-size": "13px",
        "--font-heading-sm-size": "15px",
        "--font-heading-md-size": "17px",
        "--font-heading-lg-size": "20px",
        "--font-heading-xl-size": "24px",
        "--font-heading-2xl-size": "28px",
        "--font-heading-3xl-size": "32px",
        "--font-text-xs-line-height": "1.35",
        "--font-text-sm-line-height": "1.4",
        "--font-text-md-line-height": "1.45",
        "--font-text-lg-line-height": "1.5",
        "--font-heading-xs-line-height": "1.3",
        "--font-heading-sm-line-height": "1.3",
        "--font-heading-md-line-height": "1.25",
        "--font-heading-lg-line-height": "1.2",
        "--font-heading-xl-line-height": "1.2",
        "--font-heading-2xl-line-height": "1.15",
        "--font-heading-3xl-line-height": "1.15",
        // Radii, borders, shadows
        "--border-radius-xs": "4px",
        "--border-radius-sm": "6px",
        "--border-radius-md": "8px",
        "--border-radius-lg": "12px",
        "--border-radius-xl": "16px",
        "--border-radius-full": "9999px",
        "--border-width-regular": "1px",
        "--shadow-hairline": "0 0 0 1px rgba(0, 0, 0, 0.06)",
        "--shadow-sm": "0 1px 2px rgba(0, 0, 0, 0.08)",
        "--shadow-md": "0 4px 12px rgba(0, 0, 0, 0.10)",
        "--shadow-lg": "0 10px 24px rgba(0, 0, 0, 0.14)",
      ]
    case .dark:
      return [
        // Background colors
        "--color-background-primary": "#1c1c1e",
        "--color-background-secondary": "#2c2c2e",
        "--color-background-tertiary": "#3a3a3c",
        "--color-background-inverse": "#ffffff",
        "--color-background-ghost": "transparent",
        "--color-background-info": "#132a47",
        "--color-background-danger": "#3d1818",
        "--color-background-success": "#14331f",
        "--color-background-warning": "#3d2c0e",
        "--color-background-disabled": "#2c2c2e",
        // Text colors
        "--color-text-primary": "#f5f5f7",
        "--color-text-secondary": "#b0b0ba",
        "--color-text-tertiary": "#8e8e93",
        "--color-text-inverse": "#1c1c1e",
        "--color-text-ghost": "#b0b0ba",
        "--color-text-info": "#77b9ff",
        "--color-text-danger": "#ff7b72",
        "--color-text-success": "#6dd58c",
        "--color-text-warning": "#ffca64",
        "--color-text-disabled": "#636366",
        // Border colors
        "--color-border-primary": "#48484a",
        "--color-border-secondary": "#3a3a3c",
        "--color-border-tertiary": "#2c2c2e",
        "--color-border-inverse": "#d1d1d6",
        "--color-border-ghost": "transparent",
        "--color-border-info": "#25558a",
        "--color-border-danger": "#7a2c2c",
        "--color-border-success": "#24633a",
        "--color-border-warning": "#7a5819",
        "--color-border-disabled": "#3a3a3c",
        // Ring colors
        "--color-ring-primary": "#0a84ff",
        "--color-ring-secondary": "#8e8e93",
        "--color-ring-inverse": "#1c1c1e",
        "--color-ring-info": "#0a84ff",
        "--color-ring-danger": "#ff453a",
        "--color-ring-success": "#30d158",
        "--color-ring-warning": "#ff9f0a",
        // Typography
        "--font-sans": "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", system-ui, sans-serif",
        "--font-mono": "\"SF Mono\", ui-monospace, Menlo, monospace",
        "--font-weight-normal": "400",
        "--font-weight-medium": "500",
        "--font-weight-semibold": "600",
        "--font-weight-bold": "700",
        "--font-text-xs-size": "11px",
        "--font-text-sm-size": "12px",
        "--font-text-md-size": "13px",
        "--font-text-lg-size": "15px",
        "--font-heading-xs-size": "13px",
        "--font-heading-sm-size": "15px",
        "--font-heading-md-size": "17px",
        "--font-heading-lg-size": "20px",
        "--font-heading-xl-size": "24px",
        "--font-heading-2xl-size": "28px",
        "--font-heading-3xl-size": "32px",
        "--font-text-xs-line-height": "1.35",
        "--font-text-sm-line-height": "1.4",
        "--font-text-md-line-height": "1.45",
        "--font-text-lg-line-height": "1.5",
        "--font-heading-xs-line-height": "1.3",
        "--font-heading-sm-line-height": "1.3",
        "--font-heading-md-line-height": "1.25",
        "--font-heading-lg-line-height": "1.2",
        "--font-heading-xl-line-height": "1.2",
        "--font-heading-2xl-line-height": "1.15",
        "--font-heading-3xl-line-height": "1.15",
        // Radii, borders, shadows
        "--border-radius-xs": "4px",
        "--border-radius-sm": "6px",
        "--border-radius-md": "8px",
        "--border-radius-lg": "12px",
        "--border-radius-xl": "16px",
        "--border-radius-full": "9999px",
        "--border-width-regular": "1px",
        "--shadow-hairline": "0 0 0 1px rgba(255, 255, 255, 0.08)",
        "--shadow-sm": "0 1px 2px rgba(0, 0, 0, 0.32)",
        "--shadow-md": "0 4px 12px rgba(0, 0, 0, 0.42)",
        "--shadow-lg": "0 10px 24px rgba(0, 0, 0, 0.56)",
      ]
    }
  }
}

/// MCP Apps display modes. This renderer supports `.inline` only.
public enum BubbleAppDisplayMode: String, Equatable, Hashable, Sendable {
  case inline
  case fullscreen
  case pip
}

/// Optional metadata about the tool call that instantiated the embedded MCP App.
public struct BubbleAppToolInfo: Equatable, Sendable {
  public let id: BubbleAppJSON?
  public let name: String
  public let description: String?
  public let inputSchema: [String: BubbleAppJSON]

  public init(
    id: BubbleAppJSON? = nil,
    name: String,
    description: String? = nil,
    inputSchema: [String: BubbleAppJSON] = ["type": .string("object")]
  ) {
    self.id = id
    self.name = name
    self.description = description
    self.inputSchema = inputSchema
  }

  public func toJSON() -> [String: BubbleAppJSON] {
    var tool: [String: BubbleAppJSON] = [
      "name": .string(name),
      "inputSchema": .object(inputSchema),
    ]
    if let description {
      tool["description"] = .string(description)
    }
    var payload: [String: BubbleAppJSON] = ["tool": .object(tool)]
    if let id {
      payload["id"] = id
    }
    return payload
  }
}

/// Optional tool invocation context delivered to the MCP App via standard MCP Apps notifications
/// (`ui/notifications/tool-input-partial`, `ui/notifications/tool-input`,
/// `ui/notifications/tool-result`, `ui/notifications/tool-cancelled`) after initialization completes.
public struct BubbleAppToolContext: Equatable, Sendable {
  public let toolInfo: BubbleAppToolInfo?
  public let partialArguments: [String: BubbleAppJSON]?
  public let arguments: [String: BubbleAppJSON]?
  /// Standard MCP `CallToolResult` JSON object (e.g. `content`, `structuredContent`, `isError`, `_meta`).
  public let result: [String: BubbleAppJSON]?
  public let cancelledReason: String?

  public init(
    toolInfo: BubbleAppToolInfo? = nil,
    partialArguments: [String: BubbleAppJSON]? = nil,
    arguments: [String: BubbleAppJSON]? = nil,
    result: [String: BubbleAppJSON]? = nil,
    cancelledReason: String? = nil
  ) {
    self.toolInfo = toolInfo
    self.partialArguments = partialArguments
    self.arguments = arguments
    self.result = result
    self.cancelledReason = cancelledReason
  }
}

/// Host identification returned in `McpUiInitializeResult.hostInfo`.
public struct BubbleAppHostInfo: Equatable, Sendable {
  public let name: String
  public let version: String

  public init(name: String, version: String) {
    self.name = name
    self.version = version
  }

  public static var current: BubbleAppHostInfo {
    let version =
      Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
      ?? "1.0.0"
    return BubbleAppHostInfo(name: "Axo", version: version)
  }

  public func toJSON() -> [String: BubbleAppJSON] {
    [
      "name": .string(name),
      "version": .string(version),
    ]
  }
}

/// Truthful host capabilities advertised in `McpUiInitializeResult.hostCapabilities`.
///
/// Deliberately omits `openLinks`, `downloadFile`, `serverTools`, `serverResources`,
/// `logging`, `updateModelContext`, `message`, and `sampling`, and declares an empty
/// sandbox CSP and permissions set to reflect strict offline, zero-privilege isolation.
public struct BubbleAppHostCapabilities: Equatable, Sendable {
  public init() {}

  public func toJSON() -> [String: BubbleAppJSON] {
    [
      "sandbox": .object([
        "csp": .object([
          "connectDomains": .array([]),
          "resourceDomains": .array([]),
          "frameDomains": .array([]),
          "baseUriDomains": .array([]),
        ]),
        "permissions": .object([:]),
      ])
    ]
  }
}

/// Host environment context returned in `McpUiInitializeResult.hostContext` and updated via
/// `ui/notifications/host-context-changed`.
public struct BubbleAppHostContext: Equatable, Sendable {
  public var theme: BubbleAppTheme
  public let displayMode: BubbleAppDisplayMode
  public let availableDisplayModes: [BubbleAppDisplayMode]
  public var containerWidth: Int?
  public var maxHeight: Int
  public let locale: String
  public let timeZone: String
  public var toolInfo: BubbleAppToolInfo?

  public init(
    theme: BubbleAppTheme,
    containerWidth: Int? = nil,
    maxHeight: Int = Int(BubbleAppLimits.maxHeight),
    locale: String = BubbleAppHostContext.defaultLocale,
    timeZone: String = TimeZone.current.identifier,
    toolInfo: BubbleAppToolInfo? = nil
  ) {
    self.theme = theme
    self.displayMode = .inline
    self.availableDisplayModes = [.inline]
    self.containerWidth = containerWidth.flatMap { $0 > 0 ? $0 : nil }
    self.maxHeight = max(Int(BubbleAppLimits.minHeight), min(Int(BubbleAppLimits.maxHeight), maxHeight))
    self.locale = locale
    self.timeZone = timeZone
    self.toolInfo = toolInfo
  }

  public static var defaultLocale: String {
    Locale.current.identifier.replacingOccurrences(of: "_", with: "-")
  }

  public func containerDimensionsJSON() -> [String: BubbleAppJSON] {
    var dimensions: [String: BubbleAppJSON] = [
      "maxHeight": .int(maxHeight)
    ]
    if let containerWidth, containerWidth > 0 {
      dimensions["width"] = .int(containerWidth)
    }
    return dimensions
  }

  public func stylesJSON() -> [String: BubbleAppJSON] {
    let variables = theme.styleVariables.mapValues { BubbleAppJSON.string($0) }
    return ["variables": .object(variables)]
  }

  public func toJSON() -> [String: BubbleAppJSON] {
    var result: [String: BubbleAppJSON] = [
      "theme": .string(theme.rawValue),
      "styles": .object(stylesJSON()),
      "displayMode": .string(displayMode.rawValue),
      "availableDisplayModes": .array(availableDisplayModes.map { .string($0.rawValue) }),
      "containerDimensions": .object(containerDimensionsJSON()),
      "locale": .string(locale),
      "timeZone": .string(timeZone),
      "platform": .string("desktop"),
      "deviceCapabilities": .object([
        "touch": .bool(false),
        "hover": .bool(true),
      ]),
    ]
    if let toolInfo {
      result["toolInfo"] = .object(toolInfo.toJSON())
    }
    return result
  }

  /// Partial `HostContext` containing only fields that changed since `previous`.
  public func diffJSON(from previous: BubbleAppHostContext) -> [String: BubbleAppJSON]? {
    var delta: [String: BubbleAppJSON] = [:]
    if theme != previous.theme {
      delta["theme"] = .string(theme.rawValue)
      delta["styles"] = .object(stylesJSON())
    }
    if containerWidth != previous.containerWidth || maxHeight != previous.maxHeight {
      delta["containerDimensions"] = .object(containerDimensionsJSON())
    }
    if toolInfo != previous.toolInfo, let toolInfo {
      delta["toolInfo"] = .object(toolInfo.toJSON())
    }
    return delta.isEmpty ? nil : delta
  }
}

/// Lifecycle state of an embedded MCP App session.
public enum BubbleAppLifecycleState: Equatable, Sendable {
  case idle
  case initializing
  case initialized
  case tearingDown
  case tornDown
}
