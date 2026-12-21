import AxoProtocol
import Foundation
import XCTest
@testable import AxoMobileModel

@MainActor
final class ComposerModelPickerTests: XCTestCase {
  private func model(_ provider: String, label: String? = nil, id: String = "shared") -> PiModel {
    PiModel(provider: provider, id: id, name: "Reasoner", thinkingLevels: [.off, .high], providerLabel: label)
  }

  func testCatalogDecodesAccountQualifiedProviderLabelsWithoutChangingRoutingIdentity() throws {
    let data = Data(#"{"provider":"anthropic:personal","providerLabel":"Anthropic · Personal","id":"shared","name":"Reasoner","thinkingLevels":["off","high"]}"#.utf8)
    let item = try JSONDecoder().decode(PiModel.self, from: data)
    XCTAssertEqual(item.providerLabel, "Anthropic · Personal")
    XCTAssertEqual(item.provider, "anthropic:personal")
    XCTAssertEqual(DraftModelChoice.providerLabel(item), "Anthropic · Personal")
    XCTAssertEqual(DraftModelChoice(model: item)?.runtime.model?.provider, "anthropic:personal")
  }

  func testOlderCatalogsWithoutLabelsRemainDecodableAndAccountDistinguishable() throws {
    let data = Data(#"{"provider":"openai:work","id":"shared","name":"Reasoner"}"#.utf8)
    let item = try JSONDecoder().decode(PiModel.self, from: data)
    XCTAssertNil(item.providerLabel)
    XCTAssertEqual(DraftModelChoice.providerLabel(item), "OpenAI · work")
    XCTAssertEqual(DraftModelChoice.providerLabel(model("anthropic")), "Anthropic")
    XCTAssertEqual(DraftModelChoice.providerName("openai-codex"), "OpenAI")
    XCTAssertEqual(DraftModelChoice.providerName("xai"), "xAI")
  }

  func testAutoLeadsCloudCatalogWithoutReorderingAccountsOrLocalCatalogs() {
    let personal = model("anthropic:personal", label: "Anthropic · Personal")
    let work = model("anthropic:work", label: "Anthropic · Work")
    let auto = model("axo-auto", id: "automodel")
    let catalog = [personal, work, auto]
    XCTAssertEqual(DraftModelChoice.ordered(catalog, cloud: true), [auto, personal, work])
    XCTAssertEqual(DraftModelChoice.ordered(catalog, cloud: false), catalog)
    XCTAssertEqual(DraftModelChoice.providerLabel(auto), "Auto · Fallback Policy")
    XCTAssertTrue(DraftModelChoice.isAuto(auto))
    XCTAssertFalse(DraftModelChoice.isAuto(model("axo-auto")))
    XCTAssertEqual(DraftModelChoice.ordered([], cloud: true), [])
  }

  func testIdenticalModelIDsFromDifferentAccountsHaveDistinctSelectionAndRowIdentity() {
    let personal = model("anthropic:personal", label: "Anthropic · Personal")
    let work = model("anthropic:work", label: "Anthropic · Work")
    XCTAssertNotEqual(DraftModelChoice.identity(personal), DraftModelChoice.identity(work))
    let selected = DraftModelChoice(model: personal)?.runtime.model
    XCTAssertTrue(personal.isModel(selected))
    XCTAssertFalse(work.isModel(selected))
    XCTAssertEqual(DraftModelChoice.providerLabel(work), "Anthropic · Work")
  }

  func testSearchMatchesProviderAccountNameAndModelTogether() {
    let personal = model("anthropic:account-a", label: "Anthropic · Personal")
    let work = model("anthropic:account-b", label: "Anthropic · Work")
    XCTAssertEqual(MobileComposer.matchingModels([personal, work], query: "anthropic work reasoner"), [work])
    XCTAssertEqual(MobileComposer.matchingModels([personal, work], query: "PERSONAL shared"), [personal])
    XCTAssertTrue(MobileComposer.matchingModels([personal], query: "work").isEmpty)
    XCTAssertEqual(MobileComposer.matchingModels([personal, work], query: "  "), [personal, work])
  }

  func testAutoIsAnExplicitRoutingChoiceWithSupportedThinking() throws {
    let auto = model("axo-auto", label: "Auto · Fallback Policy", id: "automodel")
    let choice = try XCTUnwrap(DraftModelChoice(model: auto, thinkingLevel: .high))
    XCTAssertEqual(choice.runtime.model?.provider, "axo-auto")
    XCTAssertEqual(choice.runtime.model?.id, "automodel")
    XCTAssertEqual(choice.runtime.thinkingLevel, .high)
    XCTAssertNil(DraftModelChoice(model: auto, thinkingLevel: .medium))
  }

  func testIdentityOnlyProjectModelUsesMatchingAccountCatalogName() {
    let selected = PiModelRef(provider: "openai:work", id: "shared", name: "shared")
    let other = PiModel(provider: "openai:personal", id: "shared", name: "Personal model", thinkingLevels: [])
    let actual = PiModel(provider: "openai:work", id: "shared", name: "Work reasoner", thinkingLevels: [.high])
    XCTAssertEqual(DraftModelChoice.modelName(selected, in: [other, actual]), "Work reasoner")
    XCTAssertEqual(DraftModelChoice.modelName(selected, in: nil), "shared")
    XCTAssertEqual(DraftModelChoice.modelName(selected, in: [other]), "shared")
    XCTAssertNil(DraftModelChoice.modelName(nil, in: [actual]))
    XCTAssertEqual(DraftModelChoice.modelName(
      PiModelRef(provider: "axo-auto", id: "automodel", name: "automodel"), in: nil), "Auto")
  }

  func testProjectIntentPreservesThinkingUntilFreshSessionCatalogAdmission() {
    let reference = PiModelRef(provider: "openai:work", id: "future-model", name: "Future model")
    let choice = DraftModelChoice(projectModel: reference, thinkingLevel: .high)
    XCTAssertEqual(choice.runtime.model, reference)
    XCTAssertEqual(choice.thinkingLevel, .high)
    XCTAssertNil(DraftModelChoice(projectModel: reference).thinkingLevel)
  }
}
