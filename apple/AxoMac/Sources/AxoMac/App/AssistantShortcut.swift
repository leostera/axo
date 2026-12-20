import AppKit
import Carbon.HIToolbox
import IOKit.hidsystem
import Observation

enum AssistantTalkKey: String, CaseIterable {
  case rightOption, leftOption, rightControl, leftControl, rightCommand, off

  var title: String {
    switch self {
    case .rightOption: "Right Option (⌥)"
    case .leftOption: "Left Option (⌥)"
    case .rightControl: "Right Control (⌃)"
    case .leftControl: "Left Control (⌃)"
    case .rightCommand: "Right Command (⌘)"
    case .off: "Off"
    }
  }

  // A family flag alone stays set when both keys are down. Disallow the opposite side.
  var binding: (code: Int, flag: CGEventFlags, opposite: Int32)? {
    switch self {
    case .rightOption: (kVK_RightOption, .maskAlternate, NX_DEVICELALTKEYMASK)
    case .leftOption: (kVK_Option, .maskAlternate, NX_DEVICERALTKEYMASK)
    case .rightControl: (kVK_RightControl, .maskControl, NX_DEVICELCTLKEYMASK)
    case .leftControl: (kVK_Control, .maskControl, NX_DEVICERCTLKEYMASK)
    case .rightCommand: (kVK_RightCommand, .maskCommand, NX_DEVICELCMDKEYMASK)
    case .off: nil
    }
  }
}

/// Recognizes both push-to-talk (sustained solo hold -> clean release) and hands-free open-mic
/// (clean solo double-tap to start, solo tap to send/stop, Escape or system interrupt to cancel).
struct AssistantKeyHold {
  static let doubleTapWindow: Duration = .milliseconds(400)

  enum Event: Equatable {
    case flags(code: Int, flags: CGEventFlags)
    case held
    case escape
    case nonModifierInput
    case interrupt
  }

  enum Action: Equatable {
    case arm
    case disarm
    case beginHold
    case sendHold
    case cancelHold
    case toggleOpenMic
    case sendOpenMic
    case cancelOpenMic
  }

  private enum Phase { case idle, pending, holding }
  private var phase = Phase.idle
  private var lastTapRelease: Duration?
  private var openMicKeyDown = false

  mutating func handle(
    _ event: Event,
    key: AssistantTalkKey,
    at now: Duration = .zero,
    openMicActive: Bool = false
  ) -> Action? {
    guard let binding = key.binding else {
      let previousPhase = phase
      phase = .idle
      lastTapRelease = nil
      openMicKeyDown = false
      if openMicActive { return .cancelOpenMic }
      switch previousPhase {
      case .idle: return nil
      case .pending: return .disarm
      case .holding: return .cancelHold
      }
    }

    if openMicActive {
      phase = .idle
      lastTapRelease = nil
      switch event {
      case .escape, .interrupt:
        openMicKeyDown = false
        return .cancelOpenMic
      case .nonModifierInput:
        openMicKeyDown = false
        return nil
      case .flags(let code, let flags) where code == binding.code:
        let modifiers = Self.activeModifiers(from: flags)
        if modifiers == binding.flag && flags.rawValue & UInt64(binding.opposite) == 0 {
          openMicKeyDown = true
          return nil
        }
        if modifiers.isEmpty && openMicKeyDown {
          openMicKeyDown = false
          return .sendOpenMic
        }
        openMicKeyDown = false
        return nil
      case .flags:
        openMicKeyDown = false
        return nil
      case .held:
        return nil
      }
    }

    openMicKeyDown = false
    switch event {
    case .flags(let code, let flags) where code == binding.code:
      let modifiers = Self.activeModifiers(from: flags)
      if modifiers == binding.flag && flags.rawValue & UInt64(binding.opposite) == 0 {
        guard phase == .idle else { return nil }
        phase = .pending
        return .arm
      }
      if modifiers.isEmpty {
        switch phase {
        case .holding:
          phase = .idle
          lastTapRelease = nil
          return .sendHold
        case .pending:
          phase = .idle
          if let previous = lastTapRelease, now >= previous, now - previous <= Self.doubleTapWindow {
            lastTapRelease = nil
            return .toggleOpenMic
          }
          lastTapRelease = now
          return .disarm
        case .idle:
          return nil
        }
      }
    case .held:
      guard phase == .pending else { return nil }
      phase = .holding
      lastTapRelease = nil
      return .beginHold
    default:
      break
    }

    lastTapRelease = nil
    defer { phase = .idle }
    switch phase {
    case .idle: return nil
    case .pending: return .disarm
    case .holding: return .cancelHold
    }
  }

  private static func activeModifiers(from flags: CGEventFlags) -> CGEventFlags {
    flags.intersection([.maskAlternate, .maskShift, .maskControl, .maskCommand, .maskSecondaryFn])
  }
}

/// One passive listener for the app lifetime. Only modifier changes identify the talk key.
/// A non-modifier press or click abandons a hold gesture; Escape cancels hold or open-mic.
@MainActor @Observable
final class AssistantShortcut: NSObject {
  static let shared = AssistantShortcut()
  private(set) var key: AssistantTalkKey
  private(set) var global = false
  @ObservationIgnored private weak var askAxo: AskAxoController?
  @ObservationIgnored private var hold = AssistantKeyHold()
  @ObservationIgnored private let startInstant = ContinuousClock.now
  @ObservationIgnored private var timer: Task<Void, Never>?
  @ObservationIgnored private var tap: CFMachPort?
  @ObservationIgnored private var localMonitor: Any?

  private override init() {
    key = UserDefaults.standard.string(forKey: AxoPreferenceKey.assistantTalkKey)
      .flatMap(AssistantTalkKey.init(rawValue:)) ?? .rightOption
    super.init()
  }

  func install(_ askAxo: AskAxoController) {
    self.askAxo = askAxo
    refresh()
    let center = NotificationCenter.default
    center.addObserver(self, selector: #selector(refresh), name: NSApplication.didBecomeActiveNotification, object: nil)
    center.addObserver(self, selector: #selector(resigned), name: NSApplication.didResignActiveNotification, object: nil)
    let workspace = NSWorkspace.shared.notificationCenter
    for name in [NSWorkspace.willSleepNotification, NSWorkspace.sessionDidResignActiveNotification,
                 NSWorkspace.screensDidSleepNotification] {
      workspace.addObserver(self, selector: #selector(interrupt), name: name, object: nil)
    }
  }

  func setKey(_ choice: AssistantTalkKey) {
    guard key != choice else { return }
    interrupt()
    key = choice
    UserDefaults.standard.set(choice.rawValue, forKey: AxoPreferenceKey.assistantTalkKey)
    refresh()
  }

  func requestAccess() {
    if !CGRequestListenEventAccess(),
       let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent") {
      NSWorkspace.shared.open(url)
    }
    refresh()
  }

  @objc private func resigned() {
    if !global && !(askAxo?.isOpenMicActive ?? false) { interrupt() }
  }

  @objc private func interrupt() { receive(.interrupt) }

  @objc private func refresh() {
    guard askAxo != nil else { return }
    let enabled = key != .off
    let granted = enabled && CGPreflightListenEventAccess()
    if let tap, !granted || !CFMachPortIsValid(tap) {
      interrupt()
      CFMachPortInvalidate(tap)
      self.tap = nil
    }
    if granted && tap == nil { installTap() }
    global = tap != nil
    if let localMonitor, !enabled || global {
      NSEvent.removeMonitor(localMonitor)
      self.localMonitor = nil
    }
    if enabled && !global && localMonitor == nil {
      localMonitor = NSEvent.addLocalMonitorForEvents(
        matching: [.flagsChanged, .keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown]
      ) { [weak self] event in
        MainActor.assumeIsolated {
          switch event.type {
          case .flagsChanged:
            self?.receive(.flags(code: Int(event.keyCode), flags: CGEventFlags(rawValue: UInt64(event.modifierFlags.rawValue))))
          case .keyDown where Int(event.keyCode) == kVK_Escape:
            self?.receive(.escape)
          default:
            self?.receive(.nonModifierInput)
          }
        }
        return event
      }
    }
  }

  private func installTap() {
    let types: [CGEventType] = [.flagsChanged, .keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown]
    let mask = types.reduce(CGEventMask(0)) { $0 | (1 << $1.rawValue) }
    guard let tap = CGEvent.tapCreate(
      tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly, eventsOfInterest: mask,
      callback: { _, type, event, _ in
        MainActor.assumeIsolated {
          let shortcut = AssistantShortcut.shared
          switch type {
          case .flagsChanged:
            let code = Int(event.getIntegerValueField(.keyboardEventKeycode))
            shortcut.receive(.flags(code: code, flags: event.flags))
          case .keyDown:
            let code = Int(event.getIntegerValueField(.keyboardEventKeycode))
            shortcut.receive(code == kVK_Escape ? .escape : .nonModifierInput)
          case .tapDisabledByTimeout, .tapDisabledByUserInput:
            shortcut.receive(.interrupt)
            if let tap = shortcut.tap { CGEvent.tapEnable(tap: tap, enable: true) }
          default:
            shortcut.receive(.nonModifierInput)
          }
        }
        return Unmanaged.passUnretained(event)
      }, userInfo: nil
    ), let source = CFMachPortCreateRunLoopSource(nil, tap, 0) else { return }
    self.tap = tap
    CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
    CGEvent.tapEnable(tap: tap, enable: true)
  }

  private func receive(_ event: AssistantKeyHold.Event) {
    let elapsed = startInstant.duration(to: .now)
    let openMicActive = askAxo?.isOpenMicActive ?? false
    switch hold.handle(event, key: key, at: elapsed, openMicActive: openMicActive) {
    case .arm:
      timer = Task { [weak self] in
        // Let normal shortcuts such as Option-Space pass without opening the microphone.
        try? await Task.sleep(for: .milliseconds(220))
        guard !Task.isCancelled, let self, let binding = key.binding else { return }
        @MainActor func stillDown() -> Bool {
          if global { return CGEventSource.keyState(.combinedSessionState, key: CGKeyCode(binding.code)) }
          return NSEvent.modifierFlags.rawValue & UInt(binding.flag.rawValue) != 0
        }
        guard stillDown() else { interrupt(); return }
        receive(.held)
        // Allow time for the key-up event to arrive. A lost release can only cancel.
        var missed = false
        while !Task.isCancelled {
          try? await Task.sleep(for: .milliseconds(250))
          guard !Task.isCancelled else { return }
          if stillDown() { missed = false }
          else if missed { interrupt() }
          else { missed = true }
        }
      }
    case .disarm:
      timer?.cancel()
    case .beginHold:
      askAxo?.beginHoldDictation()
    case .sendHold:
      timer?.cancel()
      askAxo?.endHoldDictation()
    case .cancelHold:
      timer?.cancel()
      askAxo?.cancelDictation()
    case .toggleOpenMic:
      timer?.cancel()
      askAxo?.toggleOpenMic()
    case .sendOpenMic:
      timer?.cancel()
      askAxo?.sendOpenMic()
    case .cancelOpenMic:
      timer?.cancel()
      askAxo?.cancelDictation()
    case nil:
      break
    }
  }
}
