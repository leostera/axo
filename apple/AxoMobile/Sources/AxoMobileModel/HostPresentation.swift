import AxoProtocol

/// Legacy host records can say "macos" even for non-Macs. Require reported Apple hardware,
/// not the person's editable host label, before calling the machine a Mac.
public enum HostPresentation {
  public static func isKnownMac(_ host: RemoteHost) -> Bool {
    guard host.hostKind == "macos", let identifier = host.model?.identifier else { return false }
    return host.model?.family != nil || identifier.hasPrefix("Mac") || identifier.hasPrefix("iMac")
  }

  public static func collectionName(_ hosts: [RemoteHost]) -> String {
    !hosts.isEmpty && hosts.allSatisfy(isKnownMac) ? "Macs" : "Hosts"
  }

  public static func logoName(_ host: RemoteHost) -> String? {
    switch host.hostKind {
    case "linux": return "host-linux"
    case "windows": return "host-windows"
    case "cloud": return "host-cloud"
    default: return nil
    }
  }

  public static func symbol(_ host: RemoteHost) -> String {
    if host.isCloud { return "cloud" }
    guard isKnownMac(host) else {
      return host.hostKind == "linux" ? "server.rack" : "desktopcomputer"
    }
    switch host.model?.family {
    case .laptop: return "laptopcomputer"
    case .studio: return "macstudio"
    case .mini: return "macmini"
    case .tower: return "macpro.gen3"
    case .desktop, nil: return "desktopcomputer"
    }
  }
}
