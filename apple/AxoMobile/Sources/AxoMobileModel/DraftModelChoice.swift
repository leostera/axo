import AxoProtocol

/// The project schema's optional adapter, installed by the project workspace.
public struct DraftProjectModelDefault: Equatable, Sendable {
  public let agent: CodingAgent
  public let choice: DraftModelChoice?

  public init(agent: CodingAgent, choice: DraftModelChoice? = nil) {
    self.agent = agent
    self.choice = choice
  }
}

/// Explicit intent for a new chat, not a report that a running Pi already uses it.
public struct DraftModelChoice: Equatable, Sendable {
  public let model: PiModel
  public let thinkingLevel: ThinkingLevel?

  public init?(model: PiModel, thinkingLevel: ThinkingLevel? = nil) {
    if let thinkingLevel, !model.thinkingLevels.contains(thinkingLevel) { return nil }
    self.model = model
    self.thinkingLevel = thinkingLevel ?? model.thinkingLevels.first
  }

  /// A project expresses intent before the host catalog is available. Admission still checks the
  /// session's fresh catalog before model.set or the first prompt.
  public init(projectModel: PiModelRef, thinkingLevel: ThinkingLevel? = nil) {
    self.model = PiModel(provider: projectModel.provider, id: projectModel.id, name: projectModel.name,
      thinkingLevels: thinkingLevel.map { [$0] } ?? [])
    self.thinkingLevel = thinkingLevel
  }

  /// A project stores only routing identity; its visible name comes from this host's catalog.
  public static func modelName(_ selected: PiModelRef?, in models: [PiModel]?) -> String? {
    guard let selected else { return nil }
    if selected.provider == "axo-auto", selected.id == "automodel" { return "Auto" }
    return models?.first { $0.isModel(selected) }?.name ?? selected.name
  }

  public static func isAuto(_ model: PiModel) -> Bool {
    model.provider == "axo-auto" && model.id == "automodel"
  }

  /// IDs are only unique within a provider/account, never across the full catalog.
  public static func identity(_ model: PiModel) -> String { model.provider + "/" + model.id }

  public static func ordered(_ models: [PiModel], cloud: Bool) -> [PiModel] {
    guard cloud else { return models }
    return models.filter(isAuto) + models.filter { !isAuto($0) }
  }

  public static func providerName(_ provider: String) -> String {
    let base = provider.split(separator: ":").first.map(String.init) ?? provider
    switch base {
    case "axo-auto": return "Auto · Fallback Policy"
    case "anthropic": return "Anthropic"
    case "openai", "openai-codex": return "OpenAI"
    case "google", "google-gemini-cli": return "Google"
    case "cloudflare": return "Cloudflare AI Gateway"
    case "github-copilot": return "GitHub Copilot"
    case "xai": return "xAI"
    default: return base.prefix(1).uppercased() + base.dropFirst()
    }
  }

  public static func providerLabel(_ model: PiModel) -> String {
    if isAuto(model) { return "Auto · Fallback Policy" }
    if let label = model.providerLabel, !label.isEmpty { return label }
    let parts = model.provider.split(separator: ":", maxSplits: 1)
    // Older catalogs may omit the label, but must never visually collapse account identity.
    return providerName(model.provider) + (parts.count == 2 ? " · " + parts[1] : "")
  }

  public var runtime: PiRuntime {
    PiRuntime(model: PiModelRef(provider: model.provider, id: model.id, name: model.name), thinkingLevel: thinkingLevel)
  }
}
