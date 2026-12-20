import AppKit
import WebKit
import XCTest

@testable import AxoMac

@MainActor
private final class StubSpeechSession: AssistantSpeechSession, @unchecked Sendable {
  private(set) var canceled = false

  func finish() async throws -> AssistantSpeechResult {
    AssistantSpeechResult(transcript: "", samples: [], hasDetectedSpeech: false)
  }

  func cancel() {
    canceled = true
  }
}

@MainActor
private final class StubSpeechEngine: AssistantSpeechEngine {
  var sessions: [StubSpeechSession] = []

  func startSession(
    configuration: AssistantSpeechConfiguration,
    onEvent: @escaping @Sendable (AssistantSpeechEvent) -> Void
  ) async throws -> any AssistantSpeechSession {
    let session = StubSpeechSession()
    sessions.append(session)
    return session
  }
}

@MainActor final class AskAxoTests: XCTestCase {
  func testEmbeddedAndBrowserOpenTheSameAccountRoute() {
    XCTAssertEqual(AskAxoView.browserURL.absoluteString, "https://axo.leostera.dev/app/assistant")
    XCTAssertEqual(AskAxoView.embeddedURL.absoluteString, "https://axo.leostera.dev/app/assistant?surface=bubble")
  }

  func testAxoAndCloudflareCanCompleteASignIn() {
    for target in [
      AskAxoView.embeddedURL.absoluteString,
      "https://axo.leostera.dev/api/auth/cloudflare/start",
      "https://dash.cloudflare.com/oauth2/auth",
      "https://axo.leostera.dev/api/auth/cloudflare/callback",
      "https://axo.leostera.dev/app",
    ] {
      XCTAssertTrue(AssistantWebView.Coordinator.allowed(URL(string: target), mainFrame: true), target)
    }
  }

  func testOtherDestinationsCannotReplaceTheAssistant() {
    for target in [
      "http://axo.leostera.dev/app/assistant",
      "https://axo.leostera.dev:444/app",
      "https://axo.leostera.dev.example.org/app",
      "https://other@dash.cloudflare.com/",
      "https://example.org/app",
      "file:///index.html", "javascript:alert(1)", "axo://auth/callback", "about:srcdoc",
    ] {
      XCTAssertFalse(AssistantWebView.Coordinator.allowed(URL(string: target), mainFrame: true), target)
    }
    XCTAssertTrue(AssistantWebView.Coordinator.allowed(URL(string: "about:srcdoc"), mainFrame: false))
    XCTAssertTrue(AssistantWebView.Coordinator.allowed(URL(string: "https://challenges.cloudflare.com"), mainFrame: false))
    XCTAssertFalse(AssistantWebView.Coordinator.allowed(URL(string: "https://challenges.cloudflare.com"), mainFrame: true))
    XCTAssertFalse(AssistantWebView.Coordinator.allowed(URL(string: "https://example.org"), mainFrame: false))
    XCTAssertFalse(AssistantWebView.Coordinator.allowed(URL(string: "file:///index.html"), mainFrame: false))
  }

  func testSignInStoreSurvivesReopeningAndIsSeparateFromTheDefaultStore() throws {
    let first = AssistantWebView.configuration()
    let id = try XCTUnwrap(first.websiteDataStore.identifier)
    XCTAssertTrue(first.websiteDataStore.isPersistent)
    XCTAssertNotEqual(id, WKWebsiteDataStore.default().identifier)
    XCTAssertEqual(id, AssistantWebView.configuration().websiteDataStore.identifier)
    XCTAssertTrue(first.userContentController.userScripts.isEmpty)
  }

  func testVoiceOnlyTargetsTheExactAssistantPage() {
    let assistant = AskAxoView.embeddedURL
    let signedIn = URL(string: "https://axo.leostera.dev/app")
    XCTAssertTrue(AssistantVoiceBridge.canDeliver(committed: assistant, current: assistant))
    XCTAssertTrue(AssistantVoiceBridge.canDeliver(committed: signedIn, current: assistant))
    XCTAssertFalse(AssistantVoiceBridge.canDeliver(committed: nil, current: assistant))
    XCTAssertFalse(AssistantVoiceBridge.canDeliver(committed: URL(string: "https://dash.cloudflare.com"), current: assistant))
    for other in [
      "https://axo.leostera.dev/app/another-chat?surface=bubble",
      "https://axo.leostera.dev/app/assistant",
      "https://axo.leostera.dev/app/assistant?surface=bubble&session=other",
      "https://dash.cloudflare.com/app/assistant?surface=bubble",
      "http://axo.leostera.dev/app/assistant?surface=bubble",
    ] {
      XCTAssertFalse(AssistantVoiceBridge.canDeliver(committed: assistant, current: URL(string: other)), other)
    }
  }

  func testWebKitPassesAudioAndPromptByValueOnlyToTheAssistant() async throws {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .nonPersistent()
    let page = WKWebView(frame: .zero, configuration: configuration)
    let bridge = AssistantVoiceBridge()
    bridge.webView = page
    defer { bridge.detach(page) }
    page.loadHTMLString("""
      <!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'">
      <script>
        window.received = [];
        window.axoAssistantVoice = async (id, text, wav) => {
          window.received.push([id, text, String(wav.length)]);
          return 'sent';
        };
      </script>
      """, baseURL: AskAxoView.embeddedURL)
    let deadline = ContinuousClock.now + .seconds(6)
    while page.isLoading || page.url == nil {
      guard ContinuousClock.now < deadline else { return XCTFail("WebKit fixture did not load") }
      try await Task.sleep(for: .milliseconds(10))
    }
    bridge.committedURL = page.url
    let text = "Ask Spock about 'seed 42'\nthen verify: \"\u{1F596}\""
    let id = UUID()
    let audio = String(repeating: "AA==", count: 640_015)
    let sent = await bridge.deliver(id: id, text: text, wav: audio)
    XCTAssertEqual(sent, .sent)
    _ = try await page.evaluateJavaScript("history.replaceState(null, '', '/app/another-chat')")
    let other = await bridge.deliver(id: UUID(), text: "Should not send", wav: "")
    XCTAssertEqual(other, .waiting)
    let received = try await page.evaluateJavaScript("window.received")
    XCTAssertEqual(received as? [[String]], [[id.uuidString, text, String(audio.count)]])
  }

  func testAskAxoControllerCoordinatesOpenMicAndCancelCleanly() async throws {
    let engine = StubSpeechEngine()
    let dictation = AssistantDictation(engine: engine, bridge: AssistantVoiceBridge()) { _, _, _ in .sent }
    let controller = AskAxoController(dictation: dictation)

    XCTAssertFalse(controller.isWindowOpen)
    XCTAssertFalse(controller.isOpenMicActive)

    dictation.toggleOpenMic()
    let deadline = ContinuousClock.now + .seconds(2)
    while dictation.state != .listening(.openMic) {
      guard ContinuousClock.now < deadline else { return XCTFail("Open mic did not start") }
      try await Task.sleep(for: .milliseconds(10))
    }
    XCTAssertTrue(controller.isOpenMicActive)

    controller.cancelDictation()
    XCTAssertFalse(controller.isOpenMicActive)
    XCTAssertEqual(dictation.state, .idle)
    XCTAssertEqual(engine.sessions.first?.canceled, true)
  }

  func testCompanionUsesUnifiedAskAxoControllerWithoutFloatingBubble() {
    let sessions = SessionsModel(client: nil)
    let engine = StubSpeechEngine()
    let dictation = AssistantDictation(engine: engine, bridge: AssistantVoiceBridge()) { _, _, _ in .sent }
    let controller = AskAxoController(dictation: dictation)
    let companion = AxoCompanion(
      sessions: sessions,
      daemonIsRunning: { false },
      askAxoController: controller
    )
    XCTAssertTrue(companion.askAxoController === controller)
    XCTAssertFalse(companion.askAxoController.isWindowOpen)
  }
}
