import Foundation

/// What Axo said when it refused an account request: its own words, for the person.
public struct AccountRequestRefusal: Error, Equatable, LocalizedError {
  public let status: Int
  public let message: String

  public init(status: Int, message: String) {
    self.status = status
    self.message = message
  }

  public var errorDescription: String? { message }
}

