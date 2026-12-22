import CryptoKit
import Foundation

/// A file attached to a prompt (RFD0030): an asset in the account, named by the SHA-256 of its
/// bytes. The Mac fetches it, checks it, and hands it to Pi with the prompt.
public struct Attachment: Codable, Equatable, Hashable, Sendable {
  /// `sha256:<64 hex digits>`.
  public let asset: String
  public let name: String
  public let mimeType: String
  public let size: Int

  public init(asset: String, name: String, mimeType: String, size: Int) {
    self.asset = asset
    self.name = name
    self.mimeType = mimeType
    self.size = size
  }

  /// The most one prompt carries.
  public static let maxPerPrompt = 8
  /// The most one file may be.
  /// The Watch companion also builds this client with 32-bit Int sizes.
  public static let maxBytes = Int(clamping: Int64(5) * 1024 * 1024 * 1024)
  public static let singlePutBytes = 100 * 1024 * 1024
  public static let uploadPartBytes = 32 * 1024 * 1024
  public static let sizeLimitMessage = "Files can be at most 5 GiB."
  /// Types the account keeps as they are; anything else is kept as `application/octet-stream`.
  public static let knownTypes: Set<String> = [
    "image/png", "image/jpeg", "image/gif", "image/webp", "image/heic", "application/pdf", "text/plain",
    "text/markdown", "text/csv", "application/json", "application/zip", "application/octet-stream",
  ]

  /// A type the account takes: one it knows, or `application/octet-stream`.
  public static func storedType(_ mimeType: String) -> String {
    let base = mimeType.split(separator: ";").first.map { $0.trimmingCharacters(in: .whitespaces).lowercased() } ?? ""
    return knownTypes.contains(base) ? base : "application/octet-stream"
  }

  /// A file name the account takes: no slashes or control characters, at most 255 bytes.
  public static func safeName(_ name: String) -> String {
    var kept = ""
    for character in name {
      let replaced: Character =
        character == "/" || character == "\\" || character.unicodeScalars.contains { $0.properties.generalCategory == .control }
        ? "_" : character
      guard (kept + String(replaced)).utf8.count <= 255 else { break }
      kept.append(replaced)
    }
    kept = kept.trimmingCharacters(in: .whitespaces)
    return kept.isEmpty || kept == "." || kept == ".." ? "file" : kept
  }
}

/// Uploads files to the account's assets, and downloads them, over HTTPS with the phone's session
/// token.
public struct AssetsClient: Sendable {
  private let endpoint: RelayEndpoint
  private let tokens: any SessionTokenProvider
  private let loader: any HTTPDataLoading

  public init(
    endpoint: RelayEndpoint = .production,
    tokens: any SessionTokenProvider,
    loader: any HTTPDataLoading = RelayCredentials.makeURLSession()
  ) {
    self.endpoint = endpoint
    self.tokens = tokens
    self.loader = loader
  }

  /// The bytes of the asset whose SHA-256 is `hex` (64 hex digits): a picture a tool came back
  /// with, kept in the account's assets. Only bytes that hash to `hex`, and no more than
  /// 100 MiB (the in-memory preview limit), are ever returned.
  public func download(hex: String) async throws -> Data {
    guard hex.count == 64, hex.allSatisfy({ $0.isHexDigit && !$0.isUppercase }) else {
      throw AxoClientError.invalidResponse("not an asset's name")
    }
    var request = URLRequest(url: endpoint.assetURL(hex: hex))
    request.httpMethod = "GET"
    request = try await RelayCredentials.authorize(request, with: tokens)
    let (body, response): (Data, HTTPURLResponse)
    do {
      (body, response) = try await loader.load(request, maximumBytes: Attachment.singlePutBytes)
    } catch is CancellationError {
      throw CancellationError()
    } catch let error as URLError where error.code == .cancelled {
      throw CancellationError()
    } catch let error as AxoClientError {
      throw error
    } catch is HTTPBodyTooLarge {
      throw AxoClientError.invalidResponse("the asset is too large to preview")
    } catch {
      throw RelayError.unreachable(error.localizedDescription)
    }
    switch response.statusCode {
    case 200..<300:
      // Content addressing: the name is the bytes' hash, so any other bytes are not this asset.
      guard Self.hex(of: body) == hex else {
        throw AxoClientError.invalidResponse("the asset's bytes do not match its name")
      }
      return body
    case 401: throw RelayError.signInRequired
    default: throw AccountRequestRefusal(status: response.statusCode, message: "Download failed (\(response.statusCode))")
    }
  }

  /// Small callers that already have bytes retain the original single-PUT API.
  public func upload(_ data: Data, name: String, mimeType: String) async throws -> Attachment {
    guard data.count <= Attachment.singlePutBytes else {
      throw AccountRequestRefusal(status: 413, message: data.count > Attachment.maxBytes
        ? Attachment.sizeLimitMessage : "Upload large attachments from a file.")
    }
    let hex = Self.hex(of: data)
    var request = assetRequest(hex: hex, name: name, mimeType: mimeType)
    request.httpBody = data
    let (body, _) = try await send(request)
    return try keptAsset(body, hex: hex, size: data.count)
  }

  /// Retain the file upload across attempts: it remembers the multipart reservation.
  public func upload(_ file: AssetFileUpload, name: String, mimeType: String) async throws -> Attachment {
    try await file.perform(using: self, name: name, mimeType: mimeType)
  }

  func assetRequest(hex: String, name: String, mimeType: String) -> URLRequest {
    var request = URLRequest(url: endpoint.assetURL(hex: hex))
    request.httpMethod = "PUT"
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    request.setValue(Attachment.storedType(mimeType), forHTTPHeaderField: "Content-Type")
    request.setValue(
      Attachment.safeName(name).addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-._~"))) ?? "file",
      forHTTPHeaderField: "X-Axo-Asset-Name")
    return request
  }

  func send(_ request: URLRequest, fromFile: URL? = nil) async throws -> (Data, HTTPURLResponse) {
    let request = try await RelayCredentials.authorize(request, with: tokens)
    let body: Data, response: HTTPURLResponse
    do {
      if let fromFile {
        (body, response) = try await loader.upload(request, fromFile: fromFile)
      } else {
        (body, response) = try await loader.load(request)
      }
    } catch is CancellationError {
      throw CancellationError()
    } catch let error as URLError where error.code == .cancelled {
      throw CancellationError()
    } catch let error as AxoClientError {
      throw error
    } catch {
      throw RelayError.unreachable(error.localizedDescription)
    }
    struct Refusal: Decodable { let error: String }
    switch response.statusCode {
    case 200..<300: return (body, response)
    case 401: throw RelayError.signInRequired
    default:
      let message = (try? JSONDecoder().decode(Refusal.self, from: body).error) ?? "Upload failed (\(response.statusCode))"
      throw AccountRequestRefusal(status: response.statusCode, message: message)
    }
  }

  func keptAsset(_ body: Data, hex: String, size: Int) throws -> Attachment {
    guard let kept = try? JSONDecoder().decode(Attachment.self, from: body) else {
      throw AxoClientError.invalidResponse("the account did not say what it kept")
    }
    guard kept.asset == "sha256:\(hex)", kept.size == size else {
      throw AxoClientError.invalidResponse("the account kept something other than this file")
    }
    return kept
  }

  private static func hex(of data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }
}
