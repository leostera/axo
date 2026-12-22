import AxoClient
import AxoMobileModel
import AxoProtocol
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// The same persistent editor stays above one toolbar, whether empty or focused. Its
/// Host, Agent, Model and Thinking controls sit between + and voice/Send. The words stay on top
/// in a rounded card, with + on the left
/// (the camera, photos, files and plugins, in a menu above it) and voice and Send on the right. It
/// grows with the words. It stays closed, saying why in its placeholder, when there is nobody to
/// send to. Once a message runs past a few lines it can be opened full screen. Return starts a new
/// line. Hold Send to steer, queue a follow-up, or change the default while the agent works.
/// With `voice`, a message can be said instead of typed: while listening the box becomes the
/// listening bar. With `pi`, the bar names the model the chat's Pi runs, and a `/` starting the
/// box lists its commands (RFD0033).
struct ChatComposer: View {
  @Binding var draft: String
  let placeholder: String
  let canSend: Bool
  /// Words or files to send, and no file still uploading.
  var ready = true
  var files: [PhoneWorkbench.DraftAttachment] = []
  var attach: ([PhoneWorkbench.ImportedFile]) -> Void = { _ in }
  var detach: (UUID) -> Void = { _ in }
  var retryAttachment: (UUID) -> Void = { _ in }
  let voice: VoicePrompt?
  var voiceDestination: PhoneWorkbench.Selection?
  /// Settings › Integrations, from the + menu. The closure name stays for the callers that already pass it.
  var showApps: (() -> Void)?
  /// Destination selectors share the bottom toolbar; nil only for isolated previews.
  var phone: PhoneWorkbench?
  var agent: CodingAgent?
  @Environment(\.horizontalSizeClass) private var sizeClass
  /// The chat's Pi: its model, and its commands.
  var pi: ComposerPi?
  let send: (PromptDelivery) -> Void

  @State private var editorHeight: CGFloat = 0
  @State private var editorFocused = false
  @State private var focusRequest = 0
  @State private var requestedCaret: Int?
  @State private var selection: NSRange?
  @State private var skillCatalog: [PiCommand]?
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var showingExpandedEditor = false
  @State private var pickedPhotos: [PhotosPickerItem] = []
  @State private var showingPhotos = false
  @State private var showingFiles = false
  @State private var showingCamera = false
  @State private var showingAddMenu = false
  @State private var showingModels = false
  @State private var showingThinking = false
  @State private var showingDeliveries = false
  /// Send was held: the lift that ends the hold sends nothing.
  @State private var heldSend = false

  private var hasDraft: Bool { !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !files.isEmpty }
  /// About three lines: long enough to want the whole screen to read and edit it.
  private var isLong: Bool { editorHeight >= 66 }

  /// Keep content and menu anchors open; collapsing is only for an empty, unfocused island.
  private var isExpanded: Bool {
    phone != nil || editorFocused || !draft.isEmpty || !files.isEmpty || showsVoiceStatus
      || showingExpandedEditor || showingAddMenu || showingModels || showingDeliveries
      || showingPhotos || showingFiles || showingCamera
  }

  private var isListening: Bool {
    guard let voice else { return false }
    return voice.isListening || voice.state == .finishing
  }

  private var showsVoiceStatus: Bool {
    switch voice?.state {
    case .preparing, .failed: true
    default: false
    }
  }

  var body: some View {
    let _ = RenderCount.note("Composer")
    VStack(spacing: 10) {
      if let voice { VoiceStatusCard(voice: voice) }
      if !files.isEmpty { AttachmentStrip(files: files, detach: detach, retry: retryAttachment) }
      if let phone, let session = phone.selection?.session, skillPicker == nil, slashQuery == nil {
        QueuedMessages(queue: phone.followUps, accepted: phone.current?.chat(session).feed.queuedPrompts ?? [],
          preferences: phone.composer, enabled: phone.link == .connected && !phone.isSending)
          .id(phone.selection)
      }
      if let picker = skillPicker {
        SlashCommandList(commands: skillCatalog, query: picker.token.query, skills: true) { command in
          guard picker == skillPicker, let phone, let destination = phone.selection else { return }
          let name = SkillMentions.skillName(command)
          let result = picker.token.inserting(name, in: draft)
          draft = result.text
          phone.composer.choose(name, for: destination, text: result.text)
          requestedCaret = result.caret
          selection = nil
          focusRequest += 1
        }
      } else if let pi, let query = slashQuery {
        SlashCommandList(commands: pi.commands, query: query) { command in draft = SlashCommands.inserting(command) }
          .transition(.opacity.combined(with: .move(edge: .bottom)))
      }
      if let phone, let destination = phone.selection, let name = phone.composer.skill(for: destination),
        destination.session == nil ? phone.newChatAgent == .pi : agent == nil || agent == .pi
      {
        Button {
          phone.composer.choose(nil, for: destination, text: draft)
          requestedCaret = nil
          focusRequest += 1
        } label: {
          HStack(spacing: 5) {
            Image(systemName: "cube")
            Text("$" + name).lineLimit(1)
            Image(systemName: "xmark").font(.caption2)
          }
          .font(.footnote.weight(.medium)).padding(.horizontal, 10).padding(.vertical, 7)
          .background(.regularMaterial, in: Capsule())
        }
        .accessibilityLabel("Remove $\(name) and keep the text")
        .accessibilityIdentifier("selected-skill")
        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 18)
      }
      VStack(spacing: -12) {
        if let phone, phone.showsNewSessionShelf { NewSessionShelfView(phone: phone, voice: voice) }
        if let voice, isListening {
          VStack(alignment: .leading, spacing: 8) {
            if let phone, phone.isDrafting {
              AgentPicker(phone: phone, voice: voice, currentAgent: agent)
                .padding(.horizontal, 18)
            }
            VoiceListeningBar(voice: voice, canSend: canSend)
          }
        } else {
          box
        }
      }
    }
    .animation(.spring(response: 0.32, dampingFraction: 0.86), value: isListening)
    .animation(.spring(response: 0.32, dampingFraction: 0.86), value: showsVoiceStatus)
    .animation(.snappy(duration: 0.2), value: slashQuery != nil)
    // The list is read from the chat's Pi each time it opens.
    .task(id: slashQuery != nil) {
      if slashQuery != nil { await pi?.loadCommands() }
    }
    .task(id: skillPicker?.source) {
      skillCatalog = nil
      guard let source = skillPicker?.source, let host = phone?.current else { return }
      let commands = await host.loadCommands(in: source)
      if !Task.isCancelled, phone?.current === host { skillCatalog = commands ?? [] }
    }
  }

  private struct SkillPicker: Equatable {
    let token: SkillMentions.Token
    let source: SessionID
  }

  private var skillPicker: SkillPicker? {
    guard canSend, let selection, let token = SkillMentions.query(in: draft, selection: selection),
      let source = phone?.skillSource else { return nil }
    return SkillPicker(token: token, source: source)
  }

  /// What follows a `/` starting the box, while a command's name is typed.
  private var slashQuery: String? { canSend && pi?.supportsCommands == true ? SlashCommands.query(in: draft) : nil }

  private var box: some View {
    ComposerIslandLayout(expanded: isExpanded) {
      addButton
      // One persistent UIKit editor: changing the layout must not replace focus or marked text.
      ComposerTextView(text: $draft, placeholder: placeholder, enabled: true,
        focusChanged: focusChanged, focusRequest: focusRequest,
        selectionChanged: { selection = $0 }, requestedCaret: requestedCaret) { items in
          attach(AttachmentImport.pasted(items))
        }
        .padding(.horizontal, 6).padding(.top, 4).padding(.bottom, 2)
        .frame(minHeight: 30)
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { editorHeight = $0 }
      HStack(spacing: 8) {
        Spacer(minLength: 0)
        HStack(spacing: 4) {
          if let phone, phone.isDrafting || sizeClass == .regular {
            if !phone.showsNewSessionShelf { HostPicker(phone: phone, voice: voice).layoutPriority(1) }
            AgentPicker(phone: phone, voice: voice, currentAgent: agent).layoutPriority(1)
          }
          if let pi {
            modelButton(pi, label: DraftModelChoice.modelName(pi.runtime?.model, in: pi.models)
              ?? (pi.useDefault != nil ? (pi.cloud ? "Cloud default" : "Host default") : "Model"))
            thinkingButton(pi).layoutPriority(1)
          }
        }
        if isExpanded, isLong { expandButton }
        if let voice { VoiceButton(voice: voice, enabled: canSend, destination: voiceDestination) }
        sendButton
      }
    }
    .composerCard(compact: !isExpanded)
    .onAppear { if phone?.composer.editorFocused == true { focusRequest += 1 } }
    // Empty card space starts typing; buttons inside the card keep their own taps.
    .contentShape(RoundedRectangle(cornerRadius: 28, style: .continuous))
    .onTapGesture { requestedCaret = nil; focusRequest += 1 }
    .background {
      GeometryReader { proxy in
        Color.clear.preference(key: ComposerBounds.self, value: [proxy.frame(in: .global)])
      }
    }
    .animation(reduceMotion ? nil : .spring(response: 0.3, dampingFraction: 0.88), value: isExpanded)
    .fullScreenCover(isPresented: $showingExpandedEditor) {
      ExpandedComposerEditor(draft: $draft, placeholder: placeholder)
    }
    .photosPicker(isPresented: $showingPhotos, selection: $pickedPhotos, maxSelectionCount: Attachment.maxPerPrompt, matching: .any(of: [.images, .videos]))
    .onChange(of: pickedPhotos) { _, items in
      guard !items.isEmpty else { return }
      pickedPhotos = []
      Task { attach(await AttachmentImport.photos(items)) }
    }
    .fileImporter(isPresented: $showingFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
      guard case .success(let urls) = result else { return }
      Task { attach(await AttachmentImport.files(urls)) }
    }
    .fullScreenCover(isPresented: $showingCamera) {
      CameraPicker { image in attach([AttachmentImport.camera(image)]) }
        .ignoresSafeArea()
    }
  }

  private func focusChanged(_ focused: Bool) {
    editorFocused = focused
    // A disappearing provisional editor must not cancel the new session editor's focus.
    if let phone, phone.selection == voiceDestination { phone.composer.editorFocused = focused }
  }

  /// What can go with a message, in a frosted menu above the +.
  private var addButton: some View {
    Button { showingAddMenu = true } label: {
      Image(systemName: "plus").font(.system(size: 19, weight: .regular))
        .foregroundStyle(canSend ? Color.primary : Color.secondary)
        .frame(width: ComposerMetrics.control, height: ComposerMetrics.control)
        .contentShape(Circle())
    }
    .buttonStyle(.plain)
    .disabled(!canSend)
    .accessibilityLabel("Add photos, videos, files and more")
    .accessibilityIdentifier("attach")
    .popover(isPresented: $showingAddMenu, attachmentAnchor: .point(.top), arrowEdge: .bottom) {
      AddMenu(
        camera: UIImagePickerController.isSourceTypeAvailable(.camera),
        plugins: showApps != nil
      ) { choice in
        showingAddMenu = false
        // The menu goes first; a sheet asked for while it is still leaving would not show.
        Task { @MainActor in
          try? await Task.sleep(for: .milliseconds(350))
          switch choice {
          case .camera: showingCamera = true
          case .photos: showingPhotos = true
          case .files: showingFiles = true
          case .plugins: showApps?()
          }
        }
      }
      .presentationCompactAdaptation(.popover)
    }
  }

  private var expandButton: some View {
    Button { showingExpandedEditor = true } label: {
      Image(systemName: "arrow.up.left.and.arrow.down.right")
        .font(.system(size: 15, weight: .medium))
        .foregroundStyle(.secondary)
        .frame(width: ComposerMetrics.control, height: ComposerMetrics.control)
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Expand message editor")
  }

  /// "Opus 4.1 · High", dimmed: what the chat's Pi runs. Tapping it picks another.
  private func modelButton(_ pi: ComposerPi, label: String) -> some View {
    Button { showingModels = true } label: {
      Text(label)
        .font(.caption)
        .foregroundStyle(.secondary)
        .lineLimit(1)
        .composerLabelWidth(100)
        .padding(.horizontal, 8)
        .composerPill()
        .contentShape(Rectangle())
    }
    .buttonStyle(.layerRow)
    .disabled(!canSend)
    .accessibilityLabel("Model: \(label)")
    .accessibilityIdentifier("model-picker")
    .popover(isPresented: $showingModels, attachmentAnchor: .point(.top), arrowEdge: .bottom) {
      ModelMenu(pi: pi, thinkingOnly: false) { showingModels = false }
        .presentationCompactAdaptation(.popover)
    }
  }

  private func thinkingButton(_ pi: ComposerPi) -> some View {
    let label = pi.runtime?.thinkingLevel?.title ?? "Thinking"
    return Button { showingThinking = true } label: {
      Group {
        if sizeClass == .compact, phone?.isDrafting == true {
          Image(systemName: "brain")
        } else {
          Text(label).lineLimit(1)
        }
      }
      .font(.caption).foregroundStyle(.secondary)
      .padding(.horizontal, 9)
      .composerPill()
      .contentShape(Rectangle())
    }
    .buttonStyle(.layerRow)
    .disabled(!canSend)
    .accessibilityLabel("Thinking: \(label)")
    .accessibilityIdentifier("thinking-picker")
    .popover(isPresented: $showingThinking, attachmentAnchor: .point(.top), arrowEdge: .bottom) {
      ModelMenu(pi: pi, thinkingOnly: true) { showingThinking = false }
        .presentationCompactAdaptation(.popover)
    }
  }

  /// Our circle in a plain button, not a system menu (which iOS 26 dresses in its own glass, and
  /// whose hold the card around it may never pass on). Holding for 0.4 s opens delivery options.
  private var sendButton: some View {
    let enabled = canSend && hasDraft && ready
    let delivery = phone?.defaultDelivery ?? .interrupt
    return Button {
      // The finger lifting after a hold is not a tap.
      if heldSend {
        heldSend = false
        return
      }
      send(delivery)
    } label: {
      Image(systemName: delivery == .followUp ? "text.append" : "arrow.up").font(.system(size: 17, weight: .semibold))
        .foregroundStyle(enabled ? ChatColors.background : Color.secondary)
        .frame(width: ComposerMetrics.control, height: ComposerMetrics.control)
        // The label's colour as itself: `Color.primary` over the card's material is drawn vibrant,
        // a see-through grey rather than the solid circle it is meant to be.
        .background(enabled ? Color(uiColor: .label) : ChatColors.disabledControl, in: Circle())
        .contentShape(Circle())
    }
    .buttonStyle(.plain)
    .simultaneousGesture(
      LongPressGesture(minimumDuration: 0.4).onEnded { _ in
        heldSend = true
        showingDeliveries = true
      })
    .disabled(!enabled)
    .accessibilityLabel("Send")
    .accessibilityHint(delivery == .followUp ? "Queues after the current reply. Hold for other options." : "Hold to steer or follow up instead")
    .accessibilityAction(named: "Steer") { send(.steer) }
    .accessibilityAction(named: "Follow up") { send(.followUp) }
    .accessibilityIdentifier("send-message")
    .popover(isPresented: $showingDeliveries, attachmentAnchor: .point(.top), arrowEdge: .bottom) {
      DeliveryMenu(preferences: phone?.composer, delivery: delivery) { delivery in
        showingDeliveries = false
        send(delivery)
      }
      .presentationCompactAdaptation(.popover)
    }
    // A hold whose lift never reached the button leaves nothing to swallow the next tap.
    .onChange(of: showingDeliveries) { _, showing in if !showing { heldSend = false } }
  }
}

/// What holding Send offers: a message that doesn't interrupt the agent.
private struct DeliveryMenu: View {
  let preferences: MobileComposer?
  let delivery: PromptDelivery
  let pick: (PromptDelivery) -> Void
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      row(.steer, "Steer", "At the agent's next step", "arrow.turn.down.right")
      if delivery == .followUp {
        row(.interrupt, "Send now", "Interrupt the current reply", "arrow.up")
      } else {
        row(.followUp, "Follow up", "After the current reply", "text.append")
      }
      if let preferences {
        Divider()
        Button {
          preferences.queueWhenBusy.toggle()
          dismiss()
        } label: {
          Label(preferences.queueWhenBusy ? "Turn off queuing" : "Queue when busy", systemImage: "text.append")
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .padding(.horizontal, 14)
        }
        .accessibilityIdentifier("toggle-queuing")
      }
    }
    .padding(8)
    .frame(width: 260)
    .presentationBackground(.thinMaterial)
  }

  private func row(_ delivery: PromptDelivery, _ title: String, _ detail: String, _ icon: String) -> some View {
    Button { pick(delivery) } label: {
      HStack(spacing: 14) {
        Image(systemName: icon)
          .font(.system(size: 17, weight: .regular))
          .frame(width: 40, height: 40)
          .background(Color.primary.opacity(0.08), in: Circle())
        VStack(alignment: .leading, spacing: 1) {
          Text(title).font(.body)
          Text(detail).font(.footnote).foregroundStyle(.secondary)
        }
        Spacer(minLength: 0)
      }
      .padding(.horizontal, 8).padding(.vertical, 5)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityElement(children: .combine)
    .accessibilityIdentifier("send-\(delivery.rawValue)")
  }
}

/// What the message box shows of, and changes in, the chat's Pi (RFD0033).
struct ComposerPi {
  /// The model and thinking level, as the chat's listing says or as just picked.
  let runtime: PiRuntime?
  /// As last read; nil until they are.
  let models: [PiModel]?
  let commands: [PiCommand]?
  let loadModels: () async -> Void
  let loadCommands: () async -> Void
  let choose: (PiModel) -> Void
  let chooseLevel: (ThinkingLevel) -> Void
  var useDefault: (() -> Void)? = nil
  var modelsFailure: String? = nil
  var catalogOnly = false
  var supportsCommands = true
  var cloud = false
}

/// The chat's Pi's commands that match what follows the `/`, over the box. Tapping one puts it in
/// the box, ready for arguments.
private struct SlashCommandList: View {
  let commands: [PiCommand]?
  let query: String
  var skills = false
  let pick: (PiCommand) -> Void
  @State private var contentHeight: CGFloat = 224

  var body: some View {
    let shown = skills ? SkillMentions.matching(commands ?? [], query: query) : SlashCommands.matching(commands ?? [], query: query)
    Group {
      if commands == nil {
        HStack(spacing: 8) {
          ProgressView()
          Text(skills ? "Reading the skills…" : "Reading the commands…").foregroundStyle(.secondary)
        }
        .font(.callout)
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
      } else if shown.isEmpty {
        Text(skills ? "No skill matches $\(query)" : query.isEmpty ? "This chat's Pi has no commands" : "No command matches /\(query)")
          .font(.callout).foregroundStyle(.secondary)
          .padding(14)
          .frame(maxWidth: .infinity, alignment: .leading)
      } else {
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(shown) { command in
              Button { pick(command) } label: {
                HStack(alignment: .firstTextBaseline, spacing: 12) {
                  Text(skills ? "$" + SkillMentions.skillName(command) : "/\(command.name)").font(.subheadline.weight(.semibold).monospaced())
                    .lineLimit(1).truncationMode(.middle)
                    .frame(maxWidth: .infinity, alignment: .leading)
                  Text(command.description).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.horizontal, 12).padding(.vertical, 6)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
              .accessibilityElement(children: .combine)
              .accessibilityIdentifier(skills ? "skill-" + SkillMentions.skillName(command) : "slash-\(command.name)")
            }
          }
          .onGeometryChange(for: CGFloat.self) { min(224, $0.size.height) } action: { contentHeight = $0 }
        }
        .scrollIndicators(.visible)
        .frame(height: contentHeight)
      }
    }
    .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).stroke(Color.primary.opacity(0.08), lineWidth: 0.5))
    .padding(.horizontal, 12)
    .accessibilityIdentifier(skills ? "skills" : "slash-commands")
  }
}

/// The models the chat's Pi has credentials for, by provider, then the thinking levels the
/// current one supports. Read from the Pi each time it opens.
private struct ModelMenu: View {
  let pi: ComposerPi
  let thinkingOnly: Bool
  let done: () -> Void

  @State private var query = ""
  private var current: PiModel? { pi.models?.first { $0.isModel(pi.runtime?.model) } }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if !thinkingOnly {
        HStack(spacing: 7) {
          Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
          TextField("Search model or provider", text: $query)
            .autocorrectionDisabled().textInputAutocapitalization(.never)
            .accessibilityIdentifier("model-search")
          if !query.isEmpty {
            Button { query = "" } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary) }
              .accessibilityLabel("Clear model search")
          }
        }
        .font(.subheadline).padding(10)
        .background(.quaternary, in: RoundedRectangle(cornerRadius: 11)).padding(10)
        Divider()
      }
      ScrollView {
        VStack(alignment: .leading, spacing: 2) {
          if !thinkingOnly, query.isEmpty, let useDefault = pi.useDefault {
            row(pi.cloud ? "Use cloud default" : "Use host default", chosen: pi.runtime == nil, id: "model-host-default") {
              useDefault()
              done()
            }
          }
          if let failure = pi.modelsFailure {
            Text(failure).font(.footnote).foregroundStyle(.secondary).padding(10)
            Button("Retry") { Task { await pi.loadModels() } }
              .padding(10).accessibilityIdentifier("model-retry")
          }
          if pi.catalogOnly {
            Text("Claude Code’s advertised models. Choose the model in Claude Code.")
              .font(.footnote).foregroundStyle(.secondary).padding(10)
          }
          if let models = pi.models {
            if !thinkingOnly {
              let matches = MobileComposer.matchingModels(DraftModelChoice.ordered(models, cloud: pi.cloud), query: query)
              if pi.cloud, !models.contains(where: { !DraftModelChoice.isAuto($0) }) {
                Text("Connect a provider in Settings → Providers to use Auto.")
                  .font(.footnote).foregroundStyle(.secondary).padding(10)
              }
              if matches.isEmpty, pi.modelsFailure == nil {
                Text(models.isEmpty ? "No models available." : "No matching models.")
                  .font(.footnote).foregroundStyle(.secondary).padding(10)
              }
              ForEach(Self.providers(matches), id: \.provider) { group in
                header(group.models.first.map(DraftModelChoice.providerLabel) ?? DraftModelChoice.providerName(group.provider))
                ForEach(group.models, id: \.self) { model in
                  if pi.catalogOnly {
                    Text(model.name).font(.body).padding(10)
                  } else {
                    row(DraftModelChoice.isAuto(model) ? "Auto" : model.name,
                      detail: DraftModelChoice.isAuto(model) ? "Primary, then your fallback order" : model.id == model.name ? nil : model.id,
                      chosen: model.isModel(pi.runtime?.model), id: "model-\(DraftModelChoice.identity(model))") {
                      pi.choose(model)
                      done()
                    }
                  }
                }
              }
            }
            if thinkingOnly, let levels = current?.thinkingLevels, !levels.isEmpty {
              header("Thinking")
              ForEach(levels, id: \.self) { level in
                row(level.title, chosen: pi.runtime?.thinkingLevel == level, id: "thinking-\(level.rawValue)") {
                  pi.chooseLevel(level)
                  done()
                }
              }
            } else if thinkingOnly && !pi.catalogOnly {
              Text("No thinking options advertised for this model.")
                .font(.footnote).foregroundStyle(.secondary).padding(10)
            }
          } else if pi.modelsFailure == nil {
            HStack(spacing: 8) {
              ProgressView()
              Text("Reading the models…").foregroundStyle(.secondary)
            }
            .padding(12)
          }
        }
        .padding(8)
      }
      .scrollDismissesKeyboard(.interactively)
    }
    .frame(width: thinkingOnly ? 240 : 290)
    .frame(maxHeight: 420)
    .fixedSize(horizontal: false, vertical: true)
    .presentationBackground(.thinMaterial)
    .task { await pi.loadModels() }
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier(thinkingOnly ? "thinking-menu" : "model-menu")
  }

  private func header(_ title: String) -> some View {
    Text(title)
      .font(.footnote.weight(.semibold)).foregroundStyle(.secondary)
      .padding(.horizontal, 10).padding(.top, 10).padding(.bottom, 2)
      .accessibilityAddTraits(.isHeader)
  }

  private func row(_ title: String, detail: String? = nil, chosen: Bool, id: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      HStack {
        VStack(alignment: .leading, spacing: 2) {
          Text(title).font(.body)
          if let detail {
            Text(detail).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
          }
        }
        Spacer(minLength: 8)
        if chosen { Image(systemName: "checkmark").font(.body.weight(.semibold)) }
      }
      .padding(.horizontal, 10).padding(.vertical, 8)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityAddTraits(chosen ? .isSelected : [])
    .accessibilityIdentifier(id)
  }

  /// Providers in the order Pi lists their first model.
  static func providers(_ models: [PiModel]) -> [(provider: String, models: [PiModel])] {
    var order: [String] = []
    var byProvider: [String: [PiModel]] = [:]
    for model in models {
      if byProvider[model.provider] == nil { order.append(model.provider) }
      byProvider[model.provider, default: []].append(model)
    }
    return order.map { ($0, byProvider[$0] ?? []) }
  }

}

/// The composer's measurements, shared by the text box and the voice bar that takes its place:
/// slim, a little room above and below one line of text, round ends.
enum ComposerMetrics {
  /// A button's circle, and the box's height for one line.
  static let control: CGFloat = 36
  /// Between the box's edge and the buttons in it.
  static let edge: CGFloat = 5
  /// Above and below the text, inside the button's height.
  static let textInset: CGFloat = 8
  static var cornerRadius: CGFloat { control / 2 + edge }
}

/// What the + menu offers.
enum AddChoice: CaseIterable {
  case camera, photos, files, plugins
}

/// The + menu: big rows, each an icon in a round well and a label, on frosted glass.
private struct AddMenu: View {
  let camera: Bool
  let plugins: Bool
  let pick: (AddChoice) -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      if camera { row(.camera, "Camera", "camera") }
      row(.photos, "Photos", "photo")
      row(.files, "Files", "folder")
      if plugins { row(.plugins, "Integrations", "powerplug") }
    }
    .padding(8)
    .frame(width: 240)
    .presentationBackground(.thinMaterial)
  }

  private func row(_ choice: AddChoice, _ title: String, _ icon: String) -> some View {
    Button { pick(choice) } label: {
      HStack(spacing: 14) {
        Image(systemName: icon)
          .font(.system(size: 19, weight: .regular))
          .frame(width: 44, height: 44)
          .background(Color.primary.opacity(0.08), in: Circle())
        Text(title).font(.body)
        Spacer(minLength: 0)
      }
      .padding(.horizontal, 8).padding(.vertical, 5)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityIdentifier("add-\(title.lowercased())")
  }
}

/// The system camera, for a photo to send.
private struct CameraPicker: UIViewControllerRepresentable {
  let took: (UIImage) -> Void
  @Environment(\.dismiss) private var dismiss

  func makeUIViewController(context: Context) -> UIImagePickerController {
    let picker = UIImagePickerController()
    picker.sourceType = .camera
    picker.delegate = context.coordinator
    return picker
  }

  func updateUIViewController(_ picker: UIImagePickerController, context: Context) {}

  func makeCoordinator() -> Coordinator { Coordinator(self) }

  final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
    let parent: CameraPicker
    init(_ parent: CameraPicker) { self.parent = parent }

    func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
      if let image = info[.originalImage] as? UIImage { parent.took(image) }
      parent.dismiss()
    }

    func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { parent.dismiss() }
  }
}

extension View {
  /// The composer's card: the words on top, a bar of controls under them.
  func composerCard(compact: Bool = false) -> some View {
    let radius: CGFloat = compact ? 28 : 26
    return padding(.horizontal, compact ? 8 : 10).padding(.top, compact ? 8 : 12).padding(.bottom, 8)
      .background(.regularMaterial, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: radius, style: .continuous).stroke(Color.primary.opacity(0.08), lineWidth: 0.5)
      )
      .padding(.horizontal, compact ? 24 : 12)
  }

  /// The label's own width, truncating only past `limit`; a flexible frame would always grow to it.
  func composerLabelWidth(_ limit: CGFloat) -> some View {
    ComposerLabelWidth(limit: limit) { self }
  }

  /// Inset the visible capsule without shrinking the control's hit area.
  func composerPill() -> some View {
    frame(height: ComposerMetrics.control)
      .background {
        Capsule().fill(Color.primary.opacity(0.05)).padding(.vertical, 3)
      }
      .contentShape(Rectangle())
  }

  /// The composer's rounded box around one row of controls.
  func composerBox() -> some View {
    padding(ComposerMetrics.edge)
      .background(.regularMaterial, in: RoundedRectangle(cornerRadius: ComposerMetrics.cornerRadius))
      .overlay(
        RoundedRectangle(cornerRadius: ComposerMetrics.cornerRadius).stroke(Color.primary.opacity(0.06), lineWidth: 0.5)
      )
      .padding(.horizontal, 12)
  }
}

/// The whole screen for a long message; Done returns to the conversation with it in the box.
private struct ExpandedComposerEditor: View {
  @Environment(\.dismiss) private var dismiss
  @Binding var draft: String
  let placeholder: String
  @FocusState private var isFocused: Bool

  var body: some View {
    NavigationStack {
      TextEditor(text: $draft)
        .font(.body)
        .focused($isFocused)
        .scrollContentBackground(.hidden)
        .overlay(alignment: .topLeading) {
          if draft.isEmpty {
            Text(placeholder)
              .foregroundStyle(.secondary)
              .padding(.top, 8)
              .padding(.leading, 5)
              .allowsHitTesting(false)
          }
        }
        .padding(.horizontal, 12)
        .background(ChatColors.background)
        .accessibilityLabel("Expanded message")
        .navigationTitle(placeholder)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .confirmationAction) {
            Button("Done") { dismiss() }
          }
        }
    }
    .task { isFocused = true }
  }
}
