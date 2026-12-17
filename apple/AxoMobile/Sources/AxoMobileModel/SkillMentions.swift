import AxoProtocol
import Foundation

/// The token grammar is shared with packages/axo-api/src/skill-mention.ts. Offsets are
/// UTF-16, as in UITextView. A dollar sign alone never selects a skill for delivery.
public enum SkillMentions {
  public struct Token: Equatable, Sendable {
    public let range: NSRange
    public let query: String

    public func inserting(_ name: String, in text: String) -> (text: String, caret: Int) {
      let original = text as NSString
      let prefix = original.substring(to: range.location) + "$" + name
      let suffix = original.substring(from: NSMaxRange(range))
      return (prefix + (suffix.isEmpty ? " " : suffix),
        prefix.utf16.count + (suffix.isEmpty || suffix.first == " " ? 1 : 0))
    }
  }

  private static let start = try! NSRegularExpression(pattern: #"(?:^|[\s(\[{])\$([\p{L}\p{N}_.:-]*)\z"#)
  private static let rest = try! NSRegularExpression(pattern: #"^[\p{L}\p{N}_.:-]*"#)
  private static let trailing = try! NSRegularExpression(pattern: #"[.:]+\z"#)
  private static let reserved = try! NSRegularExpression(pattern: #"^(?:[0-9.]+|[A-Z_][A-Z_0-9]*)\z"#)
  private static let name = try! NSRegularExpression(pattern: #"^[\p{L}\p{N}_-]+(?:[.:][\p{L}\p{N}_-]+)*\z"#)
  private static let expansion = try! NSRegularExpression(
    pattern: #"^<skill name="([^"\n]+)" location="[^"\n]+">\nReferences are relative to [^\n]+\.\n\n"#)

  private static func whole(_ text: String) -> NSRange { NSRange(location: 0, length: text.utf16.count) }

  private static func token(in text: String, caret: Int) -> Token? {
    let string = text as NSString
    guard caret > 0, caret <= string.length else { return nil }
    let before = string.substring(to: caret)
    guard let match = start.firstMatch(in: before, range: whole(before)),
      before.components(separatedBy: "```").count % 2 != 0,
      before.split(separator: "\n", omittingEmptySubsequences: false).last?.filter({ $0 == "`" }).count.isMultiple(of: 2) == true
    else { return nil }
    let query = (before as NSString).substring(with: match.range(at: 1))
    let after = string.substring(from: caret)
    let end = rest.rangeOfFirstMatch(in: after, range: whole(after))
    let raw = query + (after as NSString).substring(with: end)
    let length = trailing.stringByReplacingMatches(in: raw, range: whole(raw), withTemplate: "").utf16.count
    guard length >= query.utf16.count else { return nil }
    return Token(range: NSRange(location: match.range(at: 1).location - 1, length: length + 1), query: query)
  }

  public static func query(in text: String, selection: NSRange) -> Token? {
    guard selection.length == 0, let token = token(in: text, caret: selection.location) else { return nil }
    let word = String((text as NSString).substring(with: token.range).dropFirst())
    return reserved.firstMatch(in: word, range: whole(word)) == nil ? token : nil
  }

  public static func mentions(_ skill: String, in text: String) -> Bool {
    guard valid(skill) else { return false }
    let string = text as NSString
    var remaining = whole(text)
    while remaining.length > 0 {
      let match = string.range(of: "$" + skill, options: .literal, range: remaining)
      if match.location == NSNotFound { return false }
      let end = NSMaxRange(match)
      if token(in: text, caret: end)?.range == match { return true }
      remaining = NSRange(location: end, length: string.length - end)
    }
    return false
  }

  private static func valid(_ value: String) -> Bool {
    value.utf16.count <= 256 && name.firstMatch(in: value, range: whole(value)) != nil
  }

  public static func prompt(_ text: String, skill: String?) -> String {
    guard let skill, mentions(skill, in: text) else { return text }
    return "/skill:\(skill) " + text
  }

  /// Fold only Pi's own wrapper around a prompt that contains its matching token.
  public static func expanded(_ text: String) -> (name: String, prompt: String)? {
    guard let match = expansion.firstMatch(in: text, range: whole(text)),
      let header = Range(match.range, in: text),
      let end = text.range(of: "\n</skill>\n\n", range: header.upperBound..<text.endIndex)
    else { return nil }
    let skill = (text as NSString).substring(with: match.range(at: 1))
    let prompt = String(text[end.upperBound...])
    return mentions(skill, in: prompt) ? (skill, prompt) : nil
  }

  public static func skillName(_ command: PiCommand) -> String {
    command.name.hasPrefix("skill:") ? String(command.name.dropFirst(6)) : command.name
  }

  /// An extension with the same command takes precedence in Pi and must never appear as a skill.
  public static func matching(_ commands: [PiCommand], query: String) -> [PiCommand] {
    let extensions = Set(commands.filter { $0.source == .extension }.map(\.name))
    let query = query.lowercased()
    var seen = Set<String>()
    var ranks = [[PiCommand]](repeating: [], count: 5)
    for command in commands where command.source == .skill {
      let skill = skillName(command)
      guard valid(skill), !extensions.contains("skill:" + skill), seen.insert(skill).inserted else { continue }
      let lower = skill.lowercased()
      if lower == query { ranks[0].append(command) }
      else if lower.hasPrefix(query) { ranks[1].append(command) }
      else if lower.contains(query) { ranks[2].append(command) }
      else {
        var wanted = query[...]
        for character in lower where wanted.first == character { wanted = wanted.dropFirst() }
        if wanted.isEmpty { ranks[3].append(command) }
        else if command.description.lowercased().contains(query) { ranks[4].append(command) }
      }
    }
    return ranks.flatMap { $0 }
  }
}
