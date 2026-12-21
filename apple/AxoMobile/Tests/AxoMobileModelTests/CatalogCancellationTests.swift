import AxoClient
import AxoProtocol
import XCTest
@testable import AxoMobileModel

@MainActor
final class CatalogCancellationTests: XCTestCase {
  func testCancelledModelReadKeepsCachedChoicesAndDoesNotReportFailure() async throws {
    let world = HostWorld()
    let first = Task { await world.model.loadModels(in: 1) }
    let channel = try await world.channel()
    let request = try await channel.nextRequest("axo.remote.session.models")
    channel.reply(to: request.id, result: #"{"models":[{"provider":"openai","id":"cached","name":"Cached","thinkingLevels":["off"]}]}"#)
    let firstResult = await first.value
    let cached = try XCTUnwrap(firstResult)
    let cancelled = Task { await world.model.loadModels(in: 1) }
    _ = try await channel.nextRequest("axo.remote.session.models")
    cancelled.cancel()
    let result = await cancelled.value
    XCTAssertEqual(result, cached)
    XCTAssertEqual(world.model.chat(1).models, cached)
    XCTAssertNil(world.model.failure)
    XCTAssertEqual(world.account.state, .signedIn)
    await world.feed.disconnect()
  }

  func testCancelledCommandReadKeepsCachedCommandsAndDoesNotSignOut() async throws {
    let world = HostWorld()
    let first = Task { await world.model.loadCommands(in: 1) }
    let channel = try await world.channel()
    let request = try await channel.nextRequest("axo.remote.session.commands")
    channel.reply(to: request.id, result: #"{"commands":[{"name":"help","description":"Show help"}]}"#)
    let firstResult = await first.value
    let cached = try XCTUnwrap(firstResult)
    let cancelled = Task { await world.model.loadCommands(in: 1) }
    _ = try await channel.nextRequest("axo.remote.session.commands")
    cancelled.cancel()
    let result = await cancelled.value
    XCTAssertEqual(result, cached)
    XCTAssertEqual(world.model.chat(1).commands, cached)
    XCTAssertNil(world.model.failure)
    XCTAssertEqual(world.account.state, .signedIn)
    await world.feed.disconnect()
  }

  func testCancelledDraftCatalogReadDoesNotInventProviderSetupFailure() async throws {
    let world = HostWorld()
    world.model.link = .connected
    let cancelled = Task { await world.model.loadDraftModels() }
    let channel = try await world.channel()
    _ = try await channel.nextRequest("axo.remote.agents.models")
    cancelled.cancel()
    await cancelled.value
    XCTAssertNil(world.model.draftModelsFailure)
    XCTAssertFalse(world.model.cloudNeedsProvider)
    XCTAssertEqual(world.account.state, .signedIn)
    await world.feed.disconnect()
  }
}
