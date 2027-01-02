import AxoClient
import AxoMobileModel
import AxoProtocol
import SwiftUI

private enum WorkbenchDetail { case conversation, integrations }

/// Swipe right for chats and left for session info.
private enum Layer: Int, CaseIterable {
  case chats, conversation, info

  /// What the strip of this layer, beside the one showing, says it does.
  var edgeName: String {
    switch self {
    case .chats: "Back to chats"
    case .conversation: "Back to conversation"
    case .info: "Chat info"
    }
  }
}

// Proportions measured from the original sidebar reference on a compact phone.
private enum MenuLayout {
  static let contentLeading: CGFloat = 32
  static let contentTrailing: CGFloat = 24
  static let rowInset: CGFloat = 10
  static let rowTextInset: CGFloat = 10
  /// Compact: a long list of chats should fit without scrolling much.
  static let rowHeight: CGFloat = 36
  static let selectedRowVerticalInset: CGFloat = 1
  static let sectionTopSpacing: CGFloat = 14
  static let controlSize: CGFloat = 44
}

/// Phones slide between the session list, conversation and details. Tablets keep the sidebar alongside the chat.
struct WorkbenchView: View {
  let environment: AppEnvironment
  @State private var workbench: PhoneWorkbench
  @State private var layer: Layer = PreviewFixture.menuOpen ? .chats : .conversation
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.horizontalSizeClass) private var horizontalSizeClass
  @State private var splitVisibility: NavigationSplitViewVisibility = .all
  @State private var directory: DirectoryPage?
  @State private var pendingPairing = false
  @State private var pendingAction: MobileRowAction?
  @State private var action: MobileRowAction?
  @State private var showingInfo = false
  @State private var detail: WorkbenchDetail = .conversation
  @State private var integrationsPath = NavigationPath()
  /// Settings may open directly to Machines or Integrations.
  @State private var settings: SettingsView.Opening? =
    PreviewFixture.hostsOpen ? .machines : PreviewFixture.settingsOpen ? .settings : nil
  @State private var mcpfs: McpfsModel
  @State private var modelTokens: ModelTokensModel
  @State private var agents: ManagedAgentsModel
  @State private var timers: TimersModel
  private let activity: any ActivityService
  @State private var showingRequests = false
  @State private var notificationUnavailable = false
  @State private var showingSearch = false
  @State private var showingPairing = false
  /// Asks the relay for codes that link a Mac (the preview's stand-in in the simulator preview).
  private let pairingIssuer: any HostPairingIssuing
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @AppStorage("appearance") private var appearance: AppAppearance = .system
  @AppStorage("accentColor") private var accentColor: AppAccentColor = .white
  /// Pins, seen marks and how to group, kept on this phone (Settings › Chats).
  @State private var chatPrefs = ChatListPreferences(defaults: Self.chatListDefaults())
  @State private var signOutFailed = false
  /// The groups as they were when the chats showed, so a chat that just finished a message does
  /// not move under a finger reaching for a row; it moves into place the next time they show.
  /// Held, not observed: taking hold as the menu opens is what that redraw just showed, so it
  /// redraws nothing more (twice per swipe otherwise); pinning redraws anyway.
  @State private var held = HeldGroups()

  private final class HeldGroups {
    var groups: [SidebarSection]?
  }
  /// Whether Earlier is folded away, and whether it shows past its limit. Not kept: each launch
  /// starts as Settings › Chats says.
  @State private var earlierFolded: Bool?
  @State private var sidebarHeight: CGFloat = 0
  @State private var regroupedAt = Date.now
  @State private var sortedSidebarEntries: [ChatMenuEntry] = []
  private struct SidebarSortKey: Equatable { let revision: Int; let order: ChatRowOrder; let pins: ChatPins }
  /// Voice prompting, one dictation at a time for the whole app.
  @State private var voice = Dictation.makeVoicePrompt()
  /// Downloads the pictures tools came back with that are kept in the account's assets.
  private let assetLoader: AssetLoader
  /// Fetches remote MCP App `ui://` resources from the account's Worker.
  private let widgetResourceLoader: WidgetResourceLoader
  /// Proxies interactive `tools/call` requests for authorized upstream `mcpfs` MCP Apps.
  private let widgetToolCaller: WidgetToolCaller

  init(environment: AppEnvironment) {
    self.environment = environment
    let account = environment.account
    let endpoint = environment.endpoint
    let client = AccountClient(endpoint: endpoint, tokens: account.tokens)
    #if DEBUG && targetEnvironment(simulator)
      if PreviewFixture.requested {
        assetLoader = AssetLoader { _ in PreviewFixture.picture }
        widgetResourceLoader = WidgetResourceLoader { uri, _ in
          LoadedWidgetResource(html: "<p>Preview MCP App: \(uri)</p>")
        }
        widgetToolCaller = WidgetToolCaller { _, name, _ in
          .success(.object(["content": .array([.object(["type": .string("text"), "text": .string("Preview result for \(name)")])])]))
        }
        pairingIssuer = PreviewPairing()
        activity = PreviewActivity()
        _mcpfs = State(initialValue: McpfsModel(service: PreviewMcpfs()))
        _modelTokens = State(initialValue: ModelTokensModel(service: PreviewModelTokens()))
        _agents = State(initialValue: ManagedAgentsModel(service: PreviewManagedAgents()))
        _timers = State(initialValue: TimersModel(service: PreviewTimers()))
        let feed = AccountConnection(transport: PreviewTransport(), clientID: .random())
        let uploads = PreviewAttachmentUploads(mode: ProcessInfo.processInfo.environment["AXO_MOBILE_PREVIEW_UPLOAD"])
        _workbench = State(initialValue: PhoneWorkbench(
          hosts: HostsModel(profile: PreviewPairing()), feed: feed, account: account,
          draftStore: ProcessInfo.processInfo.environment["AXO_MOBILE_PREVIEW_DRAFT_STORE"]
            .flatMap(UUID.init(uuidString:)).map { id in
              DraftTextStore(url: DraftTextStore.location(accountID: id))
            },
          uploadAsset: { data, name, mimeType in try await uploads.upload(data, name: name, mimeType: mimeType) },
          makeWorkbench: { host in
            HostWorkbenchModel(
              host: host, connection: HostConnection(account: feed, host: host.reference), feed: feed, account: account)
          }))
        return
      }
    #endif
    pairingIssuer = client
    activity = ActivityClient(endpoint: endpoint, tokens: account.tokens)
    _mcpfs = State(initialValue: McpfsModel(service: McpfsClient(endpoint: endpoint, tokens: account.tokens)))
    _modelTokens = State(initialValue: ModelTokensModel(
      service: ModelTokensClient(endpoint: endpoint, tokens: account.tokens)))
    _agents = State(initialValue: ManagedAgentsModel(
      service: ManagedAgentsClient(endpoint: endpoint, tokens: account.tokens)))
    _timers = State(initialValue: TimersModel(
      service: TimersClient(endpoint: endpoint, tokens: account.tokens)))
    // One socket for the whole account, as this install's client (RFD0018).
    let feed = AccountConnection(endpoint: endpoint, clientID: .installed(), tokens: account.tokens, prefetchProjects: true)
    // Photos and files go to the account's assets before the message that carries them (RFD0030).
    let assets = AssetsClient(endpoint: endpoint, tokens: account.tokens)
    assetLoader = AssetLoader { hex in try await assets.download(hex: hex) }
    widgetResourceLoader = WidgetResourceLoader.live(endpoint: endpoint, tokens: account.tokens)
    widgetToolCaller = WidgetToolCaller.live(endpoint: endpoint, tokens: account.tokens)
    _workbench = State(initialValue: PhoneWorkbench(
      hosts: HostsModel(profile: client), feed: feed, account: account,
      draftStore: account.accountID.map { DraftTextStore(url: DraftTextStore.location(accountID: $0)) },
      startsWithAssistant: true,
      uploadAsset: { file, name, mimeType in try await assets.upload(file.upload, name: name, mimeType: mimeType) },
      makeWorkbench: { host in
        HostWorkbenchModel(
          host: host, connection: HostConnection(account: feed, host: host.reference), feed: feed, account: account)
      }))
  }

  /// Where pins and seen marks are kept: the phone's defaults, or a blank slate for each launch of
  /// the simulator preview, so one UI test's pins never show in the next.
  private static func chatListDefaults() -> UserDefaults {
    guard PreviewFixture.requested, let preview = UserDefaults(suiteName: "preview.chatList") else { return .standard }
    preview.removePersistentDomain(forName: "preview.chatList")
    // AXO_PHONE_PREVIEW_UNSEEN=1: this phone started keeping track long ago, so every chat has
    // activity nobody here saw.
    if ProcessInfo.processInfo.environment["AXO_PHONE_PREVIEW_UNSEEN"] == "1" {
      preview.set(0, forKey: ChatListPreferences.Key.seenBaseline)
    }
    return preview
  }

  private var currentSession: RemoteSession? {
    workbench.current?.selectedSession
  }

  // The layers are built here, once per change to what they show; `LayerStack` alone moves
  // them, on every frame of a swipe.
  private var workbenchContent: some View {
    Group {
      if horizontalSizeClass == .regular {
        NavigationSplitView(columnVisibility: $splitVisibility) {
          sidebar
          .navigationSplitViewColumnWidth(min: 260, ideal: 300, max: 340)
          .toolbar(.hidden, for: .navigationBar)
        } detail: {
          regularDetail
        }
        .navigationSplitViewStyle(.balanced)
      } else {
        ZStack {
          LayerStack(
            showing: Binding(get: { layer.rawValue }, set: { layer = Layer(rawValue: $0) ?? .conversation }),
            home: Layer.conversation.rawValue,
            edgeNames: Layer.allCases.map(\.edgeName),
            layers: [
              AnyView(sidebar), AnyView(conversation),
              AnyView(SessionInfoPanel(workbench: workbench.current, session: currentSession, hosts: workbench.hosts.metadata)
                .layerBar(edge: .top) {
                  HStack {
                    Spacer()
                    if detail == .conversation, layer == .info {
                      RequestsBell(phone: workbench, open: { showingRequests = true })
                    }
                  }.padding(.horizontal, 14)
                }),
            ]
          )
          .opacity(detail == .conversation ? 1 : 0)
          .allowsHitTesting(detail == .conversation)
          .accessibilityHidden(detail != .conversation)
          if detail == .integrations {
            NavigationStack(path: $integrationsPath) { integrationsContent }
          }
        }
      }
    }
    .background(ChatColors.background.ignoresSafeArea())
    .environment(\.assetLoader, assetLoader)
    .environment(\.widgetResourceLoader, widgetResourceLoader)
    .environment(\.widgetToolCaller, widgetToolCaller)
    .environment(\.openProjectDirectory, { directory = .project($0) })
    .environment(\.openProjectUsage, { directory = .usage($0) })
    .environment(\.sessionAction, { action = $0 })
    .sheet(item: $directory, onDismiss: {
      if let pendingAction { action = pendingAction; self.pendingAction = nil }
    }) { page in
      MobileDirectory(workbench: workbench, prefs: chatPrefs, page: page) {
        directory = nil
        show(.conversation)
      }
      .environment(\.sessionAction, { choice in
        pendingAction = choice
        directory = nil
      })
    }
    .sheet(item: $action) { choice in
      SessionActionSheet(workbench: workbench, action: choice) { show(.conversation) }
    }
    .onChange(of: workbench.branches.replacement) { _, replacement in
      if let replacement { chatPrefs.replacePin(replacement.old, with: replacement.new) }
    }
    .sheet(isPresented: $showingRequests) {
      RequestsInbox(phone: workbench) { host, session in
        workbench.select(host: host, session: session)
        showingRequests = false
        show(.conversation)
      }
    }
    .modifier(RequestNotificationsModifier(phone: workbench, openConversation: openNotification))
    .background { DirectoryActivitySync(workbench: workbench) }
  }

  var body: some View {
    let _ = RenderCount.note("Workbench")
    workbenchContent
    .onChange(of: chatPrefs.settings.sessionsCollapsed) { _, _ in earlierFolded = nil }
    .onChange(of: layer) { _, layer in
      // The keyboard belongs to the conversation's box; it goes when the conversation does.
      if layer != .conversation {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
      }
      // The list holds still while the chats show, and catches up when they show again.
      held.groups = layer == .chats ? liveGroups(now: .now) : nil
    }
    // The open chat's messages are seen as they arrive.
    .onChange(of: currentSession.map { ChatMenu.activity($0) }, initial: true) {
      if let currentSession, conversationIsVisible { chatPrefs.markSeen(currentSession) }
    }
    .onChange(of: currentSession?.sessionId) {
      if let currentSession, conversationIsVisible { chatPrefs.markSeen(currentSession) }
    }
    .overlay(alignment: .trailing) {
      if RenderCount.enabled { RenderCountLabel() }
      #if DEBUG && targetEnvironment(simulator)
        if PreviewFixture.live == "stream" {
          // Starts the stream when a test is ready to count it.
          Button("Play stream") {
            guard let current = workbench.current, let id = current.selectedSessionID else { return }
            Task {
              // Five updates a second, as pi-axo sends them.
              let requested = Int(ProcessInfo.processInfo.environment["AXO_PHONE_PREVIEW_STREAM_STEPS"] ?? "") ?? 20
              for event in PreviewFixture.streamEvents(steps: min(200, max(1, requested))) {
                current.playForPreview([event], in: id)
                try? await Task.sleep(for: .milliseconds(200))
              }
            }
          }
          .font(.system(size: 12)).buttonStyle(.plain).contentShape(Rectangle())
          .accessibilityIdentifier("play-stream")
          // The same reply, in a chat that is not open (the first one, working on the Mac).
          Button("Play stream elsewhere") {
            guard let current = workbench.current else { return }
            Task {
              for event in PreviewFixture.streamEvents(steps: 20) {
                current.playForPreview([event], in: PreviewFixture.sessionID(1))
                try? await Task.sleep(for: .milliseconds(200))
              }
            }
          }
          .font(.system(size: 12)).buttonStyle(.plain).contentShape(Rectangle())
          .padding(.top, 60)
          .accessibilityIdentifier("play-stream-elsewhere")
        }
        if PreviewFixture.live == "flood" {
          // Thirty long replies, ten a second, when a test is ready.
          Button("Play flood") { playFlood() }
          .font(.system(size: 12)).buttonStyle(.plain).contentShape(Rectangle())
          .padding(.top, 120)
          .accessibilityIdentifier("play-flood")
          // Played by itself, for looking at it by hand: AXO_PHONE_PREVIEW_AUTOPLAY=1.
          .task {
            guard ProcessInfo.processInfo.environment["AXO_PHONE_PREVIEW_AUTOPLAY"] == "1" else { return }
            try? await Task.sleep(for: .seconds(2))
            playFlood()
          }
        }
      #endif
    }
    .preferredColorScheme(appearance.colorScheme)
    .tint(accentColor.color)
    .sheet(isPresented: $showingSearch) {
      SessionSearchView(workbench: workbench, preferences: chatPrefs) { host, session in
        workbench.select(host: host.hostId, session: session.sessionId)
        show(.conversation)
      }
    }
    .sheet(isPresented: $showingPairing) {
      PairMacSheet(
        issuer: pairingIssuer, hosts: workbench.hosts, origin: environment.endpoint.origin,
        refresh: { await workbench.refresh() })
    }
    .sheet(item: $settings, onDismiss: {
      if pendingPairing { pendingPairing = false; showingPairing = true }
      Task { await workbench.refreshCloudModels() }
    }) { opening in
      SettingsView(account: environment.account, hosts: workbench.hosts, mcpfs: mcpfs, activity: activity, chatList: chatPrefs,
        workbench: workbench, modelTokens: modelTokens, agents: agents, timers: timers,
        pair: { pendingPairing = true; settings = nil }, startChat: { host in
          settings = nil
          workbench.select(host: host, session: nil)
          show(.conversation)
        }, openSession: { host, session in
          settings = nil
          workbench.select(host: host, session: session)
          show(.conversation)
        }, opening: opening, providerEndpoint: environment.endpoint,
        openIntegrationsInWorkbench: usesIntegrationsPane ? { openIntegrations() } : nil) {
        let revision = environment.account.credentialRevision
        Task {
          let token = try? await environment.account.tokens.sessionToken()
          guard environment.account.credentialRevision == revision else { return }
          // Durably invalidate any staged/shared import before ending the local credential.
          guard environment.account.signOut() else { signOutFailed = true; return }
          if let token {
            try? await AccountClient(endpoint: environment.endpoint, tokens: StaticSessionToken(token)).signOut()
          }
        }
      }
    }
    .task {
      workbench.hosts.directory.bind(chatPrefs)
      await workbench.start()
      if PreviewFixture.integrationsOpen { openIntegrations() }
      if PreviewFixture.chatOpen != nil {
        // The listing is applied as the socket's hello arrives, after `start` returns: wait for it
        // (a few seconds at most) before choosing the chat to open.
        for _ in 0..<100 where menuEntries.isEmpty {
          try? await Task.sleep(for: .milliseconds(30))
        }
      }
      if let selection = PreviewFixture.chatSelection {
        workbench.select(host: selection.host, session: selection.session)
        #if DEBUG && targetEnvironment(simulator)
          if let live = PreviewFixture.live, live != "stream", let current = workbench.current, let id = current.selectedSessionID {
            // Played over the chat once it is open, or opening it would replace what was played.
            for _ in 0..<100 {
              if case .loaded = current.chat(id).history { break }
              try? await Task.sleep(for: .milliseconds(30))
            }
            try? await Task.sleep(for: .milliseconds(300))
            current.playForPreview(PreviewFixture.liveEvents(live), in: id)
            if live == "stopping" { current.markStoppingForPreview(id) }
            if live == "elicitation" {
              // Asked a moment later, once the reader may have scrolled up into the history.
              try? await Task.sleep(for: .seconds(3))
              let now = Int64(Date().timeIntervalSince1970 * 1000)
              workbench.askForPreview(
                Elicitation(
                  id: "6c4e2f0a-1b2c-4d3e-8f9a-0b1c2d3e4f5a", sessionId: id,
                  message: ProcessInfo.processInfo.environment["AXO_MOBILE_PREVIEW_LONG_QUESTION"] == "1"
                    ? "Ship the tested relay only? Keep mailbox activation, public-history removal, billing changes, and native releases disabled until their separate checks pass. No real mail is sent."
                    : "Delete the branch feat/old-ui? It has 3 unmerged commits.",
                  title: ProcessInfo.processInfo.environment["AXO_MOBILE_PREVIEW_LONG_QUESTION"] == "1" ? "Release approval" : nil,
                  createdAt: now, expiresAt: now + 300_000),
                host: selection.host)
            }
          }
        #endif
      }
      await PreviewFixture.attach(to: workbench)
      #if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.environment["AXO_MOBILE_PREVIEW_NOTIFICATION"] == "1",
          let token = try? await environment.account.tokens.sessionToken(),
          let host = workbench.hosts.metadata.first(where: { host in workbench.sessions(of: host).contains { $0.displayName == "Explain the relay" } }),
          let session = workbench.sessions(of: host).first(where: { $0.displayName == "Explain the relay" }),
          let route = RequestNotificationRoute(userInfo: ["axo": ["version": 1,
            "accountId": token.accountID.uuidString, "hostId": host.hostId.uuidString,
            "sessionId": session.sessionId.rawValue, "requestId": UUID().uuidString]]) {
          MobilePush.shared.queueNavigationForPreview(route)
        }
      #endif
    }
    .alert("Conversation unavailable", isPresented: $notificationUnavailable) {
      Button("OK", role: .cancel) {}
    } message: {
      Text("This conversation is no longer available in the current account. Reconnect and try again.")
    }
    .alert("Could not sign out", isPresented: $signOutFailed) {
      Button("OK", role: .cancel) {}
    } message: {
      Text(environment.account.signInFailure ?? "Unlock this device and try again.")
    }
    .task { voice?.checkpoint = { [workbench] in workbench.checkpointVoice($0) } }
    .overlay(alignment: .top) {
      if let failure = workbench.draftStorageFailure {
        Text(failure).font(.footnote).padding(12).background(.regularMaterial)
          .accessibilityIdentifier("draft-storage-failure")
      }
    }
    .onDisappear { keepInterruptedVoice() }
    .onChange(of: workbench.selection) { _, destination in
      // An explicit host choice moves the same unsent draft, including its microphone.
      if voice?.isTargeting(destination) != true { keepInterruptedVoice() }
    }
    .onChange(of: scenePhase) { _, phase in
      // A socket left open in the background dies unnoticed; let it go, and come back fresh.
      switch phase {
      case .background:
        // A locked screen is not an explicit Cancel. Hand recognized words to this chat
        // synchronously, before suspending its connection or SwiftUI stops rendering updates.
        keepInterruptedVoice()
        workbench.suspend()
      // From the background the scene passes through inactive first; the model knows whether
      // it let go and has anything to resume.
      case .active: Task {
        await workbench.resume()
        await workbench.refreshCloudModels()
      }
      default: break
      }
    }
  }

  private var usesIntegrationsPane: Bool {
    horizontalSizeClass == .regular || UIDevice.current.userInterfaceIdiom == .pad
  }

  private var conversationIsVisible: Bool {
    detail == .conversation && (horizontalSizeClass == .regular || layer == .conversation)
  }

  /// Only the sidebar pages. Integrations replaces detail; info adds a nonmodal trailing column.
  private var regularDetail: some View {
    GeometryReader { geometry in
      HStack(spacing: 0) {
        NavigationStack(path: $integrationsPath) {
          ZStack {
            // Keep the same editor/transcript mounted while browsing Integrations.
            conversation
              .opacity(detail == .conversation ? 1 : 0)
              .allowsHitTesting(detail == .conversation)
              .disabled(detail != .conversation)
              .accessibilityHidden(detail != .conversation)
            if detail == .integrations {
              integrationsContent
            }
          }
          .toolbar(detail == .integrations ? .visible : .hidden, for: .navigationBar)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        if detail == .conversation, showingInfo {
          Divider()
          SessionInfoPanel(workbench: workbench.current, session: currentSession, hosts: workbench.hosts.metadata)
            .layerBar(edge: .top) {
              HStack {
                Text("Chat info").font(.headline)
                Spacer()
                Button { toggleInfo() } label: {
                  Image(systemName: "xmark").frame(width: 44, height: 44)
                }
                .buttonStyle(.plain).accessibilityLabel("Close chat info")
              }
              .padding(.horizontal, 14)
            }
            .frame(width: min(320, max(240, geometry.size.width * 0.35)))
            .transition(.move(edge: .trailing))
        }
      }
    }
  }

  private var integrationsContent: some View {
    IntegrationsView(model: mcpfs, activity: activity)
      .toolbar {
        ToolbarItemGroup(placement: .topBarTrailing) {
          Button { show(.conversation) } label: {
            Label("Back to conversation", systemImage: "bubble.left")
          }
          RequestsBell(phone: workbench, open: { showingRequests = true })
        }
      }
  }

  private func openNotification(_ route: RequestNotificationRoute) async {
    guard await workbench.openNotification(route) else { notificationUnavailable = true; return }
    showingRequests = false
    showingSearch = false
    pendingAction = nil
    directory = nil
    action = nil
    showingPairing = false
    settings = nil
    showingInfo = false
    show(.conversation)
  }

  private func toggleInfo() {
    withAnimation(reduceMotion ? nil : .snappy) { showingInfo.toggle() }
  }

  private func openIntegrations() {
    guard usesIntegrationsPane else { settings = .integrations; return }
    workbench.retirePendingSend()
    keepInterruptedVoice()
    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    settings = nil
    detail = .integrations
  }

  private var conversation: some View {
    MobileProjectWorkspace(workbench: workbench, prefs: chatPrefs) {
      conversationContent
    }
  }

  private var conversationContent: some View {
    ConversationView(
      phone: workbench,
      workbench: workbench.current,
      session: currentSession,
      showSidebar: {
        if horizontalSizeClass == .regular {
          splitVisibility = splitVisibility == .detailOnly ? .all : .detailOnly
        } else {
          show(.chats)
        }
      },
      voice: voice,
      showIntegrations: { settings = .integrations },
      showProviders: { settings = .providers },
      showRequests: detail == .conversation && (horizontalSizeClass == .regular || layer == .conversation)
        ? { showingRequests = true } : nil,
      showInfo: horizontalSizeClass == .regular ? { toggleInfo() } : nil,
      presented: detail == .conversation
    )
    .id(currentSession?.sessionId)
  }

  private func keepInterruptedVoice() {
    voice?.interrupt()
    guard let voice, let transcript = voice.transcript, transcript.destination != nil,
      voice.consume(transcript) else { return }
    workbench.keepVoiceTranscript(transcript)
  }

  // MARK: - The menu

  private var sidebar: some View {
    RenderCount.note("Menu")
    // A plain stack rather than a List: List's section headers and row minimums are far taller
    // than a menu of chat names needs.
    return ScrollView {
      LazyVStack(alignment: .leading, spacing: 0) {
        navigationRows
        pinnedProjects
        if case .failed(let message) = workbench.hosts.phase {
          Text(message).font(.caption).foregroundStyle(.orange)
            .padding(.horizontal, MenuLayout.rowInset + MenuLayout.rowTextInset)
        }
        if workbench.projects.revision == nil, let error = workbench.projects.error {
          VStack(alignment: .leading, spacing: 4) {
            Text(error).foregroundStyle(.secondary)
            Button("Retry projects") { Task { await workbench.refreshProjects() } }
          }.font(.footnote).padding(.horizontal, 20).padding(.top, 12)
        }
        if !menuEntries.isEmpty { groupedChats }
        if menuEntries.isEmpty && pinned.isEmpty {
          if workbench.hosts.metadata.isEmpty, workbench.hosts.phase == .loaded {
            ContentUnavailableView(
              "No Macs yet", systemImage: "laptopcomputer",
              description: Text("On a Mac, open Axo → Settings → Remote Access and link it with a pairing code."))
          } else {
            Text(workbench.hosts.phase == .loading ? "Loading chats…" : "Your chats will appear here.")
              .font(.subheadline)
              .foregroundStyle(.secondary)
              .padding(.horizontal, MenuLayout.rowInset + MenuLayout.rowTextInset)
          }
        }
      }
      .padding(.top, 8)
      .padding(.bottom, 12)
    }
    .scrollIndicators(.hidden)
    .softLayerEdges()
    .background(ChatColors.background.ignoresSafeArea())
    // SwiftUI cancels a refresh's task when the list redraws under it (which the refresh itself
    // causes); a reload of its own finishes, so the pull never ends in a cancellation.
    .refreshable { await Task { await workbench.refresh() }.value }
    .accessibilityIdentifier("workbench-menu")
    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { sidebarHeight = $0 }
    .task(id: SidebarSortKey(revision: workbench.hosts.directory.revision, order: chatPrefs.settings.earlierOrder, pins: chatPrefs.pins)) {
      let order = chatPrefs.settings.earlierOrder
      guard order == .name || order == .created else { return }
      var options = DirectorySearch.Options()
      options.order = order == .name ? .name : .created
      do {
        let limit = 200 + workbench.hosts.directory.pinned(chatPrefs.pins).count
        let entries = try await workbench.hosts.directory.searchResults("", limit: limit, standalone: true, options: options)
        try Task.checkCancellation()
        sortedSidebarEntries = entries
      } catch {}
    }
    .task(id: chatPrefs.settings.regroupIntervalSeconds) {
      let interval = chatPrefs.settings.regroupIntervalSeconds
      while !Task.isCancelled {
        do { try await Task.sleep(for: .seconds(interval)) } catch { return }
        guard scenePhase == .active, horizontalSizeClass == .regular || layer == .chats else { continue }
        if held.groups != nil { held.groups = nil }
        regroupedAt = .now
      }
    }
    .onChange(of: chatPrefs.settings) { _, _ in
      held.groups = nil
      regroupedAt = .now
    }
    .layerBar(edge: .top) { menuHeader }
    .layerBar(edge: .bottom) { menuFooter }
  }

  /// Every chat on every Mac in its group, as the Mac's sidebar lists them: Pinned, Active, then
  /// Earlier (see `ChatGrouping`), each with how long ago it was active.
  private func liveGroups(now: Date) -> [SidebarSection] {
    ChatGrouping.sidebarSections(workbench.projects.sidebar(menuEntries, pins: chatPrefs.pins),
      pins: chatPrefs.pins, settings: chatPrefs.settings, activity: workbench.activity)
  }

  /// A line of the grouped list. One flat list rather than a ForEach per group: a lazy stack
  /// kept showing a moved row as it was in its old group (unpinned) with nested ones.
  private enum GroupedItem: Identifiable {
    case header(SidebarSection, folded: Bool, first: Bool)
    case chat(ChatMenuEntry, pinned: Bool)
    case more(String, showAll: Bool)

    var id: String {
      switch self {
      case .header(let section, _, _): "group-\(section.group.rawValue)"
      case .chat(let entry, let pinned): "chat-\(entry.host.hostId)-\(entry.session.sessionId.rawValue)-\(pinned)"
      case .more: "more"
      }
    }
  }

  private var selectedChatKey: ChatMenuEntry.Key? {
    guard let selection = workbench.selection, let session = selection.session else { return nil }
    return .init(host: selection.host, session: session)
  }

  private var groupedItems: [GroupedItem] {
    let settings = chatPrefs.settings
    let groups = ChatGrouping.holdingSidebar(held.groups, live: liveGroups(now: regroupedAt))
    var items: [GroupedItem] = []
    for section in groups {
      let folded = section.group == .sessions && settings.showsGroupTitles && (earlierFolded ?? settings.sessionsCollapsed)
      if settings.showsGroupTitles && (section.group != .pinned || pinned.isEmpty) {
        items.append(.header(section, folded: folded, first: section.id == groups.first?.id))
      }
      // Keep a screenful of history within reach even when active sessions already fill the menu.
      let slots = sidebarHeight > 0 ? max(1, Int(sidebarHeight / MenuLayout.rowHeight)) : nil
      let limit = section.group == .sessions ? settings.earlierRowLimit(slots: slots, count: section.chats.count) : nil
      let visible = ChatGrouping.visible(section.chats, folded: folded, limit: limit, keeping: selectedChatKey)
      items += visible.map { .chat($0, pinned: section.group == .pinned) }
      if !folded, limit != nil, section.chats.count > visible.count {
        items.append(.more("Show all", showAll: true))
      }
    }
    return items
  }

  private var groupedChats: some View {
    ForEach(groupedItems) { item in
      switch item {
      case .header(let section, let folded, let first): groupHeader(section, folded: folded, first: first)
      case .chat(let entry, let pinned): chatRow(entry, pinned: pinned)
      case .more(let title, _): showMoreButton(title) { directory = .sessions }
      }
    }
    // A sidebar update replaces/moves complete rows, never animates indicators between them.
    .transaction { transaction in
      transaction.animation = nil
      transaction.disablesAnimations = true
    }
  }

  /// "Mark all read": every chat seen on this phone at once. Shown only while one has activity
  /// nobody here looked at.
  @ViewBuilder private var markAllRead: some View {
    let assistant = boundAssistantEntry
    let unseen = workbench.hosts.directory.unreadCount + (assistant.map { chatPrefs.seen.isUnseen($0.session) ? 1 : 0 } ?? 0)
    if unseen > 0 {
      Button {
        var sessions = workbench.hosts.directory.entries(limit: .max).map(\.session)
        if let assistant { sessions.append(assistant.session) }
        chatPrefs.markAllSeen(sessions)
      } label: {
        Image(systemName: "checkmark")
          .font(.system(size: 17, weight: .semibold))
          .floatingCircle(diameter: MenuLayout.controlSize)
      }
      .accessibilityLabel("Mark all read")
      .accessibilityValue("\(unseen) \(unseen == 1 ? "chat" : "chats")")
      .accessibilityIdentifier("mark-all-read")
      .transition(.opacity)
    }
  }

  /// A group's title; Earlier's folds it away, with how many chats it holds.
  private func groupHeader(_ section: SidebarSection, folded: Bool, first: Bool) -> some View {
    let foldable = section.group == .sessions
    return Button {
      guard foldable else { return }
      withAnimation(reduceMotion ? nil : .snappy(duration: 0.25)) {
        earlierFolded = !folded
      }
    } label: {
      HStack(spacing: 6) {
        Text(section.group.title).lineLimit(1)
        if foldable {
          Image(systemName: "chevron.down")
            .font(.caption2.weight(.bold))
            .rotationEffect(.degrees(folded ? -90 : 0))
          if folded { Text("\(section.chats.count)").foregroundStyle(.tertiary) }
        }
        Spacer(minLength: 0)
      }
      .font(.footnote.weight(.semibold))
      .foregroundStyle(.secondary)
      .padding(.horizontal, MenuLayout.rowInset + MenuLayout.rowTextInset)
      .padding(.top, first ? 4 : MenuLayout.sectionTopSpacing)
      .padding(.bottom, 2)
      .contentShape(Rectangle())
    }
    .buttonStyle(.layerRow)
    .disabled(!foldable)
    .accessibilityLabel(section.group.title + " group")
    .accessibilityValue(foldable ? (folded ? "Collapsed" : "Expanded") : "")
    .accessibilityAddTraits(.isHeader)
    .accessibilityIdentifier("chat-group-\(section.group.title.lowercased())")
  }

  private func showMoreButton(_ title: String, action: @escaping () -> Void) -> some View {
    Button {
      withAnimation(reduceMotion ? nil : .snappy(duration: 0.25), action)
    } label: {
      Text(title)
        .font(.callout).foregroundStyle(.secondary)
        .padding(.horizontal, MenuLayout.rowTextInset)
        .frame(maxWidth: .infinity, minHeight: MenuLayout.rowHeight, alignment: .leading)
        .contentShape(Rectangle())
    }
    .buttonStyle(.layerRow)
    .padding(.horizontal, MenuLayout.rowInset)
  }

  private func chatRow(_ entry: ChatMenuEntry, pinned: Bool = false) -> some View {
    let marker = chatPrefs.settings.unseenMarker
    let unseen = chatPrefs.seen.isUnseen(entry.session)
      && workbench.selection != PhoneWorkbench.Selection(host: entry.host.hostId, session: entry.session.sessionId)
    let togglePin = {
      withAnimation(reduceMotion ? nil : .snappy(duration: 0.25)) {
        chatPrefs.togglePin(entry.session.sessionId)
        if held.groups != nil { held.groups = liveGroups(now: .now) }
      }
    }
    return SidebarChat(
      workbench: workbench, entry: entry, pinned: pinned, unseen: unseen ? marker : nil, togglePin: togglePin
    ) {
      workbench.select(host: entry.host.hostId, session: entry.session.sessionId)
      show(.conversation)
    }
    .padding(.horizontal, MenuLayout.rowInset)
    .contextMenu {
      Button("Move to project", systemImage: "folder") { directory = .move([entry.projectRef]) }
      SessionActions(workbench: workbench, entry: entry)
      Button(pinned ? "Unpin" : "Pin to the top", systemImage: pinned ? "pin.fill" : "pin", action: togglePin)
    }
  }

  private var menuEntries: [ChatMenuEntry] {
    // The sidebar is a window, not the account directory. Pins and the selected chat remain
    // reachable even when older than the window; Show all opens the paged directory.
    let directory = workbench.hosts.directory
    let pinned = directory.pinned(chatPrefs.pins)
    var entries = chatPrefs.settings.earlierOrder == .activity
      ? directory.navigationEntries(limit: 200 + pinned.count, standaloneOnly: true) : sortedSidebarEntries
    var keys = Set(entries.map(\.key))
    for entry in pinned where keys.insert(entry.key).inserted { entries.append(entry) }
    if let selection = workbench.selection, let id = selection.session,
      let entry = directory.entry(ProjectSession(hostId: selection.host, sessionId: id)), keys.insert(entry.key).inserted {
      entries.append(entry)
    }
    return entries
  }

  /// Moves the stack to `layer`, as a swipe would.
  private func show(_ layer: Layer) {
    if layer == .conversation {
      detail = .conversation
      integrationsPath = NavigationPath()
      if let currentSession { chatPrefs.markSeen(currentSession) }
    }
    if horizontalSizeClass == .regular, layer == .chats { return }
    withAnimation(reduceMotion ? nil : .interpolatingSpring(duration: 0.42, bounce: 0.08)) { self.layer = layer }
  }

  private var boundAssistantEntry: ChatMenuEntry? {
    guard let ref = workbench.assistantSession, let host = workbench.hosts.host(ref.hostId),
      let session = workbench.session(ref.sessionId, on: ref.hostId) else { return nil }
    return ChatMenuEntry(host: host, session: session)
  }

  private var menuHeader: some View {
    HStack(spacing: 8) {
      Button {
        workbench.openAssistant()
        show(.conversation)
      } label: {
        HStack(spacing: 8) {
          OwnMascotView(loading: workbench.hosts.phase == .loading).frame(width: 34, height: 32)
          Text("Axo").font(.headline)
        }
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Ask Axo")
      .accessibilityAddTraits(workbench.isAssistant ? .isSelected : [])
      if let entry = boundAssistantEntry {
        AssistantSidebarMarker(workbench: workbench, entry: entry, seen: chatPrefs.seen)
      }
      Spacer()
      markAllRead
    }
    // Retiring the final unread marker must not shift the list under the pointer.
    .frame(minHeight: MenuLayout.controlSize)
    .padding(.horizontal, 18)
  }

  private func navRow(_ name: String, _ icon: String, count: Int = 0, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      HStack(spacing: 11) {
        Image(systemName: icon).foregroundStyle(.secondary).frame(width: 18)
        Text(name)
        Spacer()
        if count > 0 {
          Text("\(count)").font(.caption.weight(.medium)).padding(.horizontal, 7).padding(.vertical, 2)
            .background(.secondary.opacity(0.12), in: Capsule())
        }
      }.font(.callout).frame(minHeight: 37).padding(.horizontal, 10).contentShape(Rectangle())
    }.buttonStyle(.layerRow).padding(.horizontal, 10)
  }

  private var navigationRows: some View {
    Group {
      navRow("New chat", "square.and.pencil") { workbench.beginNewChat(); show(.conversation) }
        .keyboardShortcut("n", modifiers: .command)
      navRow("Search", "magnifyingglass") { showingSearch = true }
        .accessibilityLabel("Search chats").keyboardShortcut("k", modifiers: .command)
      navRow("Projects", "folder") { directory = .projects }
      navRow("Sessions", "list.bullet.rectangle") { directory = .sessions }
      RequestsBell(phone: workbench, open: { showingRequests = true }, showsLabel: true)
        .padding(.horizontal, 20)
      navRow("Integrations", "powerplug", action: openIntegrations)
    }
  }

  private var pinned: [AccountProject] {
    var result = workbench.projects.pinnedProjects
    if let selected = workbench.selectedProject, selected.pinned, !selected.archived,
       !result.contains(where: { $0.id == selected.id }) { result.append(selected) }
    return result
  }

  @ViewBuilder private var pinnedProjects: some View {
    if !pinned.isEmpty {
      if chatPrefs.settings.showsGroupTitles {
        Text("Pinned").font(.footnote.weight(.semibold)).foregroundStyle(.secondary)
          .padding(.leading, 20).padding(.top, 16).padding(.bottom, 3)
      }
      ForEach(pinned) { project in
        let summary = workbench.hosts.directory.summary(project.id)
        let needs = summary.waiting
        let busy = summary.working
        Button {
          guard workbench.canOpenCoordinator(project) else { directory = .project(project.id); return }
          workbench.openCoordinator(project)
          show(.conversation)
        } label: {
          HStack(spacing: 10) {
            ProjectIcon(project: project).frame(width: 18)
            Text(project.name).lineLimit(1)
            Spacer()
            SessionMarker(busy: busy > 0, needs: needs > 0, unread: chatPrefs.settings.unseenMarker.showsDot && summary.unread > 0)
            Text("\(needs > 0 ? needs : busy > 0 ? busy : summary.count)").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
          }
          .font(.callout).padding(.horizontal, 10).frame(minHeight: 35).contentShape(Rectangle())
          .background(workbench.selectedProject?.id == project.id ? Color.primary.opacity(0.07) : .clear, in: RoundedRectangle(cornerRadius: 9))
        }.buttonStyle(.layerRow).padding(.horizontal, 10)
        .contextMenu {
          Button("Sessions", systemImage: "list.bullet.rectangle") { directory = .project(project.id) }
          Button("Usage", systemImage: "chart.bar") { directory = .usage(project.id) }
          Button("Unpin", systemImage: "pin.fill") {
            workbench.updateProject(project) { $0.pinned = false }
          }
          ProjectArchiveButton(workbench: workbench, project: project)
        }
      }
    }
  }

  private var menuFooter: some View {
    let profile = workbench.hosts.signedIn?.profile
    let name = profile?.name ?? profile?.email ?? "Account"
    return HStack(spacing: 12) {
      Button { settings = .machines } label: {
        HStack(spacing: 10) {
          Text(name.prefix(1).uppercased()).font(.caption.bold()).foregroundStyle(.white)
            .frame(width: 28, height: 28).background(.teal, in: Circle())
          VStack(alignment: .leading, spacing: 1) {
            Text(name).font(.subheadline.weight(.medium))
            if let email = profile?.email, !email.isEmpty, email != name {
              Text(email).font(.caption).foregroundStyle(.secondary).truncationMode(.middle)
            }
          }.lineLimit(1)
          Spacer()
          Image(systemName: "desktopcomputer").foregroundStyle(.secondary)
        }.contentShape(Rectangle())
      }.frame(minHeight: 44).accessibilityLabel("Machines").accessibilityValue(name)
      Button { settings = .settings } label: {
        Image(systemName: "gearshape").frame(width: 40, height: 44)
      }.accessibilityLabel("Settings")
    }.buttonStyle(.plain).padding(.leading, 16).padding(.trailing, 10).padding(.vertical, 4)
  }
}

/// Observe live work in a tiny child, never invalidating the whole workbench on streamed tokens.
private struct DirectoryActivitySync: View {
  let workbench: PhoneWorkbench
  private struct Activity: Equatable { let ref: ProjectSession?; let working: Bool }
  var body: some View {
    let selection = workbench.selection
    let ref = selection.flatMap { selection in
      selection.session.map { ProjectSession(hostId: selection.host, sessionId: $0) }
    }
    let working = ref.map {
      workbench.current?.reference.hostId == $0.hostId && workbench.current?.isWorking(in: $0.sessionId) == true
    } ?? false
    Color.clear.frame(width: 0, height: 0).accessibilityHidden(true)
      .onChange(of: Activity(ref: ref, working: working), initial: true) { _, next in
        if let ref = next.ref { workbench.hosts.directory.setRunning(next.working, in: ref) }
      }
  }
}

private struct AssistantSidebarMarker: View {
  let workbench: PhoneWorkbench
  let entry: ChatMenuEntry
  let seen: ChatSeen
  var body: some View {
    let state = workbench.activity(of: entry)
    SessionMarker(busy: state.working, needs: state.needsAttention,
      unread: seen.isUnseen(entry.session), stopped: state.stopped)
  }
}

struct SessionMarker: View {
  let busy: Bool
  let needs: Bool
  let unread: Bool
  var stopped = false
  var body: some View {
    if busy {
      ProgressView().controlSize(.mini).tint(needs ? .red : unread ? .blue : .secondary)
        .accessibilityLabel(needs ? "Working, needs your attention" : unread ? "Working, new activity" : "Working")
    } else if stopped && !needs {
      Image(systemName: "exclamationmark.triangle").font(.caption).foregroundStyle(.secondary)
        .accessibilityLabel("Stopped")
    } else if needs || unread {
      Circle().fill(needs ? Color.red : .blue).frame(width: 8, height: 8)
        .accessibilityLabel(needs ? "Needs your attention" : "New activity")
    }
  }
}

/// Keep the pointer controls beside the navigation button so an archive tap
/// never also switches the open session. Touch uses the same actions on long press.
private struct SidebarChat: View {
  let workbench: PhoneWorkbench
  let entry: ChatMenuEntry
  let pinned: Bool
  let unseen: ChatUnseenMarker?
  let togglePin: () -> Void
  let select: () -> Void
  @Environment(\.sessionAction) private var perform
  @State private var hovering = false

  var body: some View {
    Button(action: select) {
      SessionRow(
        workbench: workbench,
        selection: PhoneWorkbench.Selection(host: entry.host.hostId, session: entry.session.sessionId),
        name: entry.session.displayName,
        entry: entry,
        lastActive: ChatMenu.activity(entry.session),
        hostLabel: workbench.hosts.metadata.count > 1 ? entry.host.label : nil,
        pinned: pinned, unseen: unseen, hovering: hovering)
        .contentShape(Rectangle())
    }
    .buttonStyle(.layerRow)
    .overlay(alignment: .trailing) {
      if hovering {
        HStack(spacing: 0) {
          Button(action: togglePin) {
            Image(systemName: pinned ? "pin.fill" : "pin").frame(width: 32, height: 34).contentShape(Rectangle())
          }.accessibilityLabel(pinned ? "Unpin" : "Pin to the top")
          Button {
            perform(.init(kind: .archive, entry: entry))
          } label: {
            Image(systemName: "archivebox").frame(width: 32, height: 34).contentShape(Rectangle())
          }
          .accessibilityLabel("Archive")
          .disabled(!workbench.canArchive(entry))
        }
        .buttonStyle(.plain).font(.subheadline).foregroundStyle(.secondary)
        .padding(.trailing, 4)
      }
    }
    .onHover { hovering = $0 }
  }
}

private struct SessionRow: View {
  let workbench: PhoneWorkbench
  let selection: PhoneWorkbench.Selection
  let name: String
  let entry: ChatMenuEntry
  /// When the chat was last active, shown as a short age in the recent list; nil in folders.
  var lastActive: Date?
  /// The Mac the chat is on, when there is more than one to tell apart.
  var hostLabel: String?
  var pinned = false
  /// How activity not yet seen shows, when there is some.
  var unseen: ChatUnseenMarker?
  let hovering: Bool

  // Read here, in the row's own body, so the row redraws when the open chat changes: a lazy
  // stack does not re-run its rows for a change only the menu's body saw.
  private var isSelected: Bool { workbench.selection == selection }
  var body: some View {
    HStack(spacing: 8) {
      SessionIcon(session: entry.session)
      Text(name)
        .font(.callout.weight(unseen?.showsBold == true ? .semibold : .regular))
        .lineLimit(1)
        .layoutPriority(1)
      Spacer(minLength: 0)
      let activity = workbench.activity(of: entry)
      HStack(spacing: 8) {
        if hovering {
          Color.clear.frame(width: 62)
        } else {
          SessionElapsedTime(session: entry.session, fallback: lastActive)
          SessionMarker(busy: activity.working, needs: activity.needsAttention, unread: unseen?.showsDot == true, stopped: activity.stopped)
        }
      }.frame(height: 18)
    }
      .padding(.horizontal, MenuLayout.rowTextInset)
      .frame(maxWidth: .infinity, alignment: .leading)
      .frame(minHeight: MenuLayout.rowHeight)
      .background {
        if isSelected {
          // A tint of the text colour, so it shows on the light menu as well as the dark one.
          RoundedRectangle(cornerRadius: 10, style: .continuous)
            .fill(Color.primary.opacity(0.08))
            .padding(.vertical, MenuLayout.selectedRowVerticalInset)
        }
      }
      .accessibilityElement(children: .ignore)
      .accessibilityLabel(name)
      .accessibilityValue(spokenValue)
      .accessibilityAddTraits(isSelected ? .isSelected : [])
  }

  private var spokenValue: String {
    let age = lastActive.map { $0.formatted(.relative(presentation: .named)) }
    let host = hostLabel.map { "on \($0)" }
    let activity = workbench.activity(of: entry)
    let duration = SessionStatusDuration.since(entry.session).map {
      SessionStatusDuration.description(since: $0, now: .now, working: activity.working)
    }
    return [isSelected ? "Selected" : "", pinned ? "Pinned" : "", unseen != nil ? "Unseen" : "", host ?? "", duration ?? "",
            activity.working ? "Working" : "", activity.needsAttention ? "Needs your attention" : "",
            activity.stopped ? "Stopped" : "", entry.session.purpose.map { "Purpose: \($0)" } ?? "",
            entry.session.statusText.map { "Progress: \($0)" } ?? "", age ?? ""].filter { !$0.isEmpty }.joined(separator: ", ")
  }
}

extension ClientID {
  /// This install's client id: made once and kept, so a reconnect replaces this phone's socket
  /// instead of adding one.
  static func installed(_ defaults: UserDefaults = .standard) -> ClientID {
    let key = "axo.clientId"
    if let stored = defaults.string(forKey: key).flatMap(ClientID.init(rawValue:)) { return stored }
    let made = ClientID.random()
    defaults.set(made.rawValue, forKey: key)
    return made
  }
}

#if DEBUG && targetEnvironment(simulator)
  private struct PreviewPairing: SignedInAccountLoading, HostPairingIssuing {
    func createHostPairing() async throws -> HostPairing {
      HostPairing(code: HostPairingCode(parsing: "7KQ2-M4XD")!, expiresAt: Date() + 600)
    }
    func signedInAccount() async -> SignedInAccount? { PreviewFixture.account }
  }

  /// Answers just enough of the account's socket for the app to run: it lists the sample Macs,
  /// opens their chats, takes key presses, and refuses prompts to a
  /// chat whose agent is idle (there is no agent behind it). A chat listed as working takes them,
  /// queued in its log, as a busy Pi does (RFD0033); every chat lists its Pi's commands and
  /// models, switches them, and restarts.
  private struct PreviewTransport: AxoTransport {
    func connect() async throws -> any AxoMessageChannel { PreviewChannel() }
  }

  private final class PreviewChannel: AxoMessageChannel, @unchecked Sendable {
    let messages: AsyncStream<Data>
    private let sink: AsyncStream<Data>.Continuation
    private let lock = NSLock()
    /// Each chat's last cursor, for the records written here.
    private var cursors: [String: Int] = [:]
    private var followUps: [String: PreviewQueue] = [:]

    init() { (messages, sink) = AsyncStream.makeStream() }

    /// A prompt to a working chat, written to its log as queued.
    private func queue(_ params: [String: Any]?) -> Bool {
      if lock.withLock({ previewProjects.acceptsPrompt(params) }) { return true }
      // The first chat is the one listed as working.
      guard let params, let session = params["sessionId"] as? String, let id = SessionID(rawValue: session),
        PreviewFixture.number(of: id) == 1
      else { return false }
      let data: [String: Any] = [
        "commandId": params["commandId"] ?? "", "delivery": params["delivery"] ?? "followUp", "text": params["text"] ?? "",
        "attachments": [],
      ]
      let cursor = lock.withLock {
        let next = (cursors[session] ?? PreviewFixture.records(for: id).count) + 1
        cursors[session] = next
        return next
      }
      let entry: [String: Any] = ["type": "custom", "id": "q\(cursor)", "customType": "axo.command.queued", "data": data]
      let line = String(data: try! JSONSerialization.data(withJSONObject: entry), encoding: .utf8)!
      let record: [String: Any] = [
        "cursor": cursor, "id": "q\(cursor)", "format": "pi/3", "line": line, "hash": "sha256:" + String(repeating: "0", count: 64),
      ]
      notify("axo.client.session.records", ["sessionId": session, "epoch": 1, "records": [record], "cursor": cursor])
      return true
    }

    /// Lists a chat again, going away and coming back, as a restart does.
    private func restart(_ params: [String: Any]?) {
      guard let session = params?["sessionId"] as? String, let number = SessionID(rawValue: session).flatMap(PreviewFixture.number(of:))
      else { return }
      Task { [weak self] in
        for (pause, status) in [(0.6, "unavailable"), (1.2, "starting"), (1.5, "ready")] {
          try? await Task.sleep(for: .seconds(pause))
          guard let self, let listed = PreviewFixture.session(number, status: status) else { return }
          let json = #"{"hostId":"\#(listed.host.uuidString.lowercased())","sessions":[\#(listed.json)]}"#
          self.sink.yield(Data(#"{"jsonrpc":"2.0","method":"axo.client.sessions","params":\#(json)}"#.utf8))
        }
      }
    }

    private var previewProjects = PreviewProjects()
    private var previewBranches = PreviewBranches()
    private var agentChecks = 0

    private func notify(_ method: String, _ params: [String: Any]) {
      let notice: [String: Any] = ["jsonrpc": "2.0", "method": method, "params": params]
      sink.yield(try! JSONSerialization.data(withJSONObject: notice))
    }

    func send(_ message: Data) async throws {
      guard let request = try? JSONSerialization.jsonObject(with: message) as? [String: Any],
        let id = request["id"] as? Int, let method = request["method"] as? String
      else { return }
      let params = request["params"] as? [String: Any]
      let result: String? =
        switch method {
        case "axo.client.hello", "axo.client.refresh": PreviewFixture.listing
        case "axo.client.host.rename":
          // The name as asked for; an empty one goes back to the Mac's own.
          (params?["name"] as? String).map { name in
            let label = name.isEmpty ? "Mac-Studio.local" : name
            return String(data: try! JSONSerialization.data(withJSONObject: ["label": label]), encoding: .utf8)!
          }
        case "axo.client.session.open":
          (params?["sessionId"] as? String).flatMap(SessionID.init(rawValue:)).map { id in
            PreviewHistory.shared.opened(id) ?? lock.withLock { previewBranches.opened(id) } ?? PreviewFixture.opened(id)
          }
        case "axo.client.session.older":
          await PreviewHistory.shared.older(params)
        case "axo.client.projects.v4":
          lock.withLock { previewProjects.respond(params ?? [:]) }
        case "axo.client.projects.usage":
          lock.withLock { previewProjects.usage(params ?? [:]) }
        case "axo.client.branches":
          lock.withLock { previewBranches.respond(params ?? [:]) }
        case "axo.elicitation.resolve":
          {
            guard let host = params?["hostId"], let question = params?["elicitationId"],
              let action = params?["action"] else { return nil }
            notify("axo.elicitation.resolved", ["hostId": host, "id": question, "action": action])
            return #"{"resolved":true}"#
          }()
        case "axo.client.queue":
          lock.withLock {
            guard let params, let id = params["sessionId"] as? String else { return nil }
            return followUps[id, default: PreviewQueue()].respond(params)
          }
        case "axo.client.command":
          switch params?["method"] as? String {
          case "axo.remote.session.create":
            lock.withLock { previewProjects.createSession(params?["params"] as? [String: Any]) }
          case "axo.remote.session.key": #"{"accepted":true}"#
          case "axo.remote.session.stop": #"{"stopped":true}"#
          case "axo.remote.session.prompt": queue(params?["params"] as? [String: Any]) ? #"{"accepted":true}"# : nil
          case "axo.remote.session.commands": PreviewFixture.commands
          case "axo.remote.agents.list":
            {
              let failures = min(5, max(0, Int(ProcessInfo.processInfo.environment["AXO_MOBILE_PREVIEW_AGENT_FAILURES"] ?? "") ?? 0))
              let attempt = lock.withLock { agentChecks += 1; return agentChecks }
              return attempt <= failures ? nil : "{\"agents\":[\"pi\",\"codex\"]}"
            }()
          case "axo.remote.agents.models", "axo.remote.session.models": PreviewFixture.models
          case "axo.remote.session.model.set": #"{"saved":true}"#
          case "axo.remote.session.restart":
            { restart(params?["params"] as? [String: Any]); return #"{"restarted":true}"# }()
          default: nil
          }
        default: nil
        }
      let reply = result.map { #"{"jsonrpc":"2.0","id":\#(id),"result":\#($0)}"# }
        ?? #"{"jsonrpc":"2.0","id":\#(id),"error":{"code":-32004,"message":"Resource not found"}}"#
      sink.yield(Data(reply.utf8))
    }

    func close() { sink.finish() }
  }
#endif

#if DEBUG && targetEnvironment(simulator)
  extension WorkbenchView {
    /// Thirty long replies, ten a second, into the chat on screen.
    fileprivate func playFlood() {
      guard let current = workbench.current, let id = current.selectedSessionID else { return }
      Task {
        for event in PreviewFixture.floodEvents(replies: 30) {
          current.playForPreview([event], in: id)
          try? await Task.sleep(for: .milliseconds(100))
        }
      }
    }
  }
#endif
