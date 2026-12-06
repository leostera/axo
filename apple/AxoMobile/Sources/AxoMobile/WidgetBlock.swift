import AxoMobileModel
import SwiftUI

/// An agent's page, drawn by the app above a sandboxed web view. The page never becomes the app.
struct WidgetBlock: View {
  let page: AgentPage
  @Environment(\.assetLoader) private var assets
  @State private var height: Int
  @State private var document: String?
  @State private var failed = false
  @State private var fullScreen = false
  @State private var pendingLink: URL?

  init(page: AgentPage) {
    self.page = page
    _height = State(initialValue: page.height)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Text("Widget by agent · \(page.title)")
        .font(.caption)
        .foregroundStyle(.secondary)
      Group {
        if let document, !failed {
          WidgetWebView(html: document, height: $height, open: { pendingLink = $0 })
            .frame(height: CGFloat(height))
        } else {
          Text(failed ? "This widget could not be loaded. \(page.alt)" : page.alt)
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
      Button("Copy link") { UIPasteboard.general.url = page.openURL }
    }
    .task(id: page.hex) { await load() }
    .sheet(isPresented: $fullScreen) {
      NavigationStack {
        Group {
          if let document {
            WidgetWebView(html: document, height: .constant(page.height), open: { pendingLink = $0 })
          } else {
            Text(page.alt)
          }
        }
        .navigationTitle("Widget by agent")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { fullScreen = false } } }
      }
    }
    .confirmationDialog("Open \(pendingLink?.host ?? "this link")?", isPresented: Binding(
      get: { pendingLink != nil },
      set: { if !$0 { pendingLink = nil } }
    )) {
      if let pendingLink {
        Button("Open") { UIApplication.shared.open(pendingLink); self.pendingLink = nil }
      }
      Button("Cancel", role: .cancel) { pendingLink = nil }
    }
  }

  private func load() async {
    guard let assets, let data = try? await assets.load(page.hex), data.count == page.byteCount,
      data.count <= 8 * 1024 * 1024, let html = String(data: data, encoding: .utf8)
    else { failed = true; return }
    document = html
  }
}
