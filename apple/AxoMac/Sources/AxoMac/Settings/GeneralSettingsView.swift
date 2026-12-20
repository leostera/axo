import AxoDaemonManager
import AxoProtocol
import SwiftUI

struct GeneralSettingsView: View {
  var daemon: DaemonController
  let settingsClient: AxodSettingsClient?
  var sleepPrevention: SleepPreventionController
  var upgrades: AppUpgradeModel = .shared
  @State private var isConfirmingRestart = false

  var body: some View {
    Form {
      CLICommandSettingsSection(installation: CLICommandInstallation.shared)

      AppUpdateSettingsSection(automatic: upgrades.automatic, canCheck: upgrades.phase == .idle,
        setEnabled: upgrades.setAutomaticUpdates, check: { upgrades.checkForUpdates() })

      AssistantShortcutSettings()

      Section("Power") {
        Toggle(
          "Prevent sleep while Axo is running",
          isOn: Binding(
            get: { sleepPrevention.isEnabled },
            set: { sleepPrevention.setEnabled($0) }
          )
        )
        Text("Prevents idle system sleep. Manual sleep and closing the lid are unaffected.")
          .font(.caption)
          .foregroundStyle(.secondary)
      }

      DaemonCommandSettingSection(setting: .shell, daemon: daemon, client: settingsClient)

      Section("axod") {
        LabeledContent("Daemon status", value: daemon.status.settingsTitle)

        switch daemon.status {
        case .disabled:
          Button("Enable axod") {
            daemon.enableDaemon()
          }
        case .requiresApproval:
          Button("Open Login Items Settings") {
            daemon.openLoginItemsSettings()
          }
          Button("Check Status") {
            daemon.startIfNeeded()
          }
        case .newerDaemonRunning, .appUpdateRequired:
          Button("Update Axo…") { AppUpgradeModel.shared.checkForUpdates() }
        case .failed:
          Button("Retry daemon") {
            daemon.startIfNeeded()
          }
          Button("Restart axod…", role: .destructive) {
            isConfirmingRestart = true
          }
          .confirmationDialog(
            "Restart axod?", isPresented: $isConfirmingRestart, titleVisibility: .visible
          ) {
            Button("Restart axod", role: .destructive) { daemon.restartDaemon() }
          } message: {
            Text("Restarting stops every running shell and Pi process. Pi conversation histories are preserved.")
          }
          Button("Enable axod") {
            daemon.enableDaemon()
          }
        case .starting, .running, .updating:
          EmptyView()
        }
      }
    }
    .formStyle(.grouped)
    .scrollIndicators(.visible)
    .scrollIndicatorsFlash(onAppear: true)
  }
}

private struct AssistantShortcutSettings: View {
  private let shortcut = AssistantShortcut.shared
  @AppStorage(AxoPreferenceKey.assistantAttachVoice) private var attachVoice = true

  var body: some View {
    Section("Ask Axo") {
      Picker("Voice shortcut", selection: Binding(get: { shortcut.key }, set: shortcut.setKey)) {
        ForEach(AssistantTalkKey.allCases, id: \.self) { key in
          Text(key.title).tag(key)
        }
      }
      if shortcut.key != .off {
        Text("Hold the key by itself to talk and release to send. Double-tap to toggle hands-free open mic. Press Escape to cancel.")
          .font(.caption).foregroundStyle(.secondary)
        Toggle("Include voice recording", isOn: $attachVoice)
        Text(attachVoice
          ? "The assistant session saves your recording as an attachment alongside the transcript. Audio support depends on the model."
          : "Only the transcript is sent to your assistant.")
          .font(.caption).foregroundStyle(.secondary)
        if !shortcut.global {
          LabeledContent {
            Button("Enable Input Monitoring…") { shortcut.requestAccess() }
          } label: {
            Text("Only active in Axo")
            Text("Allow Axo in Input Monitoring to use the shortcut in other apps.")
              .font(.caption).foregroundStyle(.secondary)
          }
        }
      }
    }
  }
}
