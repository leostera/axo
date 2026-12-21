import Foundation

/// An AVL index, owned by the main-actor directory. Reference nodes intentionally avoid
/// Array/Dictionary copy-on-write when a visible snapshot outlives the next directory tick.
/// Insert/remove: O(log n); a window: O(log n + count). No flattening during mutation.
final class DirectoryOrder<Key: Comparable> {
  private final class Node {
    var key: Key
    var left: Node?
    var right: Node?
    var height = 1
    var count = 1
    init(_ key: Key) { self.key = key }
    func refresh() {
      height = 1 + max(left?.height ?? 0, right?.height ?? 0)
      count = 1 + (left?.count ?? 0) + (right?.count ?? 0)
    }
  }
  private var root: Node?
  var count: Int { root?.count ?? 0 }
  var first: Key? {
    var node = root
    while let left = node?.left { node = left }
    return node?.key
  }
  /// Cold snapshots build an already-balanced tree directly, without N rotations.
  func replace(with keys: [Key]) { replace(sorted: keys.sorted()) }

  /// Reuse another maintained index's ordering during cold projection construction.
  func replace(sorted: [Key]) {
    func build(_ lower: Int, _ upper: Int) -> Node? {
      guard lower < upper else { return nil }
      let middle = lower + (upper - lower) / 2
      let node = Node(sorted[middle])
      node.left = build(lower, middle)
      node.right = build(middle + 1, upper)
      node.refresh()
      return node
    }
    root = build(0, sorted.count)
  }
  func insert(_ key: Key) { root = insert(key, into: root) }
  func remove(_ key: Key) { root = remove(key, from: root) }
  func window(offset: Int = 0, limit: Int) -> [Key] {
    var result: [Key] = []
    collect(root, offset: max(0, offset), limit: max(0, limit), into: &result)
    return result
  }
  private func collect(_ node: Node?, offset: Int, limit: Int, into result: inout [Key]) {
    guard let node, limit > 0, result.count < limit else { return }
    let leftCount = node.left?.count ?? 0
    if offset < leftCount { collect(node.left, offset: offset, limit: limit, into: &result) }
    if offset <= leftCount, result.count < limit { result.append(node.key) }
    if result.count < limit { collect(node.right, offset: max(0, offset - leftCount - 1), limit: limit, into: &result) }
  }
  private func rotateLeft(_ node: Node) -> Node {
    let next = node.right!
    node.right = next.left
    next.left = node
    node.refresh(); next.refresh()
    return next
  }
  private func rotateRight(_ node: Node) -> Node {
    let next = node.left!
    node.left = next.right
    next.right = node
    node.refresh(); next.refresh()
    return next
  }
  private func balance(_ node: Node) -> Node {
    node.refresh()
    let skew = (node.left?.height ?? 0) - (node.right?.height ?? 0)
    if skew > 1 {
      if (node.left?.left?.height ?? 0) < (node.left?.right?.height ?? 0) { node.left = rotateLeft(node.left!) }
      return rotateRight(node)
    }
    if skew < -1 {
      if (node.right?.right?.height ?? 0) < (node.right?.left?.height ?? 0) { node.right = rotateRight(node.right!) }
      return rotateLeft(node)
    }
    return node
  }
  private func insert(_ key: Key, into node: Node?) -> Node {
    guard let node else { return Node(key) }
    if key < node.key { node.left = insert(key, into: node.left) }
    else if node.key < key { node.right = insert(key, into: node.right) }
    else { return node }
    return balance(node)
  }
  private func remove(_ key: Key, from node: Node?) -> Node? {
    guard let node else { return nil }
    if key < node.key { node.left = remove(key, from: node.left) }
    else if node.key < key { node.right = remove(key, from: node.right) }
    else {
      guard let right = node.right else { return node.left }
      guard node.left != nil else { return right }
      var successor = right
      while let left = successor.left { successor = left }
      node.key = successor.key
      node.right = remove(successor.key, from: right)
    }
    return balance(node)
  }
}
