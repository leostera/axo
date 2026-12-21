import SwiftUI
import UIKit
import UserNotifications

/// Permission belongs beside notification preferences, not behind the request indicator.
struct NotificationPreferencesView: View {
  @AppStorage(MobilePush.previewPreference) private var richPreviews = true
  @Environment(\.scenePhase) private var scenePhase
  @State private var permission: UNAuthorizationStatus?

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 16) {
        Text("Notifications").font(.headline)
        SettingsCard {
          VStack(spacing: 0) {
            HStack {
              Label("Push notifications", systemImage: "bell")
              Spacer()
              Text(permissionTitle).foregroundStyle(.secondary)
            }.padding(16)
            Divider().padding(.leading, 48)
            Button(action: openPermissions) {
              SettingsNavigationRow(title: "iOS system permissions…", icon: "arrow.up.right.square")
            }.buttonStyle(.plain)
          }
        }
        Text(permission == .denied
          ? "Allow notifications in iOS Settings. Pending requests still appear in chats."
          : "Get notified when a session needs your answer. Change permission in iOS Settings.")
          .font(.footnote).foregroundStyle(.secondary)
        Text("Previews").font(.headline).padding(.top, 8)
        SettingsCard {
          Toggle(isOn: $richPreviews) {
            Label("Show request and update text", systemImage: "text.bubble")
          }
          .padding(16).accessibilityIdentifier("notification-rich-previews")
        }
        Text("Agent messages can appear in notifications and on your lock screen, subject to iOS preview settings. Short confirmations include Yes and No after unlocking. Sensitive input always opens Axo.")
          .font(.footnote).foregroundStyle(.secondary)
      }.padding(20).frame(maxWidth: 640).frame(maxWidth: .infinity)
    }
    .background(ChatColors.background)
    .navigationTitle("Notifications").navigationBarTitleDisplayMode(.inline)
    .task { await refreshPermission() }
    .onChange(of: scenePhase) { _, phase in
      if phase == .active { Task { await refreshPermission() } }
    }
    .onChange(of: richPreviews) { _, _ in MobilePush.shared.previewsChanged() }
  }

  private var permissionTitle: String {
    switch permission {
    case .authorized, .provisional, .ephemeral: "Enabled"
    case .denied: "Blocked"
    case .notDetermined: "Not enabled"
    case nil: "Checking…"
    @unknown default: "Unavailable"
    }
  }
  private func refreshPermission() async {
    permission = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
  }
  private func openPermissions() {
    if let url = URL(string: UIApplication.openNotificationSettingsURLString) { UIApplication.shared.open(url) }
  }
}
