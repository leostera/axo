import Foundation

/// Every user-default key the app owns. Keys are versioned; never reuse a retired key.
/// Daemon registration keys live in `DaemonPreferenceKey` and must not overlap these.
enum AxoPreferenceKey {
  static let sidebarIsCollapsed = "terminalSidebarIsCollapsed.v2"
  static let assistantTalkKey = "assistant.talkKey.v1"
  static let assistantAttachVoice = "assistantAttachVoice"
  static var includesVoiceRecording: Bool {
    UserDefaults.standard.object(forKey: assistantAttachVoice) as? Bool ?? true
  }
  static let zenMode = "terminalZenMode.v1"
  static let selectedSession = "terminalSelectedSession.v1"
  static let automaticPiRestart = "agent.autoRestartUnavailablePi.v1"
  static let appearanceTheme = "appearance.theme"
  static let scrollSensitivity = "terminalScrollSensitivity"
  static let preventSystemSleep = "preventSystemSleep"
  /// Which Macs' Sessions the sidebar lists (RFD0024).
  static let sidebarMacs = "sidebar.macs.v1"
  /// Sessions pinned to the top of the sidebar, on this Mac only (`SessionPins`).
  static let pinnedSessions = "sidebar.pinnedSessions.v1"
  static let seenSessions = "sidebar.seenSessions.v1"
  static let seenSessionsBaseline = "sidebar.seenSessionsBaseline.v1"
  /// How the sidebar groups Sessions (`SidebarGroupingSettings`), from Settings → Sessions.
  static let sidebarGrouping = "sidebar.grouping.v1"
  /// The person asked not to be offered Developer Tools again.
  static let developerToolsPromptDeclined = "permissions.developerToolsDeclined.v1"
  /// Shared with the shell installer: setup was offered/attempted or explicitly declined.
  static let cliCommandSetupOffered = "cli.commandSetupOffered.v1"

  static let setupPresented = "setup.presented.v1"
  static let setupCompleted = "setup.completed.v1"
  static let setupAcknowledgedIssues = "setup.acknowledgedIssues.v1"

  static let all = [
    sidebarIsCollapsed, assistantTalkKey, assistantAttachVoice, zenMode, selectedSession,
    automaticPiRestart, appearanceTheme, scrollSensitivity,
    preventSystemSleep, sidebarMacs, pinnedSessions, seenSessions, seenSessionsBaseline,
    sidebarGrouping, developerToolsPromptDeclined, cliCommandSetupOffered,
    setupPresented, setupCompleted, setupAcknowledgedIssues,
  ]
}
