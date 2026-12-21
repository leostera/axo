import OSLog

/// Fixed, credential-free events. Expected navigation cancellation is debug, never a user error.
enum MobileDiagnostics {
  static let providers = Logger(subsystem: "dev.leostera.axo", category: "cloud-providers")
  static let catalogs = Logger(subsystem: "dev.leostera.axo", category: "model-catalogs")
  static let actions = Logger(subsystem: "dev.leostera.axo", category: "session-actions")
}
