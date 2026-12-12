#if os(macOS)
import FluidAudio
import Foundation

/// English dictation for the Mac bubble. NVIDIA Parakeet Unified EN 0.6B,
/// converted to Core ML by FluidInference (CC BY 4.0). This is the offline
/// INT8 encoder, not the streaming exports in the same repository.
public actor BubbleTranscriber {
  public static let shared = BubbleTranscriber()
  static let revision = "d32e972dd4315f1dc3f6be28fb2aab0ab3e80358"
  static let files: [ParakeetAssets.File] = [
    .init("parakeet_unified_decoder.mlmodelc/analytics/coremldata.bin", 243, "9ae70f6559989f88b856b326e59315798f9f0d08207a19fcc2dd3287a30088a5"),
    .init("parakeet_unified_decoder.mlmodelc/coremldata.bin", 560, "ce99c4488840fc463d59f8d4d6d2a9e8ceae8138ead51e3c265dde4d2ba4a0e9"),
    .init("parakeet_unified_decoder.mlmodelc/model.mil", 13102, "6e60965b89c93943aa2be2d991c2461108145851fde05e1d048223a32d4cb20d"),
    .init("parakeet_unified_decoder.mlmodelc/weights/weight.bin", 14429952, "96f990461a5986d5e7309ad1a0f36084fbf0f4b28aec35948f8b8d0dcbf8599e"),
    .init("parakeet_unified_encoder_int8.mlmodelc/analytics/coremldata.bin", 243, "57e116a9d5765e39c0cdf754137ab744ddae34d9c6d68a5fdcad6600ae3a7b6b"),
    .init("parakeet_unified_encoder_int8.mlmodelc/coremldata.bin", 492, "54f533d30343d5e62b324a0691e4c262a6768b07b6e88e7aa14c617a2baba8a3"),
    .init("parakeet_unified_encoder_int8.mlmodelc/model.mil", 1110902, "c1c5d71c6cbf4d35bba08458746bde3640da7b1b444e1229a269393a58222c10"),
    .init("parakeet_unified_encoder_int8.mlmodelc/weights/weight.bin", 595051904, "f984b81590a4deae041ae20fbab8981c2d2a5b528b2ac81fae81c432633535c6"),
    .init("parakeet_unified_joint_decision_single_step.mlmodelc/analytics/coremldata.bin", 243, "163877ad14af97ec4107cd854fd1c6d336ee5d40ad25a657cc764fb763f452f5"),
    .init("parakeet_unified_joint_decision_single_step.mlmodelc/coremldata.bin", 556, "68a081570a48b52ec9379e153bd56748a5408a50be16767601563f231eaeff03"),
    .init("parakeet_unified_joint_decision_single_step.mlmodelc/model.mil", 9611, "03c21096090bcd0b71c896c5ae0eb815db31a91c6676f572a7868eee4299abe3"),
    .init("parakeet_unified_joint_decision_single_step.mlmodelc/weights/weight.bin", 3446978, "06831afa6d1beb0c0b10350ebf7886bc37638e951d14e738d7e06fbd2a05012f"),
    .init("vocab.json", 15088, "e1a7bff4f5df133c0f4ad47b8e43c96f6bf1865d99126a4c4725ef51d0108bec"),
  ]
  private let root: URL
  private var busy = false
  private var prepared: URL?

  init(root: URL = URL.cachesDirectory.appendingPathComponent("AxoBubbleVoice", isDirectory: true)) {
    self.root = root
  }

  /// The caller must prepare before recording. Only this step uses a network connection.
  public func prepare(allowDownload: Bool, progress: @escaping @Sendable (ParakeetProgress) -> Void) async throws {
    guard !busy else { throw ParakeetError.busy }
    busy = true
    defer { busy = false }
    prepared = nil
    let source = URL(string: "https://huggingface.co/FluidInference/parakeet-unified-en-0.6b-coreml/resolve/\(Self.revision)/")!
    prepared = try await ParakeetAssets.directory(in: root, allowDownload: allowDownload,
      revision: Self.revision, source: source, files: Self.files, progress: progress)
  }

  /// A recording owns the decoder only for this call, not the lifetime of the menu bar app.
  public func transcribe(_ samples: [Float]) async throws -> String {
    guard !busy else { throw ParakeetError.busy }
    guard let directory = prepared else { throw ParakeetError.modelLoad }
    guard !samples.isEmpty, samples.count <= ParakeetSpeech.maximumSamples else { throw ParakeetError.transcription }
    busy = true
    prepared = nil
    defer { busy = false }
    try Task.checkCancellation()
    let manager = UnifiedAsrManager(encoderPrecision: .int8)
    do { try await manager.loadModels(from: directory) }
    catch { throw ParakeetError.modelLoad }
    try Task.checkCancellation()
    let result = try await manager.transcribe(samples)
    try Task.checkCancellation()
    return result.trimmingCharacters(in: .whitespacesAndNewlines)
  }
}
#endif
