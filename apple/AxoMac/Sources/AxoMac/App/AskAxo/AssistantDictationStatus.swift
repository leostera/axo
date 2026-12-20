import AppKit
import SwiftUI

struct AssistantDictationStatus: View {
  let dictation: AssistantDictation

  var body: some View {
    if dictation.state != .idle {
      VStack(alignment: .leading, spacing: 6) {
        HStack(spacing: 10) {
          statusRow
          Spacer(minLength: 0)
          trailingControls
        }
        if !dictation.liveTranscript.isEmpty, showsLiveTranscript {
          Text(dictation.liveTranscript)
            .font(.callout)
            .foregroundStyle(.primary)
            .lineLimit(3)
            .frame(maxWidth: .infinity, alignment: .leading)
            .textSelection(.enabled)
        }
      }
      .padding(12)
      .background(.regularMaterial)
      Divider()
    }
  }

  private var showsLiveTranscript: Bool {
    switch dictation.state {
    case .listening, .finalizing, .sending: true
    default: false
    }
  }

  @ViewBuilder private var statusRow: some View {
    switch dictation.state {
    case .idle:
      EmptyView()
    case .preparing(let mode):
      ProgressView().controlSize(.small)
      Text(mode == .openMic ? "Starting open mic…" : "Starting Apple Speech…")
    case .listening(.holdToTalk):
      LiveAudioWaveform(level: dictation.audioLevel)
      Text(dictation.attachingAudio
        ? "Listening… Release to send audio & text."
        : "Listening… Release to send.")
        .font(.callout)
        .foregroundStyle(.secondary)
    case .listening(.openMic):
      LiveAudioWaveform(level: dictation.audioLevel)
      Text("Open mic · Tap shortcut or pause to send · Esc to cancel")
        .font(.callout)
        .foregroundStyle(.secondary)
    case .finalizing:
      ProgressView().controlSize(.small)
      Text("Finalizing…")
    case .sending:
      ProgressView().controlSize(.small)
      Text("Sending to Axo…")
    case .message(let message):
      Text(message)
        .font(.callout)
    case .review(let text, let reason):
      VStack(alignment: .leading, spacing: 4) {
        Text(reason).font(.callout).foregroundStyle(.secondary)
        ScrollView { Text(text).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading) }
          .frame(maxHeight: 84)
      }
    }
  }

  @ViewBuilder private var trailingControls: some View {
    switch dictation.state {
    case .listening(.openMic):
      if !dictation.liveTranscript.isEmpty {
        Button("Send") { dictation.sendOpenMic() }
          .buttonStyle(.borderedProminent)
          .controlSize(.small)
      }
      Button { dictation.cancelCapture() } label: { Image(systemName: "xmark") }
        .buttonStyle(.plain)
        .help("Cancel open mic (Escape)")
        .accessibilityLabel("Cancel open mic")
    case .review(let text, _):
      Button("Copy") {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
      }
      Button { dictation.reset() } label: { Image(systemName: "xmark") }
        .buttonStyle(.plain)
        .accessibilityLabel("Dismiss dictation")
    case .sending, .idle:
      EmptyView()
    default:
      Button { dictation.reset() } label: { Image(systemName: "xmark") }
        .buttonStyle(.plain)
        .accessibilityLabel("Dismiss dictation")
    }
  }
}

/// Compact reactive 5-bar waveform driven by real-time microphone RMS energy.
private struct LiveAudioWaveform: View {
  let level: Float
  private let weights: [CGFloat] = [0.45, 0.85, 1.0, 0.75, 0.5]

  var body: some View {
    HStack(spacing: 2.5) {
      ForEach(0..<weights.count, id: \.self) { index in
        let magnitude = max(0.18, min(1, CGFloat(level) * weights[index] + 0.15))
        Capsule()
          .fill(Color.pink)
          .frame(width: 3, height: 4 + 12 * magnitude)
      }
    }
    .frame(height: 16)
    .animation(.easeOut(duration: 0.08), value: level)
    .accessibilityHidden(true)
  }
}
