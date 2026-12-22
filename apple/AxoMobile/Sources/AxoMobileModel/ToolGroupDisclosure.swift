/// The first row of a multi-tool block owns its disclosure. Running/failed blocks remain open,
/// even if the reader previously folded the completed block; only successful blocks can fold.
public struct ToolGroupDisclosure: Equatable, Sendable {
  public let title: String
  public let status: ToolActivity.Status
  public let expanded: Bool

  public init(title: String, tools: [ToolActivity], expanded: Bool? = nil) {
    self.title = title
    status = tools.contains(where: { $0.status == .failed }) ? .failed
      : tools.contains(where: { $0.status == .running }) ? .running : .completed
    self.expanded = status != .completed || (expanded ?? false)
  }
}
