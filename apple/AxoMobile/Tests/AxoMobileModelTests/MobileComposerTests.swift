import AxoClient
import AxoProtocol
import XCTest
@testable import AxoMobileModel

@MainActor
final class MobileComposerTests: XCTestCase {
  private let item = #"{"id":"first","text":"verify","attachments":[],"editing":false,"state":"queued","delivery":"followUp"}"#

  func testModelSearchMatchesEachWordAgainstTheProviderNameAndRawIDInHostOrder() {
    let models = [
      PiModel(provider: "openai-codex", id: "gpt-5-edge", name: "GPT-5", thinkingLevels: [.high]),
      PiModel(provider: "anthropic", id: "claude-opus", name: "Opus", thinkingLevels: []),
      PiModel(provider: "openai", id: "gpt-5", name: "GPT-5", thinkingLevels: []),
    ]
    XCTAssertEqual(MobileComposer.matchingModels(models, query: "   "), models)
  XCTAssertEqual(MobileComposer.matchingModels(models, query: "  OPENAI    GPT  "), [models[0], models[2]])
    XCTAssertEqual(MobileComposer.matchingModels(models, query: "edge codex"), [models[0]])
    XCTAssertTrue(MobileComposer.matchingModels(models, query: "anthropic GPT").isEmpty)
  }

  func testModelSearchFuzzyMatchesAbbreviationsAndSeparatorVariants() {
    let cfSonnet = PiModel(provider: "cloudflare", id: "acct/anthropic/claude-sonnet-4-6", name: "anthropic/claude-sonnet-4-6 · Cloudflare Work", thinkingLevels: [.high], providerLabel: "Cloudflare · Work")
    let cfOpusDash = PiModel(provider: "cloudflare", id: "acct/anthropic/claude-opus-4-6", name: "anthropic/claude-opus-4-6 · Cloudflare Work", thinkingLevels: [.high], providerLabel: "Cloudflare · Work")
    let cfOpusDot = PiModel(provider: "cloudflare", id: "acct/anthropic/claude-opus-4.6", name: "anthropic/claude-opus-4.6 · Cloudflare Work", thinkingLevels: [.high], providerLabel: "Cloudflare · Work")
    let cfGpt = PiModel(provider: "cloudflare", id: "acct/openai/gpt-5.4", name: "openai/gpt-5.4 · Cloudflare Work", thinkingLevels: [.high], providerLabel: "Cloudflare · Work")
    let cfGemini = PiModel(provider: "cloudflare", id: "acct/google-ai-studio/gemini-3-pro", name: "google-ai-studio/gemini-3-pro · Cloudflare Work", thinkingLevels: [.high], providerLabel: "Cloudflare · Work")
    let cfDeepSeek = PiModel(provider: "cloudflare", id: "acct/deepseek/deepseek-v4.1-flash", name: "deepseek/deepseek-v4.1-flash · Cloudflare Work", thinkingLevels: [.high], providerLabel: "Cloudflare · Work")
    let models = [cfSonnet, cfOpusDash, cfOpusDot, cfGpt, cfGemini, cfDeepSeek]

    XCTAssertEqual(MobileComposer.matchingModels(models, query: "gemini").first, cfGemini)
    XCTAssertEqual(MobileComposer.matchingModels(models, query: "deep seek").first, cfDeepSeek)
    XCTAssertEqual(MobileComposer.matchingModels(models, query: "cf opus 4.6").first, cfOpusDot)
    XCTAssertEqual(MobileComposer.matchingModels(models, query: "gpt54").first, cfGpt)
    XCTAssertTrue(MobileComposer.matchingModels(models, query: "op46").contains(cfOpusDash))
  }

  func testSkillPickerReplacesOnlyTheTokenContainingTheCaret() throws {
    let text = "📚 Check ($mcX) before release"
    let caret = ("📚 Check ($mc" as NSString).length
    let token = try XCTUnwrap(SkillMentions.query(in: text, selection: NSRange(location: caret, length: 0)))
    XCTAssertEqual(token.query, "mc")
    let insertion = token.inserting("mcpfs", in: text)
    XCTAssertEqual(insertion.text, "📚 Check ($mcpfs) before release")
    XCTAssertEqual(insertion.caret, "📚 Check ($mcpfs".utf16.count)
    XCTAssertNil(SkillMentions.query(in: text, selection: NSRange(location: caret, length: 1)))
    for value in ["$23.75", "echo $PATH", "abc$unsafe", "`$test", "```\n$test", "$test."] {
      XCTAssertNil(SkillMentions.query(in: value, selection: NSRange(location: value.utf16.count, length: 0)), value)
    }
    XCTAssertTrue(SkillMentions.mentions("ci:check", in: "Try $ci:check."))
    XCTAssertFalse(SkillMentions.mentions("ci", in: "Try $ci:check."))
    XCTAssertFalse(SkillMentions.mentions("x", in: "`$x`"))
    let header = "<skill name=\"mcpfs\" location=\"file\">\nReferences are relative to folder.\n\nDo work.\n</skill>\n\n"
    XCTAssertEqual(SkillMentions.expanded(header + "Use $mcpfs")?.prompt, "Use $mcpfs")
    XCTAssertNil(SkillMentions.expanded(header + "Use $other"))
  }

  func testOnlyUniqueSkillsWithoutExtensionConflictsAreSuggested() {
    let names = ["skill:make-config", "mc", "skill:mc", "skill:mcpfs", "bad name", "skill:hidden", "skill:docs"]
    let commands = names.map { PiCommand(name: $0, description: "mc command", source: .skill) }
      + [PiCommand(name: "skill:hidden", description: "", source: .extension)]
    let shown = SkillMentions.matching(commands, query: "mc").map(SkillMentions.skillName)
    XCTAssertEqual(shown, ["mc", "mcpfs", "make-config", "docs"])
    let draft = PhoneWorkbench.Selection(host: UUID(), session: nil)
    let composer = MobileComposer()
    composer.draftChanged("$mcpfs", for: draft)
    XCTAssertNil(composer.skill(for: draft))
    composer.choose("mcpfs", for: draft, text: "$mcpfs")
    XCTAssertEqual(composer.skill(for: draft), "mcpfs")
    composer.draftChanged("$mcpfs2", for: draft)
    XCTAssertNil(composer.skill(for: draft))
  }

  func testDragUsesTheDisplayedOrderAndCannotCrossHeldOrInFlightRows() throws {
    let second = item.replacingOccurrences(of: "first", with: "second")
    let third = item.replacingOccurrences(of: "first", with: "third")
    let input = #"{"revision":2,"items":[\#(item),\#(second),\#(third)]}"#
    let rows = try JSONDecoder().decode(AccountQueueSnapshot.self, from: Data(input.utf8)).items
    XCTAssertEqual(FollowUpQueue.move("first", onto: "second", in: rows), .move(beforeId: "third"))
    XCTAssertEqual(FollowUpQueue.move("third", onto: "first", in: rows), .move(beforeId: "first"))
    XCTAssertEqual(FollowUpQueue.move("first", onto: "third", in: rows), .move(beforeId: nil))
    XCTAssertNil(FollowUpQueue.move("second", onto: "second", in: rows))
    let held = input.replacingOccurrences(of: second, with: second.replacingOccurrences(of: "false", with: "true"))
    let locked = try JSONDecoder().decode(AccountQueueSnapshot.self, from: Data(held.utf8)).items
    XCTAssertNil(FollowUpQueue.move("first", onto: "third", in: locked))
    XCTAssertTrue(rows.indices.allSatisfy { FollowUpQueue.draggable($0, in: rows) })
    XCTAssertFalse(locked.indices.contains { FollowUpQueue.draggable($0, in: locked) })
    XCTAssertFalse(FollowUpQueue.draggable(0, in: [rows[0]]))
    let request = AccountQueueRequest(hostId: UUID(), sessionId: 1, id: "first", revision: 2, action: .move(beforeId: nil))
    let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as? [String: Any]
    XCTAssertTrue(encoded?["beforeId"] is NSNull)
    XCTAssertEqual(encoded?["op"] as? String, "move")
    XCTAssertFalse(FollowUpQueue.validEdit(" ", item: rows[0]))
    XCTAssertFalse(FollowUpQueue.validEdit(String(repeating: "👾", count: 4001), item: rows[0]))
  }

  func testFollowUpEnqueuesViaTheAccountAndRejectsStaleEdits() async throws {
    let host = Mac("Studio", online: true, sessions: [1, 2])
    let world = PhoneWorld([host])
    try await world.start()
    let phone = world.workbench!
    defer { phone.stop() }
    phone.select(host: host.id, session: 1)
    let selection = try XCTUnwrap(phone.selection)
    let channel = try await world.transport.channel()
    phone.setDraft("Run $mcpfs", for: selection)
    phone.composer.choose("mcpfs", for: selection, text: phone.draft(for: selection))
    let send = Task { await phone.send(delivery: .followUp) }
    let commands = try await channel.nextRequest("axo.remote.session.commands")
    channel.reply(to: commands.id, result: #"{"commands":[{"name":"skill:mcpfs","source":"skill"}]}"#)
    let list = try await channel.nextRequest("axo.client.queue")
    XCTAssertEqual(list.params["op"] as? String, "list")
    channel.reply(to: list.id, result: #"{"revision":3,"items":[]}"#)
    let enqueue = try await channel.nextRequest("axo.client.queue")
    XCTAssertEqual(enqueue.params["op"] as? String, "enqueue")
    XCTAssertEqual(enqueue.hostID, host.id.uuidString.lowercased())
    XCTAssertEqual(enqueue.params["revision"] as? Int, 3)
    XCTAssertEqual(enqueue.params["skill"] as? String, "mcpfs")
    XCTAssertEqual(enqueue.params["text"] as? String, "Run $mcpfs")
    channel.reply(to: enqueue.id, result: #"{"revision":4,"items":[\#(item)]}"#)
    let outcome = await send.value
    XCTAssertEqual(outcome, .sent)
    XCTAssertEqual(world.creations.prompts, [])
    XCTAssertEqual(phone.draft(for: selection), "")
    let queue = try XCTUnwrap(phone.followUps)
    XCTAssertEqual(queue.snapshot?.items.first?.text, "verify")
    let edit = Task { await queue.change(.edit, id: "first", revision: 4) }
    let request = try await channel.nextRequest("axo.client.queue")
    XCTAssertEqual(request.params["op"] as? String, "edit")
    channel.reply(to: request.id, error: -32009, message: "Queue changed")
    let refresh = try await channel.nextRequest("axo.client.queue")
    channel.reply(to: refresh.id, result: #"{"revision":5,"items":[]}"#)
    let saved = await edit.value
    XCTAssertFalse(saved)
    XCTAssertNotNil(queue.failure)
    XCTAssertEqual(queue.snapshot?.revision, 5)
    channel.notify("axo.client.queue.changed", #"{"hostId":"\#(host.id)","sessionId":"\#(SessionID(integerLiteral: 1))","revision":6}"#)
    let read = try await channel.nextRequest("axo.client.queue")
    phone.select(host: host.id, session: 2)
    channel.reply(to: read.id, result: #"{"revision":6,"items":[\#(item)]}"#)
    try await eventually { queue.snapshot?.revision == 6 }
    XCTAssertNil(phone.followUps)
  }

  func testOnlyExplicitSkillsExpandAndAStaleCatalogNeverDispatches() async throws {
    let host = Mac("Studio", online: true, sessions: [1])
    let world = PhoneWorld([host])
    try await world.start()
    let phone = world.workbench!
    defer { phone.stop() }
    phone.select(host: host.id, session: 1)
    let selection = try XCTUnwrap(phone.selection)
    let channel = try await world.transport.channel()
    let text = "Run $mcpfs"
    phone.setDraft(text, for: selection)
    _ = await phone.send()
    XCTAssertEqual(world.creations.prompts, [text])
    phone.setDraft(text, for: selection)
    phone.composer.choose("mcpfs", for: selection, text: text)
    let send = Task { await phone.send() }
    let commands = try await channel.nextRequest("axo.remote.session.commands")
    channel.reply(to: commands.id, result: #"{"commands":[{"name":"mcpfs","source":"skill"}]}"#)
    let outcome = await send.value
    XCTAssertEqual(outcome, .sent)
    XCTAssertEqual(world.creations.prompts, [text, "/skill:mcpfs " + text])
    phone.setDraft(text, for: selection)
    phone.composer.choose("mcpfs", for: selection, text: text)
    let failed = Task { await phone.send() }
    let recheck = try await channel.nextRequest("axo.remote.session.commands")
    channel.reply(to: recheck.id, result: #"{"commands":[]}"#)
    let rejected = await failed.value
    XCTAssertEqual(rejected, .failed)
    XCTAssertEqual(phone.draft(for: selection), text)
    XCTAssertEqual(phone.composer.skill(for: selection), "mcpfs")
    XCTAssertEqual(world.creations.prompts.count, 2)
  }
}
