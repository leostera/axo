import AxoMobileModel
import SwiftUI

/// One compact disclosure instead of a stack of completed tool cards.
struct ToolGroupHeader: View {
  let disclosure: ToolGroupDisclosure
  let toggle: () -> Void

  var body: some View {
    Button(action: toggle) {
      HStack(spacing: 8) {
        Text(disclosure.title)
          .font(.caption.weight(.semibold))
          .lineLimit(1).truncationMode(.tail)
          .frame(maxWidth: .infinity, alignment: .leading)
          .accessibilityIdentifier("toolGroupTitle")
        switch disclosure.status {
        case .running: ProgressView().controlSize(.small).accessibilityLabel("Running")
        case .failed: Image(systemName: "xmark").foregroundStyle(.red).accessibilityLabel("Failed")
        case .completed: Image(systemName: "checkmark").foregroundStyle(.green).accessibilityLabel("Completed")
        }
        Image(systemName: disclosure.expanded ? "chevron.down" : "chevron.right")
          .font(.caption2.weight(.semibold))
      }
      .foregroundStyle(.secondary)
      .padding(.horizontal, 14).padding(.vertical, 10)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .background(Color.gray.opacity(0.17), in: UnevenRoundedRectangle(
      topLeadingRadius: 12, bottomLeadingRadius: disclosure.expanded ? 0 : 12,
      bottomTrailingRadius: disclosure.expanded ? 0 : 12, topTrailingRadius: 12))
    .accessibilityLabel(disclosure.title)
    .accessibilityValue(disclosure.expanded ? "Expanded" : "Collapsed")
    .accessibilityHint(disclosure.status == .completed ? "Show or hide tools" : "Tools stay open until completed")
    .accessibilityIdentifier("toolGroupDisclosure")
  }
}
