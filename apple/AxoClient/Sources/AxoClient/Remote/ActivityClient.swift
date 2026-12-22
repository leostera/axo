import AxoProtocol
import Foundation

/// The account's read-only audit history. Never uses retired Apps routes (RFD0104).
public struct ActivityClient: Sendable {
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

  public func log(service: String? = nil, limit: Int = 50, before: String? = nil) async throws -> [CallRecord] {
    struct Log: Decodable { let records: [CallRecord] }
    var query = [URLQueryItem(name: "limit", value: String(limit))]
    if let service { query.append(URLQueryItem(name: "service", value: service)) }
    if let before { query.append(URLQueryItem(name: "before", value: before)) }
    let log: Log = try await get("", query: query)
    return log.records
  }

  public func integrity() async throws -> CallLogIntegrity {
    try await get("/integrity")
  }

  private struct Refusal: Decodable { let error: String }

  private func get<Value: Decodable>(_ path: String, query: [URLQueryItem] = []) async throws -> Value {
    var request = URLRequest(url: endpoint.activityURL(path, query: query))
    request.httpMethod = "GET"
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    request = try await RelayCredentials.authorize(request, with: tokens)
    let data: Data
    let response: HTTPURLResponse
    do {
      (data, response) = try await loader.load(request)
    } catch let error as AxoClientError {
      throw error
    } catch is CancellationError {
      throw CancellationError()
    } catch let error as URLError where error.code == .cancelled {
      throw CancellationError()
    } catch {
      throw RelayError.unreachable(error.localizedDescription)
    }
    switch response.statusCode {
    case 200..<300: break
    case 401: throw RelayError.signInRequired
    case let status:
      if let refusal = try? JSONDecoder().decode(Refusal.self, from: data) {
        throw AccountRequestRefusal(status: status, message: refusal.error)
      }
      throw RelayError.httpStatus(status)
    }
    do {
      return try JSONDecoder().decode(Value.self, from: data)
    } catch {
      throw AxoClientError.invalidResponse("could not read Axo's activity: \(error)")
    }
  }
}
