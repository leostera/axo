import AxoMobileModel
import SwiftUI

/// Web's system-event category/status tokens, with the same light/dark precedence.
struct SystemEventPalette {
  let background: Color
  let accent: Color
  let title: Color
  let border: Color

  init(event: SystemEvent, dark: Bool) {
    let tokens: (light: UInt, dark: UInt, opacity: Double, accent: UInt, darkAccent: UInt, title: UInt, darkTitle: UInt)
    switch event.tone {
    case .success: tokens = (0xecfdf5, 0x34d399, 0.13, 0x059669, 0x34d399, 0x065f46, 0xbbf7d0)
    case .warning: tokens = (0xfffbeb, 0xfbbf24, 0.14, 0xd97706, 0xfbbf24, 0x78350f, 0xfde68a)
    case .error: tokens = (0xfff1f2, 0xfb7185, 0.14, 0xe11d48, 0xfb7185, 0x881337, 0xfecdd3)
    case .info: tokens = (0xeef7ff, 0x38bdf8, 0.13, 0x0284c7, 0x38bdf8, 0x0c4a6e, 0xbae6fd)
    case .neutral:
      switch event.category {
      case .mail: tokens = (0xeef7ff, 0x38bdf8, 0.13, 0x0284c7, 0x38bdf8, 0x0c4a6e, 0xbae6fd)
      case .agent: tokens = (0xf3f1ff, 0x818cf8, 0.14, 0x4f46e5, 0xa5b4fc, 0x312e81, 0xe0e7ff)
      case .timer: tokens = (0xfaf5eb, 0xf59e0b, 0.12, 0xb45309, 0xfbbf24, 0x5c3410, 0xfde68a)
      case .mcp: tokens = (0xedfbf8, 0x2dd4bf, 0.12, 0x0d9488, 0x2dd4bf, 0x134e4a, 0xccfbf1)
      case .supervision: tokens = (0xf4f5f7, 0xffffff, 0.07, 0x52525b, 0xa1a1aa, 0x1f2328, 0xececf0)
      }
    }
    background = Self.rgb(dark ? tokens.dark : tokens.light).opacity(dark ? tokens.opacity : 1)
    accent = Self.rgb(dark ? tokens.darkAccent : tokens.accent)
    title = Self.rgb(dark ? tokens.darkTitle : tokens.title)
    border = accent.opacity(dark ? 0.30 : 0.25)
  }

  private static func rgb(_ hex: UInt) -> Color {
    Color(.sRGB, red: Double(hex >> 16 & 255) / 255, green: Double(hex >> 8 & 255) / 255,
      blue: Double(hex & 255) / 255, opacity: 1)
  }
}
