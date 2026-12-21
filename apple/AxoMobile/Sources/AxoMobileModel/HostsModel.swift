import AxoClient
import AxoProtocol
import Foundation
import Observation

public protocol SignedInAccountLoading: Sendable {
  func signedInAccount() async -> SignedInAccount?
}
extension AccountClient: SignedInAccountLoading {
  public func signedInAccount() async -> SignedInAccount? { try? await account() }
}

@MainActor @Observable
public final class HostsModel {
  public enum Phase: Equatable { case idle, loading, loaded, failed(String) }
  /// Host metadata only. Session ticks do not invalidate machine pickers or copy host arrays.
  public private(set) var metadata: [RemoteHost] = []
  public private(set) var phase: Phase = .idle
  public private(set) var signedIn: SignedInAccount?
  @ObservationIgnored public let directory = SessionDirectory()
  @ObservationIgnored private var byID: [UUID: RemoteHost] = [:]
  private final class Sessions {
    var byID: [SessionID: RemoteSession] = [:]
    var cached: [RemoteSession]?
  }
  @ObservationIgnored private var sessionStores: [UUID: Sessions] = [:]
  /// Locally created chats stay visible until the account listing catches up, without
  /// pretending that the server has already listed them.
  @ObservationIgnored private var provisional: [UUID: Sessions] = [:]
  @ObservationIgnored private let profile: any SignedInAccountLoading
  /// Cold compatibility snapshot for callers that really need every session. Never used by
  /// tick handlers, project navigation, badges or search. Arrays are materialized on demand.
  public var hosts: [RemoteHost] {
    _ = directory.revision
    return metadata.map { host in
      RemoteHost(hostId: host.hostId, hostGeneration: host.hostGeneration, label: host.label,
        hostKind: host.hostKind, model: host.model, status: host.status, stale: host.stale,
        lastSeenAt: host.lastSeenAt, sessions: sessions(on: host.hostId))
    }
  }
  public init(profile: any SignedInAccountLoading) { self.profile = profile }
  public func host(_ id: UUID) -> RemoteHost? { _ = metadata; return byID[id] }
  public func session(_ id: SessionID, on host: UUID) -> RemoteSession? {
    _ = directory.row(ProjectSession(hostId: host, sessionId: id))?.entry
    return provisional[host]?.byID[id] ?? sessionStores[host]?.byID[id]
  }
  public func sessions(on host: UUID, includingLocal: Bool = false) -> [RemoteSession] {
    _ = directory.revision
    if includingLocal { return Array(sessionStores[host]?.byID.values ?? [:].values) + Array(provisional[host]?.byID.values ?? [:].values) }
    guard let store = sessionStores[host] else { return [] }
    if let cached = store.cached { return cached }
    let result = Array(store.byID.values)
    store.cached = result
    return result
  }
  func loading() {
    if phase != .loaded { phase = .loading }
    if signedIn == nil { Task { signedIn = await profile.signedInAccount() } }
  }
  func failed(_ message: String) { if phase != .loaded { phase = .failed(message) } }
  func adopt(_ listing: ClientHello) {
    sessionStores = [:]
    setHosts(listing.hosts)
    for session in listing.sessions where !session.metadata.archived {
      let store = sessionStores[session.hostId] ?? Sessions()
      store.byID[session.sessionId] = RemoteSession(session)
      provisional[session.hostId]?.byID[session.sessionId] = nil
      sessionStores[session.hostId] = store
    }
    directory.reset(hosts: metadata, sessions: listing.sessions)
    for (id, store) in provisional {
      guard let host = byID[id] else { provisional[id] = nil; continue }
      for value in store.byID.values { directory.upsert(value, host: host) }
    }
    directory.publishSearchChanges()
    phase = .loaded
  }
  private func setHosts(_ listed: [ClientHost]) {
    metadata = listed.map { RemoteHost($0, sessions: []) }.sorted {
      ($0.status == .online ? 0 : 1, $0.label) < ($1.status == .online ? 0 : 1, $1.label)
    }
    byID = Dictionary(uniqueKeysWithValues: metadata.map { ($0.hostId, $0) })
  }
  func update(hosts: [ClientHost]) {
    let previous = byID
    setHosts(hosts)
    for id in sessionStores.keys where byID[id] == nil {
      sessionStores[id] = nil
      provisional[id] = nil
      directory.removeHost(id)
    }
    for host in metadata where previous[host.hostId] != host { directory.updateHost(host) }
  }
  func renamed(_ hostID: UUID, to label: String) {
    guard let old = byID[hostID] else { return }
    let host = RemoteHost(hostId: hostID, hostGeneration: old.hostGeneration, label: label,
      hostKind: old.hostKind, model: old.model, status: old.status, stale: old.stale, lastSeenAt: old.lastSeenAt, sessions: [])
    byID[hostID] = host
    metadata = metadata.map { $0.hostId == hostID ? host : $0 }
    directory.updateHost(host)
  }
  func update(sessions changed: [ClientSession], of host: UUID) {
    guard let metadata = byID[host] else { return }
    let store = sessionStores[host] ?? Sessions()
    sessionStores[host] = store
    for session in changed where session.hostId == host {
      provisional[host]?.byID[session.sessionId] = nil
      if session.metadata.archived {
        store.byID[session.sessionId] = nil
        directory.remove(ProjectSession(hostId: host, sessionId: session.sessionId))
      } else {
        let value = RemoteSession(session)
        store.byID[session.sessionId] = value
        directory.upsert(value, host: metadata)
      }
    }
    store.cached = nil
    directory.publishSearchChanges()
  }
  func registerFork(_ session: RemoteSession) {
    guard sessionStores[session.hostId]?.byID[session.sessionId] == nil else { return }
    register(session)
  }
  func registerLocal(_ session: RemoteSession) {
    guard let host = byID[session.hostId] else { return }
    let store = provisional[session.hostId] ?? Sessions()
    provisional[session.hostId] = store
    store.byID[session.sessionId] = session
    directory.upsert(session, host: host)
    directory.publishSearchChanges()
  }
  func register(_ session: RemoteSession) {
    guard let host = byID[session.hostId] else { return }
    let store = sessionStores[session.hostId] ?? Sessions()
    sessionStores[session.hostId] = store
    store.byID[session.sessionId] = session
    store.cached = nil
    directory.upsert(session, host: host)
    directory.publishSearchChanges()
  }
  func remove(_ id: SessionID, on host: UUID) {
    sessionStores[host]?.byID[id] = nil
    provisional[host]?.byID[id] = nil
    sessionStores[host]?.cached = nil
    directory.remove(ProjectSession(hostId: host, sessionId: id))
    directory.publishSearchChanges()
  }
}
