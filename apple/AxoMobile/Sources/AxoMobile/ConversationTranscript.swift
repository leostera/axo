import AxoMobileModel
import AxoProtocol
import SwiftUI

/// Only stable transcript inputs cross this boundary. Header metadata and activity can change
/// without rebuilding the UIKit bridge; feed callbacks install rows and growing rows observe
/// their own content. Keep the action closures here rather than recreating them in the parent.
struct ConversationTranscript: View {
  @Environment(\.assetLoader) private var assetLoader
  @Environment(\.widgetResourceLoader) private var widgetResourceLoader
  @Environment(\.widgetToolCaller) private var widgetToolCaller
  let feed: ConversationFeed
  let chat: Chat?
  let phone: PhoneWorkbench
  let workbench: HostWorkbenchModel?
  let session: SessionID?
  let canSend: Bool
  let actions: ConversationRowActions
  let pull: ConversationPull
  let scroll: ConversationScroll
  let sidewaysScrolling: SidewaysScrolling
  let tint: Color

  var body: some View {
    ConversationList(
      content: .init(
        feed: feed, chat: chat, phone: phone, workbench: workbench, session: session, canSend: canSend,
        actions: actions, pull: pull, loadOlder: loadOlder, refresh: refresh),
      scroll: scroll, sidewaysScrolling: sidewaysScrolling, tint: tint,
      assetLoader: assetLoader, widgetResourceLoader: widgetResourceLoader, widgetToolCaller: widgetToolCaller
    )
  }

  /// A new chat has nothing to reload, but Axo still goes round.
  private func refresh() {
    Task {
      let started = ContinuousClock.now
      if let session {
        await workbench?.loadHistory(of: session)
        await phone.refreshBranches()
      }
      // Long enough for Axo to be slung off and come back.
      let least: Duration = .milliseconds(800)
      let took = ContinuousClock.now - started
      if took < least { try? await Task.sleep(for: least - took) }
      pull.state.finished()
    }
  }

  private func loadOlder() {
    guard let session else { return }
    Task { await workbench?.loadOlderHistory(of: session) }
  }
}
