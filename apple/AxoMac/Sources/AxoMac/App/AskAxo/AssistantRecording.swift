import Foundation

/// The capture is already mono at 16 kHz. Encode in memory only after the
/// transcript succeeds, off the main actor, with the same one-minute bound.
enum AssistantRecording {
  static func wavBase64(_ samples: [Float]) async -> String {
    guard !samples.isEmpty, !Task.isCancelled else { return "" }
    let config = AssistantSpeechConfiguration.holdToTalk
    let pcm = samples.prefix(config.maxSamples).map { sample -> Int16 in
      let clamped = sample.isFinite ? max(-1, min(1, sample)) : 0
      return Int16((clamped * (clamped < 0 ? 32_768 : 32_767)).rounded()).littleEndian
    }
    guard !Task.isCancelled else { return "" }
    let byteCount = UInt32(pcm.count * 2)
    let sampleRate = UInt32(AssistantSpeechConfiguration.sampleRate)
    var wav = Data(capacity: 44 + Int(byteCount))
    func write<T: FixedWidthInteger>(_ value: T) {
      withUnsafeBytes(of: value.littleEndian) { wav.append(contentsOf: $0) }
    }
    wav.append(contentsOf: "RIFF".utf8)
    write(36 + byteCount)
    wav.append(contentsOf: "WAVEfmt ".utf8)
    write(UInt32(16))
    write(UInt16(1)) // Linear PCM
    write(UInt16(1)) // Mono
    write(sampleRate)
    write(sampleRate * 2)
    write(UInt16(2)) // Block alignment
    write(UInt16(16))
    wav.append(contentsOf: "data".utf8)
    write(byteCount)
    pcm.withUnsafeBytes { wav.append(contentsOf: $0) }
    return wav.base64EncodedString()
  }
}
