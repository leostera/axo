import AxoMobileModel
import AxoProtocol
import SwiftUI

struct SessionIcon: View {
  let session: RemoteSession
  var body: some View {
    Group {
      switch SessionNavigationIcon(session) {
      case .emoji(let emoji): Text(emoji).font(.system(size: 16))
      case .agent(let agent): Image(agent.logoName).resizable().scaledToFit()
      case .fallback: Image(systemName: "bubble.left").foregroundStyle(.secondary)
      }
    }
    .frame(width: 18, height: 18)
    .accessibilityHidden(true)
    .accessibilityIdentifier("session-navigation-icon")
  }
}

struct ProjectIcon: View {
  let project: AccountProject
  var body: some View {
    Group {
      if let symbol = project.symbol {
        if let name = ProjectPresentation.systemSymbol(symbol) {
          Image(systemName: name)
        } else {
          Text(symbol)
        }
      } else {
        Image(systemName: project.icon.symbol)
      }
    }
    .foregroundStyle(project.icon.color)
    .accessibilityHidden(true)
  }
}

struct HostIcon: View {
  let host: RemoteHost
  var body: some View {
    Group {
      if let name = HostPresentation.logoName(host) {
        Image(name).resizable().scaledToFit()
          .accessibilityIdentifier("host-logo-\(host.hostKind)")
      } else {
        Image(systemName: HostPresentation.symbol(host)).resizable().scaledToFit()
          .accessibilityIdentifier("host-symbol-\(HostPresentation.symbol(host))")
      }
    }
    .accessibilityLabel(host.model?.name ?? (host.hostKind == "linux" ? "Linux" : host.hostKind == "windows" ? "Windows" : host.hostKind == "cloud" ? "Cloud host" : "Host"))
  }
}
