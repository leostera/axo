import AxoMobileModel
import AxoProtocol
import SwiftUI

/// The open chat's box. Its words, and whether a message is on its way, are read here, so only
/// this redraws as they change. So are the words being said: a finished dictation goes after
/// what is typed, and is sent if Send ended it and the chat can take it.
struct DraftComposer: View {
  let phone: PhoneWorkbench
  let placeholder: String
  let canSend: Bool
  let voice: VoicePrompt?
  var showIntegrations: (() -> Void)?
  /// The open chat, for what its Pi runs and takes (RFD0033); nil for a new chat.
  var workbench: HostWorkbenchModel?
  var session: SessionID?
  var agent: CodingAgent?
  let send: (PromptDelivery) -> Void
  @Environment(\.scenePhase) private var scenePhase

  private struct QueueWatch: Equatable {
    let destination: PhoneWorkbench.Selection?
    let connected: Bool
    let active: Bool
  }

  private struct CatalogWatch: Equatable {
    let destination: PhoneWorkbench.Selection?
    let host: RemoteHostRef?
    let agent: CodingAgent
    let connected: Bool
  }

  var body: some View {
    let destination = phone.selection
    ChatComposer(
      draft: Binding(
        get: { destination.map(phone.draft(for:)) ?? phone.composer.unaddressedDraft },
        set: { text in
          if let destination { phone.setDraft(text, for: destination) }
          else { phone.composer.unaddressedDraft = text }
        }),
      placeholder: placeholder,
      canSend: canSend && !phone.isSending,
      ready: phone.canSendDraft,
      files: phone.selection.map(phone.attachments(for:)) ?? [],
      attach: { phone.attach($0) },
      detach: { phone.detach($0) },
      retryAttachment: { phone.retryUpload($0) },
      voice: voice,
      voiceDestination: destination,
      showIntegrations: showIntegrations,
      phone: phone,
      agent: agent,
      pi: pi,
      send: submit)
    .task(id: QueueWatch(destination: destination, connected: phone.link == .connected, active: scenePhase == .active)) {
      if scenePhase == .active { await phone.refreshQueue() }
    }
    .task(id: CatalogWatch(destination: destination, host: phone.current?.reference,
      agent: phone.newChatAgent, connected: phone.link == .connected)) {
      guard phone.isDrafting, phone.link == .connected else { return }
      await phone.current?.loadDraftModels(for: phone.newChatAgent)
    }
    .onChange(of: phone.selection, initial: true) { _, _ in
      phone.adoptUnaddressedDraft()
      phone.applyDraftProjectAgent(voice: voice)
    }
    .onChange(of: phone.projects.revision) { _, _ in phone.applyDraftProjectAgent(voice: voice) }
    .onChange(of: voice?.transcript, initial: true) { _, transcript in
      if let transcript { take(transcript) }
    }
  }

  private func submit(_ delivery: PromptDelivery) {
    guard canSend, phone.stageDraftForSend() else { return }
    send(delivery)
  }

  private func take(_ transcript: VoiceTranscript) {
    guard let destination = transcript.destination, voice?.consume(transcript) == true else { return }
    phone.keepVoiceTranscript(transcript)
    if transcript.delivery == .send, phone.selection == destination, canSend, !phone.isSending { submit(phone.defaultDelivery) }
  }

  /// The open chat's Pi, read here so only the box redraws as it changes.
  private var pi: ComposerPi? {
    guard let workbench, let destination = phone.selection else { return nil }
    if session == nil || phone.modelChoice(for: destination) != nil {
      let draftAgent = phone.newChatAgent
      let choice = phone.modelChoice(for: destination)
      return ComposerPi(
        runtime: choice?.runtime,
        models: session.map { workbench.chat($0).models } ?? (workbench.draftModelsAgent == draftAgent ? workbench.draftModels : nil),
        commands: nil,
        loadModels: {
          if let session { await workbench.loadModels(in: session) }
          else { await workbench.loadDraftModels(for: draftAgent) }
        },
        loadCommands: {},
        choose: { model in
          let level = choice?.thinkingLevel.flatMap { model.thinkingLevels.contains($0) ? $0 : nil }
          phone.chooseModel(model, thinkingLevel: level, for: destination, agent: draftAgent)
        },
        chooseLevel: { level in phone.chooseModel(choice?.model, thinkingLevel: level, for: destination, agent: draftAgent) },
        useDefault: session == nil ? { phone.chooseModel(nil, for: destination, agent: draftAgent) } : nil,
        modelsFailure: session == nil ? (workbench.draftModelsAgent == draftAgent ? workbench.draftModelsFailure : nil) : workbench.failure,
        catalogOnly: session == nil && draftAgent == .claudeCode,
        supportsCommands: false,
        cloud: workbench.isCloud)
    }
    guard let session else { return nil }
    let chat = workbench.chat(session)
    return ComposerPi(
      runtime: workbench.piRuntime(of: session),
      models: chat.models,
      commands: chat.commands,
      loadModels: { await workbench.loadModels(in: session) },
      loadCommands: { await workbench.loadCommands(in: session) },
      choose: { model in Task { await workbench.setModel(model, in: session) } },
      chooseLevel: { level in Task { await workbench.setModel(thinkingLevel: level, in: session) } },
      cloud: workbench.isCloud)
  }
}
