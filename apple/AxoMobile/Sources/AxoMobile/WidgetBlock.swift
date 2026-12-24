import AxoMobileModel
import AxoProtocol
import SafariServices
import SwiftUI

/// An agent's interactive widget or MCP App, drawn by the app above a sandboxed web view.
struct WidgetBlock: View {
  let page: AgentPage
  var tool: ToolActivity?
  @Environment(\.assetLoader) private var assets
  @Environment(\.widgetResourceLoader) private var resources
  @Environment(\.widgetToolCaller) private var toolCaller
  @State private var height: Int
  @State private var document: String?
  @State private var loadedPageID: String?
  @State private var resolvedCSP: WidgetCSP?
  @State private var resolvedBorder: Bool
  @State private var authorizedToolCallContext: McpAppToolCallContext?
  @State private var failed = false
  @State private var loadAttempt = 0
  @State private var fullScreen = false
  @State private var pendingLink: URL?
  @State private var safariLink: SafariURL?
  @State private var fullScreenPendingLink: URL?
  @State private var fullScreenSafariLink: SafariURL?

  init(page: AgentPage, tool: ToolActivity? = nil) {
    self.page = page
    self.tool = tool
    _height = State(initialValue: page.height)
    _resolvedCSP = State(initialValue: page.csp)
    _resolvedBorder = State(initialValue: page.prefersBorder)
  }

  private var toolContext: WidgetToolContext? { tool?.widgetToolContext }

  private var toolCallHandler: (@Sendable (_ name: String, _ arguments: JSONValue) async -> Result<JSONValue, McpAppToolCallError>)? {
    guard let context = authorizedToolCallContext, let toolCaller else { return nil }
    return { name, arguments in
      await toolCaller.call(context, name, arguments)
    }
  }

  private struct LoadKey: Equatable {
    let pageID: String
    let callID: String?
    let toolCallContext: McpAppToolCallContext?
    let attempt: Int
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Text("Widget by agent · \(page.title)")
        .font(.caption)
        .foregroundStyle(.secondary)
      Group {
        if let document, !failed {
          WidgetWebView(
            html: document,
            csp: resolvedCSP,
            defaultAxoCSP: page.usesAxoDefaultCSP,
            displayMode: .inline,
            reservedHeight: page.height,
            toolContext: toolContext,
            toolCallContext: authorizedToolCallContext,
            onToolCall: toolCallHandler,
            onDisplayModeChange: { mode in fullScreen = (mode == .fullscreen) },
            height: $height,
            open: { url in
              // Never overwrite an active confirmation dialog, Safari sheet, or fullscreen sheet (prevents URL swap TOCTOU).
              guard !fullScreen, pendingLink == nil, safariLink == nil else { return }
              pendingLink = url
            }
          )
          .frame(height: CGFloat(height))
          .clipShape(RoundedRectangle(cornerRadius: resolvedBorder ? 12 : 0))
          .overlay(
            RoundedRectangle(cornerRadius: 12)
              .stroke(Color.primary.opacity(resolvedBorder ? 0.12 : 0), lineWidth: 0.5)
          )
        } else if failed {
          VStack(alignment: .leading, spacing: 8) {
            Text("This widget could not be loaded. \(page.alt)")
              .font(.subheadline)
              .foregroundStyle(.secondary)
            Button("Retry") { loadAttempt += 1 }
              .font(.footnote.weight(.medium))
              .buttonStyle(.bordered)
          }
          .frame(maxWidth: .infinity, minHeight: CGFloat(min(page.height, 120)), alignment: .topLeading)
        } else {
          Text(page.alt)
            .font(.subheadline)
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, minHeight: CGFloat(page.height), alignment: .topLeading)
        }
      }
    }
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("agent-page")
    .contextMenu {
      Button("Open") { fullScreen = true }
      if let openURL = page.openURL {
        Button("Copy link") { UIPasteboard.general.url = openURL }
      }
    }
    .task(id: LoadKey(
      pageID: page.id,
      callID: tool?.callID,
      toolCallContext: page.mcpfsToolCallContext,
      attempt: loadAttempt
    )) { await load() }
    .onChange(of: fullScreen) { _, isPresented in
      if !isPresented {
        fullScreenPendingLink = nil
        fullScreenSafariLink = nil
      }
    }
    .sheet(isPresented: $fullScreen) {
      NavigationStack {
        Group {
          if let document {
            WidgetWebView(
              html: document,
              csp: resolvedCSP,
              defaultAxoCSP: page.usesAxoDefaultCSP,
              displayMode: .fullscreen,
              reservedHeight: page.height,
              toolContext: toolContext,
              toolCallContext: authorizedToolCallContext,
              onToolCall: toolCallHandler,
              onDisplayModeChange: { mode in fullScreen = (mode == .fullscreen) },
              height: .constant(page.height),
              open: { url in
                guard fullScreenPendingLink == nil, fullScreenSafariLink == nil else { return }
                fullScreenPendingLink = url
              }
            )
          } else {
            Text(page.alt)
          }
        }
        .navigationTitle(page.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { fullScreen = false } } }
      }
      .confirmationDialog("Open \(fullScreenPendingLink?.host ?? "this link")?", isPresented: Binding(
        get: { fullScreenPendingLink != nil },
        set: { if !$0 { fullScreenPendingLink = nil } }
      )) {
        if let link = fullScreenPendingLink {
          Button("Open") {
            fullScreenSafariLink = SafariURL(url: link)
            fullScreenPendingLink = nil
          }
        }
        Button("Cancel", role: .cancel) { fullScreenPendingLink = nil }
      }
      .sheet(item: $fullScreenSafariLink) { item in
        SafariSheet(url: item.url)
          .ignoresSafeArea()
      }
    }
    .confirmationDialog("Open \(pendingLink?.host ?? "this link")?", isPresented: Binding(
      get: { pendingLink != nil },
      set: { if !$0 { pendingLink = nil } }
    )) {
      if let link = pendingLink {
        Button("Open") {
          safariLink = SafariURL(url: link)
          pendingLink = nil
        }
      }
      Button("Cancel", role: .cancel) { pendingLink = nil }
    }
    .sheet(item: $safariLink) { item in
      SafariSheet(url: item.url)
        .ignoresSafeArea()
    }
  }

  private func load() async {
    failed = false
    // Always revoke prior interactive tool-call authorization before (re-)loading or on failure.
    authorizedToolCallContext = nil
    if loadedPageID != page.id {
      document = nil
      loadedPageID = page.id
      height = page.height
      resolvedCSP = page.csp
      resolvedBorder = page.prefersBorder
    }
    switch page.source {
    case .inline(let html, _):
      guard !html.isEmpty, html.utf8.count <= AgentPage.maxByteCount else { failed = true; return }
      document = html
      resolvedCSP = page.csp
      resolvedBorder = page.prefersBorder
      authorizedToolCallContext = page.mcpfsToolCallContext?.authorized(for: nil, fetchedRemotely: false)

    case .asset(let hex, _):
      guard let assets else { failed = true; return }
      let data = try? await assets.load(hex)
      guard !Task.isCancelled else { return }
      guard let data, !data.isEmpty, data.count <= AgentPage.maxByteCount else { failed = true; return }
      if let expected = page.byteCount, expected > 0, data.count != expected {
        failed = true
        return
      }
      guard let html = String(data: data, encoding: .utf8) else { failed = true; return }
      document = html
      resolvedCSP = page.csp
      resolvedBorder = page.prefersBorder
      authorizedToolCallContext = nil

    case .uiResource(let uri, let server):
      guard let resources else { failed = true; return }
      let loaded = try? await resources.load(uri, server)
      guard !Task.isCancelled else { return }
      guard let loaded, !loaded.html.isEmpty, loaded.html.utf8.count <= AgentPage.maxByteCount else { failed = true; return }
      document = loaded.html
      resolvedCSP = loaded.csp ?? page.csp
      resolvedBorder = loaded.prefersBorder ?? page.prefersBorder
      authorizedToolCallContext = page.mcpfsToolCallContext?.authorized(for: loaded, fetchedRemotely: true)
    }
  }
}

private struct SafariURL: Identifiable {
  let id = UUID()
  let url: URL
}

private struct SafariSheet: UIViewControllerRepresentable {
  let url: URL

  func makeUIViewController(context: Context) -> SFSafariViewController {
    let controller = SFSafariViewController(url: url)
    controller.dismissButtonStyle = .done
    return controller
  }

  func updateUIViewController(_ controller: SFSafariViewController, context: Context) {}
}
