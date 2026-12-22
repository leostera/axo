import AuthenticationServices
import AxoClient
import AxoMobileModel
import AxoProtocol
import SwiftUI
import UIKit

/// Settings › Integrations (`mcpfs`). One connection, the servers it synced, and a read-only note
/// for legacy Axo Apps until Phase 3 removes that page.
struct IntegrationsView: View {
  @Bindable var model: McpfsModel
  var apps: AppsModel
  var openLegacyApps: () -> Void
  @Environment(\.openURL) private var openURL
  @Environment(\.scenePhase) private var scenePhase
  @State private var browser = McpfsWebSignIn()
  @State private var confirmingDisconnect = false
  @State private var legacyExpanded = false

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 20) {
        VStack(alignment: .leading, spacing: 6) {
          Text("Integrations").font(.title2.bold()).accessibilityAddTraits(.isHeader)
          Text("Connect mcpfs once to give Axo Cloud direct access to your external MCP tools.")
            .font(.subheadline).foregroundStyle(.secondary)
        }
        if let notice = model.notice { noticeBanner(notice) }
        connection
        if model.status?.endpointUrl != nil { servers }
        legacy
      }
      .padding(16)
      .frame(maxWidth: 640)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .background(ChatColors.surface)
    .navigationTitle("Integrations")
    .navigationBarTitleDisplayMode(.inline)
    .accessibilityIdentifier("integrations-page")
    .task { await model.refresh() }
    .onChange(of: scenePhase) { _, phase in
      guard phase == .active, model.busy == nil else { return }
      Task { await model.refresh() }
    }
    .confirmationDialog(
      "Disconnect mcpfs from your Axo account?",
      isPresented: $confirmingDisconnect,
      titleVisibility: .visible
    ) {
      Button("Disconnect", role: .destructive) { Task { await model.disconnect() } }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("Axo Cloud will no longer access tools through this mcpfs endpoint until you reconnect.")
    }
  }

  @ViewBuilder private var connection: some View {
    if let status = model.status {
      SettingsCard {
        VStack(alignment: .leading, spacing: 14) {
          HStack(alignment: .top, spacing: 12) {
            Image(systemName: "powerplug").font(.system(size: 22)).frame(width: 28)
              .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
              Text("mcpfs").font(.headline)
              Text("One OAuth connection for every MCP server you mount.")
                .font(.footnote).foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            stateBadge(status.state)
          }
          if showURLForm(status) {
            urlForm(status)
          } else {
            savedEndpoint(status)
            actions(status)
          }
          if let lastError = status.lastError, !lastError.isEmpty {
            Text(lastError).font(.footnote).foregroundStyle(.red)
              .accessibilityIdentifier("integrations-last-error")
          }
          if status.endpointUrl != nil {
            Text(summary(status)).font(.footnote).foregroundStyle(.secondary)
          }
        }
        .padding(16)
      }
      .accessibilityIdentifier("integrations-connection")
    } else if model.phase == .loading || model.busy == .load {
      ProgressView("Loading integrations…").frame(maxWidth: .infinity, minHeight: 80)
    } else {
      VStack(alignment: .leading, spacing: 12) {
        if case .failed(let text) = model.phase {
          Text(text).font(.footnote).foregroundStyle(.red)
        }
        Button("Try again") { Task { await model.refresh() } }
          .accessibilityIdentifier("integrations-retry")
      }
    }
  }

  private func showURLForm(_ status: McpfsStatus) -> Bool {
    status.endpointUrl == nil || model.editingEndpoint
  }

  private func urlForm(_ status: McpfsStatus) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Text("mcpfs endpoint URL").font(.footnote).foregroundStyle(.secondary)
      TextField("https://<handle>.mcpfs.xyz/mcp", text: $model.endpointDraft)
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .keyboardType(.URL)
        .textContentType(.URL)
        .font(.body.monospaced())
        .accessibilityIdentifier("integrations-endpoint")
      Text("Hosted or self-hosted HTTPS. Credentials stay sealed on your Axo account.")
        .font(.footnote).foregroundStyle(.secondary)
      HStack {
        Button(connectTitle(status)) { Task { await launch(await model.connect()) } }
          .buttonStyle(.borderedProminent)
          .disabled(model.busy != nil || model.endpointDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
          .accessibilityIdentifier("integrations-connect")
        if model.editingEndpoint {
          Button("Cancel") {
            model.editingEndpoint = false
            model.endpointDraft = status.endpointUrl ?? ""
          }
        }
      }
    }
  }

  private func savedEndpoint(_ status: McpfsStatus) -> some View {
    HStack(alignment: .firstTextBaseline) {
      Text(status.endpointUrl ?? "").font(.footnote.monospaced()).textSelection(.enabled)
        .accessibilityIdentifier("integrations-endpoint")
      Spacer(minLength: 8)
      Button("Change URL") {
        model.endpointDraft = status.endpointUrl ?? ""
        model.editingEndpoint = true
      }
      .font(.footnote)
      .disabled(model.busy != nil)
    }
  }

  private func actions(_ status: McpfsStatus) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        if status.state == .needsSignIn || status.state == .error {
          Button(model.busy == .reconnect ? "Starting sign-in…" : "Sign in again") {
            Task { await launch(await model.reconnect()) }
          }
          .buttonStyle(.borderedProminent)
          .disabled(model.busy != nil)
          .accessibilityIdentifier("integrations-reconnect")
        } else {
          Button(model.busy == .sync ? "Syncing…" : "Sync now") { Task { await model.sync() } }
            .buttonStyle(.borderedProminent)
            .disabled(model.busy != nil)
            .accessibilityIdentifier("integrations-sync")
        }
        if status.state == .ready {
          Button(model.busy == .reconnect ? "Reconnecting…" : "Reconnect") {
            Task { await launch(await model.reconnect()) }
          }
          .disabled(model.busy != nil)
          .accessibilityIdentifier("integrations-reconnect")
        }
      }
      HStack {
        if let dashboard = status.dashboardUrl.flatMap(McpfsOAuth.httpsURL) {
          Button("Manage servers in mcpfs") { openURL(dashboard) }
            .accessibilityIdentifier("integrations-dashboard")
        }
        Button("Open in Safari") { openURL(model.signInURL ?? model.webSettingsURL) }
          .accessibilityIdentifier("integrations-safari")
        Button("Disconnect", role: .destructive) { confirmingDisconnect = true }
          .disabled(model.busy != nil)
          .accessibilityIdentifier("integrations-disconnect")
      }
      .font(.footnote)
    }
  }

  private var servers: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text("Connected servers").font(.headline)
      if let servers = model.status?.servers, !servers.isEmpty {
        SettingsCard {
          VStack(spacing: 0) {
            ForEach(servers) { server in
              serverRow(server)
              if server.id != servers.last?.id { Divider().padding(.leading, 44) }
            }
          }
        }
      } else {
        Text(model.status?.state == .needsSignIn
          ? "Complete sign-in to sync your servers from mcpfs."
          : "No upstream servers found yet. Add MCP servers in your mcpfs dashboard, then sync.")
          .font(.footnote).foregroundStyle(.secondary)
      }
    }
    .accessibilityIdentifier("integrations-servers")
  }

  private func serverRow(_ server: McpfsServerSummary) -> some View {
    HStack(alignment: .top, spacing: 12) {
      Image(systemName: McpfsModel.serverIcon(server.state))
        .foregroundStyle(server.state == .ready ? Color.green : Color.orange)
        .frame(width: 22)
        .accessibilityIdentifier("integrations-server-icon-\(server.name)")
      VStack(alignment: .leading, spacing: 4) {
        Text(server.name).font(.body.weight(.medium))
        Text(serverDetail(server)).font(.footnote).foregroundStyle(.secondary)
      }
      Spacer(minLength: 8)
      Text("\(server.toolCount) \(server.toolCount == 1 ? "tool" : "tools")")
        .font(.caption).foregroundStyle(.secondary)
    }
    .padding(.horizontal, 14).padding(.vertical, 12)
    .accessibilityElement(children: .combine)
    .accessibilityIdentifier("integrations-server-\(server.name)")
    .accessibilityLabel(server.name)
    .accessibilityValue(McpfsModel.serverLabel(server.state))
  }

  private var legacy: some View {
    VStack(alignment: .leading, spacing: 8) {
      Button { legacyExpanded.toggle() } label: {
        HStack {
          Image(systemName: "square.grid.2x2").frame(width: 24)
          Text("Legacy Apps").font(.body)
          Spacer()
          Image(systemName: legacyExpanded ? "chevron.down" : "chevron.right")
            .font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
        }
        .frame(minHeight: 44)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityIdentifier("integrations-legacy")
      if legacyExpanded {
        Text("Axo Apps is deprecated. Existing connections stay readable until they move to mcpfs. New connections belong in mcpfs.")
          .font(.footnote).foregroundStyle(.secondary)
          .accessibilityIdentifier("integrations-legacy-note")
        Text(legacyCount).font(.footnote).foregroundStyle(.secondary)
        Button { openLegacyApps() } label: {
          Label("Review legacy apps", systemImage: "square.grid.2x2")
        }
        .font(.footnote)
        .accessibilityIdentifier("integrations-legacy-open")
      }
    }
    .padding(12)
    .background(ChatColors.background, in: RoundedRectangle(cornerRadius: 16))
  }

  private var legacyCount: String {
    guard apps.phase == .loaded else { return "Legacy connections have not loaded yet." }
    let count = apps.apps.filter(\.isConnected).count + apps.servers.filter { $0.state == .ready }.count
    return count == 0 ? "No legacy apps are connected." : "\(count) legacy connections remain."
  }

  private func stateBadge(_ state: McpfsConnectionState) -> some View {
    Label(McpfsModel.connectionLabel(state), systemImage: McpfsModel.connectionIcon(state))
      .font(.caption.weight(.semibold))
      .foregroundStyle(state == .ready ? Color.green : Color.orange)
      .accessibilityIdentifier("integrations-state")
  }

  private func noticeBanner(_ notice: McpfsModel.Notice) -> some View {
    Text(notice.text)
      .font(.footnote)
      .foregroundStyle(notice.kind == .problem ? Color.red : Color.primary)
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(12)
      .background(ChatColors.background, in: RoundedRectangle(cornerRadius: 12))
      .accessibilityIdentifier("integrations-notice")
  }

  private func connectTitle(_ status: McpfsStatus) -> String {
    if model.busy == .connect { return "Connecting…" }
    return status.endpointUrl == nil ? "Connect mcpfs" : "Save & connect"
  }

  private func summary(_ status: McpfsStatus) -> String {
    var parts = [syncLine(status.syncedAt)]
    if status.toolCount > 0 {
      parts.append("\(status.toolCount) \(status.toolCount == 1 ? "tool" : "tools") indexed")
    }
    let external = status.externalServerCount
    if external > 0 {
      parts.append("across \(external) external \(external == 1 ? "server" : "servers")")
    }
    return parts.joined(separator: " · ")
  }

  private func syncLine(_ raw: String?) -> String {
    guard let raw else { return "Not synced yet" }
    if let date = Self.iso.date(from: raw) ?? ISO8601DateFormatter().date(from: raw) {
      return "Last synced " + date.formatted(.relative(presentation: .named))
    }
    return "Last synced \(raw)"
  }

  private func serverDetail(_ server: McpfsServerSummary) -> String {
    if let lastError = server.lastError, !lastError.isEmpty { return lastError }
    if server.nativeInAxoCloud { return "Mounted in mcpfs · Axo Cloud uses native Fleet tools directly" }
    if let description = server.description, !description.isEmpty { return description }
    return McpfsModel.serverLabel(server.state)
  }

  private func launch(_ handoff: McpfsModel.Handoff?) async {
    guard case .browser(let url) = handoff else { return }
    if let callback = await browser.start(url) {
      await model.applyReturn(callback)
    } else {
      await model.refresh()
    }
  }

  private static let iso: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
  }()
}

/// Opens the dedicated `mcpfs` OAuth start in the system auth sheet, sharing Safari's Axo sign-in
/// when the person allows it. The Worker finishes the grant before it redirects to settings; closing
/// the sheet is enough for the phone to read the new status. Safari remains the fallback.
@MainActor
final class McpfsWebSignIn: NSObject, ASWebAuthenticationPresentationContextProviding {
  private var session: ASWebAuthenticationSession?

  func start(_ url: URL) async -> URL? {
    await withCheckedContinuation { continuation in
      let once = ResumeOnce(continuation)
      let session = ASWebAuthenticationSession(url: url, callback: .customScheme("axo")) { callback, _ in
        once.resume(callback)
      }
      session.presentationContextProvider = self
      session.prefersEphemeralWebBrowserSession = false
      self.session = session
      if !session.start() { once.resume(nil) }
    }
  }

  /// The system calls the handler, and `start()` can also fail. Resume the waiter once.
  private final class ResumeOnce: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<URL?, Never>?
    init(_ continuation: CheckedContinuation<URL?, Never>) { self.continuation = continuation }
    func resume(_ url: URL?) {
      let continuation = lock.withLock { () -> CheckedContinuation<URL?, Never>? in
        let current = self.continuation
        self.continuation = nil
        return current
      }
      continuation?.resume(returning: url)
    }
  }

  func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let scene = scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
    return scene?.windows.first { $0.isKeyWindow } ?? scene?.windows.first ?? UIWindow()
  }
}

/// What the preview and UI tests show: connected, with one ready server and one that needs sign-in.
struct PreviewMcpfs: McpfsService {
  func status() async throws -> McpfsStatus { .preview }
  func connect(url: String) async throws -> McpfsConnectResult {
    McpfsConnectResult(status: .preview, signInUrl: nil)
  }
  func reconnect() async throws -> McpfsReconnectResult {
    McpfsReconnectResult(
      status: .preview,
      signInUrl: "https://axo.leostera.dev/api/v1/account/mcpfs/oauth/start?flow=preview")
  }
  func sync() async throws -> McpfsStatus { .preview }
  func disconnect() async throws -> McpfsStatus { .disconnectedPreview }
  func oauthStart(link: String) -> URL? {
    McpfsOAuth.startURL(link, endpointOrigin: RelayEndpoint.production.origin)
  }
  func webSettingsURL() -> URL { McpfsOAuth.settingsURL(endpointOrigin: RelayEndpoint.production.origin) }
}

extension McpfsStatus {
  static var preview: McpfsStatus {
    McpfsStatus(
      connected: true,
      endpointUrl: "https://leostera.mcpfs.xyz/mcp",
      dashboardUrl: "https://leostera.mcpfs.xyz/mcp_servers",
      state: .ready,
      servers: [
        McpfsServerSummary(name: "linear", url: "https://mcp.linear.app", state: .ready, toolCount: 12, description: "Issues and projects"),
        McpfsServerSummary(name: "shotkit", state: .needsSignIn, toolCount: 0, lastError: "Sign in inside mcpfs"),
      ],
      toolCount: 12,
      syncedAt: "2026-04-08T12:00:00.000Z",
      lastError: nil)
  }

  static var disconnectedPreview: McpfsStatus {
    McpfsStatus(
      connected: false, endpointUrl: nil, dashboardUrl: nil, state: .disconnected,
      servers: [], toolCount: 0, syncedAt: nil, lastError: nil)
  }
}
