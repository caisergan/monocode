import CoreText
import UIKit

struct TranscriptPixel: Equatable, Decodable {
  let x: CGFloat
  let y: CGFloat
  let w: CGFloat
  let h: CGFloat
  let fill: String
}

/// The same provider, Hugeicons and Material file artwork as the React UI.
/// Decoded once on the layout worker; visible views only draw cached images.
final class TranscriptArtwork {
  static let shared = TranscriptArtwork()
  private let images: [String: String]
  private let names: [String: String]
  private let extensions: [String: String]
  private let monochrome: Set<String>
  private let cache = NSCache<NSString, UIImage>()
  private class BundleAnchor: NSObject {}

  private init() {
    let host = Bundle(for: BundleAnchor.self)
    let bundle =
      host.url(forResource: "MonocodeTranscriptAssets", withExtension: "bundle")
      .flatMap(Bundle.init(url:)) ?? Bundle.main
    let url = bundle.url(forResource: "transcript-artwork", withExtension: "json")
    let data = url.flatMap { try? Data(contentsOf: $0) }
    let json = data.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any] ?? [:]
    images = json["images"] as? [String: String] ?? [:]
    names = json["names"] as? [String: String] ?? [:]
    extensions = json["extensions"] as? [String: String] ?? [:]
    monochrome = Set(json["monochromeProviders"] as? [String] ?? [])
    cache.totalCostLimit = 3 * 1024 * 1024
  }
  func image(_ name: String) -> UIImage? {
    let key = name as NSString
    if let image = cache.object(forKey: key) { return image }
    guard let encoded = images[name], let data = Data(base64Encoded: encoded),
      let image = UIImage(data: data, scale: 3)
    else { return nil }
    let template =
      name.hasPrefix("icon:")
      || (name.hasPrefix("provider:") && monochrome.contains(String(name.dropFirst(9))))
    let result = image.withRenderingMode(template ? .alwaysTemplate : .alwaysOriginal)
    cache.setObject(result, forKey: key, cost: 48 * 48 * 4)
    return result
  }
  func file(_ name: String) -> String {
    let lower = name.lowercased()
    if let match = names[lower] { return "file:" + match }
    let parts = lower.split(separator: ".", omittingEmptySubsequences: false)
    if parts.count > 1 {
      for index in 1..<parts.count {
        if let match = extensions[parts[index...].joined(separator: ".")] { return "file:" + match }
      }
    }
    return "file:file"
  }
  /// The language aliases used by desktop AgentMarkdown and mobile codeFence.ts.
  static func codeFileName(_ language: String) -> String {
    let key = language.lowercased()
    let aliases = [
      "bash": "sh", "c++": "cpp", "csharp": "cs", "javascript": "js",
      "markdown": "md", "python": "py", "ruby": "rb", "rust": "rs",
      "shell": "sh", "typescript": "ts", "yml": "yaml", "zsh": "sh",
    ]
    return "code." + (aliases[key] ?? key)
  }
  private static let fileLocationPattern =
    #"(?::(?:\d+(?:(?::|-)\d+)?|L\d+(?::C?\d+|-L?\d+)?)|#L\d+(?:-L?\d+|(?:C|:C?)\d+)?)$"#
  private static let colonLocationPattern =
    #"^(?:\d+(?:(?::|-)\d+)?|L\d+(?::C?\d+|-L?\d+)?)$"#

  private static func isExtensionlessFileName(_ name: String) -> Bool {
    ["dockerfile", "makefile", "gemfile", "license"].contains(name.lowercased())
  }

  private static func isFileName(_ name: String) -> Bool {
    guard !name.isEmpty, name != ".", name != ".." else { return false }
    if isExtensionlessFileName(name) { return true }
    guard name.contains("."), let ext = name.split(separator: ".").last else { return false }
    return String(ext).range(
      of: #"^[a-z][a-z0-9+-]{0,11}$"#, options: [.regularExpression, .caseInsensitive]) != nil
  }

  static func isFileLink(_ raw: String) -> Bool {
    let url = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !url.isEmpty, !url.hasPrefix("#"), !url.hasPrefix("?") else { return false }
    let lower = url.lowercased()
    if lower.hasPrefix("http://") || lower.hasPrefix("https://") || lower.hasPrefix("mailto:") {
      return false
    }
    if url.contains("://") {
      return lower.hasPrefix("file://") || lower.hasPrefix("remote://")
    }
    if let colon = url.firstIndex(of: ":") {
      let scheme = String(url[..<colon])
      let rest = String(url[url.index(after: colon)...])
      if scheme.count > 1,
        scheme.range(of: #"^[a-z][a-z0-9+.-]*$"#, options: [.regularExpression, .caseInsensitive])
          != nil
      {
        let looksLikeFile = scheme.contains(".") || isExtensionlessFileName(scheme)
        let hasLocation =
          rest.range(of: colonLocationPattern, options: .regularExpression) != nil
        if !(looksLikeFile && hasLocation) { return false }
      }
    }
    return true
  }

  static func fileTargetName(_ raw: String) -> String? {
    var value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if value.lowercased().hasPrefix("file://") {
      value = String(value.dropFirst("file://".count))
      if value.hasPrefix("localhost/") {
        value = String(value.dropFirst("localhost".count))
      }
    }
    if let hash = value.lastIndex(of: "#") {
      let prefix = value[..<hash]
      if !prefix.isEmpty, prefix.last != "/", prefix.last != "\\" {
        value = String(prefix)
      }
    }
    value = value.replacingOccurrences(
      of: fileLocationPattern, with: "", options: .regularExpression)
    guard let name = value.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init),
      !name.isEmpty
    else { return nil }
    return name.removingPercentEncoding ?? name
  }

  static func fileLinkChipName(label: String, url: String) -> String? {
    guard isFileLink(url) else { return nil }
    let targetName = fileTargetName(url)
    let targetIsFile = targetName.map { isFileName($0) || shared.file($0) != "file:file" } ?? false
    if let inline = inlineFileName(label) {
      if let targetName, targetIsFile, shared.file(targetName) != "file:file" {
        return targetName
      }
      return inline
    }
    guard let targetName, targetIsFile else { return nil }
    let text = label.trimmingCharacters(in: .whitespacesAndNewlines)
    let hasLocation = text.range(of: fileLocationPattern, options: .regularExpression) != nil
    let stripped = text.replacingOccurrences(
      of: fileLocationPattern, with: "", options: .regularExpression)
    guard !stripped.isEmpty, stripped.last != "/", stripped.last != "\\" else { return nil }
    if let labelName = stripped.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(
      String.init), labelName.lowercased() == targetName.lowercased()
    {
      return targetName
    }
    if hasLocation, text.count <= 240,
      text.rangeOfCharacter(from: .whitespacesAndNewlines) == nil, !text.contains("://")
    {
      return targetName
    }
    return nil
  }

  static func inlineFileName(_ value: String) -> String? {
    let text = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty, text.count <= 240, !text.contains("://"),
      text.rangeOfCharacter(from: .whitespacesAndNewlines) == nil
    else { return nil }
    let path = text.replacingOccurrences(
      of: fileLocationPattern, with: "", options: .regularExpression)
    guard let name = path.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init),
      name.range(of: #"^[\w%@+().-]+$"#, options: .regularExpression) != nil
    else { return nil }
    return isFileName(name) ? name : nil
  }
}

/// CoreText owns this small attachment through its run delegate.
final class TranscriptInlineIcon {
  let image: UIImage?
  let size: CGFloat
  init(_ image: UIImage?, size: CGFloat) {
    self.image = image
    self.size = size
  }
  func delegate() -> CTRunDelegate {
    var callbacks = CTRunDelegateCallbacks(
      version: kCTRunDelegateVersion1,
      dealloc: { Unmanaged<TranscriptInlineIcon>.fromOpaque($0).release() },
      getAscent: { Unmanaged<TranscriptInlineIcon>.fromOpaque($0).takeUnretainedValue().size - 2 },
      getDescent: { _ in 2 },
      getWidth: { Unmanaged<TranscriptInlineIcon>.fromOpaque($0).takeUnretainedValue().size + 4 })
    return CTRunDelegateCreate(&callbacks, Unmanaged.passRetained(self).toOpaque())!
  }
}

extension NSAttributedString.Key {
  static let transcriptIcon = NSAttributedString.Key("MonocodeTranscriptIcon")
}
