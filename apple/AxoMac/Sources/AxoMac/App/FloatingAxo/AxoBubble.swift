import SwiftUI

/// The face swings round from beyond the bubble's rim. Keeping the reflection
/// still as the face turns makes it feel like Axo is swimming inside the glass.
struct AxoBubble: View {
  let puppet: any MascotPuppet
  let pose: FloatingAxoPose
  let diameter: CGFloat
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var floating = false

  var body: some View {
    let visible = reduceMotion || pose.facing
    ZStack {
      Circle().fill(RadialGradient(
        colors: [Color(red: 1, green: 0.97, blue: 0.94), Color(red: 1, green: 0.76, blue: 0.83),
                 Color(red: 0.80, green: 0.66, blue: 0.97), Color(red: 0.68, green: 0.90, blue: 1)],
        center: UnitPoint(x: 0.38, y: 0.32), startRadius: 0, endRadius: diameter * 0.73))
      puppet.view
        .frame(width: diameter * 0.91, height: diameter * 0.52)
        .shadow(color: .purple.opacity(0.18), radius: 2, y: 2)
        .rotation3DEffect(.degrees(visible ? 0 : -90), axis: (0, 1, 0), perspective: 0.4)
        .offset(x: visible ? 0 : -diameter / 2, y: 2)
        .opacity(visible ? 1 : 0)
      Circle().strokeBorder(.white.opacity(0.8), lineWidth: 1)
      Capsule().fill(.white.opacity(0.92))
        .frame(width: diameter * 0.23, height: diameter * 0.069)
        .rotationEffect(.degrees(-26))
        .offset(x: -diameter * 0.19, y: -diameter * 0.34)
      Circle().fill(.white).frame(width: 3.5).offset(x: 1, y: -diameter * 0.39)
      Ellipse().fill(.white.opacity(0.67)).frame(width: 12, height: 4)
        .rotationEffect(.degrees(-26)).offset(x: 13, y: 24)
    }
    .frame(width: diameter, height: diameter)
    .clipShape(Circle())
    .shadow(color: .black.opacity(0.17), radius: 3, y: 2)
    .scaleEffect(x: pose.squished ? 1.08 : 1, y: pose.squished ? 0.89 : 1)
    .rotationEffect(-pose.stretchAngle)
    .scaleEffect(x: 1 + pose.stretch, y: 1 / (1 + pose.stretch))
    .rotationEffect(pose.stretchAngle)
    .rotationEffect(.degrees(floating ? 3 : 0))
    .offset(y: floating ? -3 : 0)
    .animation(reduceMotion ? nil : .easeInOut(duration: 1.65).repeatForever(autoreverses: true), value: floating)
    .onChange(of: reduceMotion, initial: true) { _, reduced in floating = !reduced }
    .frame(width: FloatingAxo.panelSide, height: FloatingAxo.panelSide)
    .accessibilityHidden(true)
  }
}
