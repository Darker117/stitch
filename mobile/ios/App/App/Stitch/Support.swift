import Foundation
import Capacitor

/// An error with a message that is safe to show in the UI; `code` lets the web side react (same codes as Android's
/// device/Errors.kt).
struct DeviceError: Error, LocalizedError {
    let message: String
    let code: String

    init(_ message: String, _ code: String = "ERROR") {
        self.message = message
        self.code = code
    }

    var errorDescription: String? { message }

    static let canceledCode = "CANCELED"
    static func canceled(_ what: String = "Canceled") -> DeviceError { DeviceError(what, canceledCode) }
    static func bad(_ what: String) -> DeviceError { DeviceError(what, "BAD_REQUEST") }
    static func outOfMemory(_ backend: String) -> DeviceError {
        DeviceError("Out of memory while running on the \(backend == "gpu" ? "GPU" : "CPU"). Close other apps or pick a smaller model.", "OOM")
    }
    static func unsupported(_ what: String) -> DeviceError { DeviceError(what, "BACKEND_UNAVAILABLE") }
}

extension CAPPluginCall {
    /// JSON numbers arrive as Int, Double or NSNumber depending on their value.
    func number(_ key: String) -> Double? {
        switch options[key] {
        case let v as NSNumber: return v.doubleValue
        case let v as Double: return v
        case let v as Int: return Double(v)
        default: return nil
        }
    }

    func int(_ key: String) -> Int? { number(key).map { Int($0.rounded()) } }

    func string(_ key: String) -> String? { options[key] as? String }

    func bool(_ key: String) -> Bool? {
        switch options[key] {
        case let v as Bool: return v
        case let v as NSNumber: return v.boolValue
        default: return nil
        }
    }

    func object(_ key: String) -> [String: Any]? { options[key] as? [String: Any] }

    func array(_ key: String) -> [Any]? { options[key] as? [Any] }

    func stringArray(_ key: String) -> [String] { (array(key) ?? []).compactMap { $0 as? String } }

    /// Rejects with a DeviceError's message and code, or anything else's description.
    func fail(_ error: Error) {
        if let e = error as? DeviceError {
            reject(e.message, e.code)
        } else {
            let text = (error as NSError).localizedDescription
            reject(String(text.prefix(600)), "ERROR", error)
        }
    }
}

/// A queue that runs one job at a time in the background (Android's single-thread executors).
final class SerialWorker {
    private let queue: DispatchQueue

    init(_ label: String, qos: DispatchQoS = .userInitiated) {
        queue = DispatchQueue(label: label, qos: qos)
    }

    func run(_ call: CAPPluginCall, _ block: @escaping () throws -> Void) {
        queue.async {
            do { try block() } catch { call.fail(error) }
        }
    }

    func sync<T>(_ block: () throws -> T) rethrows -> T { try queue.sync(execute: block) }

    func async(_ block: @escaping () -> Void) { queue.async(execute: block) }
}

enum Paths {
    /// Application Support (never shown in the Files app; excluded from iCloud backups where it holds big files).
    static var support: URL {
        let url = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    static var caches: URL { FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0] }

    static var documents: URL { FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0] }

    /// The app's own container (everything a file path from this app may point into).
    static var container: URL { URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true) }

    static func excludeFromBackup(_ url: URL) {
        var u = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? u.setResourceValues(values)
    }

    /// A file path the web side sent (maybe a file:// URL, maybe from before an app update moved the container).
    static func local(_ raw: String) -> URL {
        var path = raw
        if path.hasPrefix("file://") { path = URL(string: path)?.path ?? String(path.dropFirst(7)) }
        path = path.removingPercentEncoding ?? path
        return URL(fileURLWithPath: rebase(path))
    }

    /// iOS moves the app's container (a new UUID in its path) when the app is reinstalled or updated; paths saved
    /// before that point at the old one. Re-root them in the current container.
    static func rebase(_ path: String) -> String {
        let home = NSHomeDirectory()
        if path.hasPrefix(home) { return path }
        let pattern = "^(/private)?/var/mobile/Containers/Data/Application/[0-9A-Fa-f-]{36}"
        guard let re = try? NSRegularExpression(pattern: pattern),
              let m = re.firstMatch(in: path, range: NSRange(path.startIndex..., in: path)),
              let r = Range(m.range, in: path) else { return path }
        return home + path[r.upperBound...]
    }

    static func isInsideContainer(_ url: URL) -> Bool {
        let p = url.standardizedFileURL.resolvingSymlinksInPath().path
        let roots = [container, caches, URL(fileURLWithPath: NSTemporaryDirectory())].map { $0.standardizedFileURL.resolvingSymlinksInPath().path }
        return roots.contains { p == $0 || p.hasPrefix($0.hasSuffix("/") ? $0 : $0 + "/") }
    }
}

extension Double {
    func rounded(to places: Int) -> Double {
        let f = pow(10.0, Double(places))
        return (self * f).rounded() / f
    }
}
