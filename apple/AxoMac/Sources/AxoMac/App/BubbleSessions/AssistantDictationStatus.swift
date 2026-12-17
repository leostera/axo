import SwiftUI

struct AssistantDictationStatus: View {
  let dictation: AssistantDictation

  var body: some View {
    if dictation.state != .idle {
      HStack(spacing: 10) {
        content
        Spacer(minLength: 0)
        if dictation.state != .sending {
          Button { dictation.reset() } label: { Image(systemName: "xmark") }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss dictation")
        }
      }
      .padding(12)
      .background(.regularMaterial)
      Divider()
    }
  }

  @ViewBuilder private var content: some View {
    switch dictation.state {
    case .idle: EmptyView()
    case .holding:
      if dictation.voice.isListening {
        Image(systemName: "waveform").foregroundStyle(.pink)
        Text(dictation.attachingAudio ? "Listening… Release to send audio and text." : "Listening… Release to send text.")
      } else {
        Text("Waiting for the microphone…")
      }
    case .transcribing, .sending, .downloading:
      ProgressView().controlSize(.small)
      switch dictation.state {
      case .transcribing: Text("Transcribing on this Mac…")
      case .sending: Text("Sending to Axo…")
      default: Text("Downloading English dictation…")
      }
    case .message(let message):
      Text(message)
    case .setup:
      Text("Set up English dictation on this Mac with NVIDIA Parakeet by FluidInference (614 MB).")
      Button("Download") { dictation.download() }
    case .review(let text, let reason):
      VStack(alignment: .leading, spacing: 4) {
        Text(reason).font(.callout).foregroundStyle(.secondary)
        ScrollView { Text(text).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading) }
          .frame(maxHeight: 84)
      }
      Button("Copy") {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
      }
    }
  }
}
