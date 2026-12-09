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
