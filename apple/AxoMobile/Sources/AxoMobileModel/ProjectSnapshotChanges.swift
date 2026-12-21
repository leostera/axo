import AxoProtocol
import Foundation

/// The wire response is still a complete snapshot. Comparison belongs off the UI executor;
/// only changed project memberships are applied to its maintained indexes.
struct ProjectSnapshotChanges: Sendable {
  let snapshot: ProjectSnapshot
  let baseRevision: Int?
  let changed: [AccountProject]
  let removed: [UUID]

  init(_ snapshot: ProjectSnapshot, previous: [UUID: AccountProject], baseRevision: Int?) {
    self.snapshot = snapshot
    self.baseRevision = baseRevision
    changed = snapshot.projects.filter { previous[$0.id] != $0 }
    let ids = Set(snapshot.projects.map(\.id))
    removed = previous.keys.filter { !ids.contains($0) }
  }
}

actor ProjectSnapshotIndex {
  private var revision: Int?
  private var records: [UUID: AccountProject] = [:]

  func prepare(_ snapshot: ProjectSnapshot) -> ProjectSnapshotChanges? {
    guard snapshot.revision > (revision ?? -1) else { return nil }
    let changes = ProjectSnapshotChanges(snapshot, previous: records, baseRevision: revision)
    for id in changes.removed { records[id] = nil }
    for project in changes.changed { records[project.id] = project }
    revision = snapshot.revision
    return changes
  }
}
