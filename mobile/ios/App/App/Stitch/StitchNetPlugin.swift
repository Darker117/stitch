import Foundation
import Network
import NetworkExtension
import UIKit
import Capacitor

/// `StitchNet`: reaching the PC without the internet. Contract: src/bridge/net.ts (Android: StitchNetPlugin.kt).
///  - `state`: which network apps use, whether the phone is on Wi-Fi and on the PC's own Wi-Fi.
///  - `bindWifi`: nothing to do on iOS — it already sends traffic for the Wi-Fi's own addresses over the Wi-Fi when
///    that Wi-Fi has no internet, so the PC's LAN address stays reachable.
///  - `find`: asks for the paired PC on UDP 47846 (the PC's `beacon.ts`) — a broadcast where iOS lets it through, plus
///    every address of the Wi-Fi's /24 one by one (broadcasts need an entitlement Apple hands out on request).
///  - `joinDirect` / `leaveDirect`: the PC's own Wi-Fi through NEHotspotConfiguration (iOS asks the user). Builds
///    signed without the Hotspot capability (a free Apple ID) can't do that: the password is copied and the user is
///    told to join it in Settings → Wi-Fi; `state` then sees the phone on the PC's network by its address.
@objc(StitchNetPlugin)
public class StitchNetPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "StitchNetPlugin"
    public let jsName = "StitchNet"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "state", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "bindWifi", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "find", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "joinDirect", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "leaveDirect", returnType: CAPPluginReturnPromise)
    ]

    static let port: UInt16 = 47846
    /// Windows hosts its Wi-Fi (Mobile Hotspot / Wi-Fi Direct legacy AP) on 192.168.137.0/24, the PC at .1.
    static let directPrefix = "192.168.137."

    private let monitor = NWPathMonitor()
    private let monitorQueue = DispatchQueue(label: "stitch.net.monitor")
    private let io = DispatchQueue(label: "stitch.net.io", qos: .userInitiated, attributes: .concurrent)
    private var path: Network.NWPath?
    private var lastSent = ""
    private var joinedSsid: String?
    private let lock = NSLock()

    override public func load() {
        monitor.pathUpdateHandler = { [weak self] p in
            guard let self = self else { return }
            self.lock.lock()
            self.path = p
            self.lock.unlock()
            self.changed()
        }
        monitor.start(queue: monitorQueue)
    }

    deinit { monitor.cancel() }

    // MARK: state

    private func currentPath() -> Network.NWPath? {
        lock.lock()
        defer { lock.unlock() }
        return path
    }

    private func stateJson() -> [String: Any] {
        let p = currentPath()
        let satisfied = p?.status == .satisfied
        var transport = "none"
        if let p = p, satisfied {
            if p.usesInterfaceType(.wifi) { transport = "wifi" }
            else if p.usesInterfaceType(.cellular) { transport = "cellular" }
            else if p.usesInterfaceType(.wiredEthernet) { transport = "ethernet" }
            else if p.usesInterfaceType(.other) { transport = "vpn" }
            else { transport = "other" }
        }
        let wifiAddr = Interfaces.ipv4().first { $0.isWifi }
        var out: [String: Any] = [
            "defaultTransport": transport,
            "validated": satisfied,
            "bound": "none"
        ]
        let onDirect = wifiAddr.map { $0.address.hasPrefix(Self.directPrefix) } ?? false
        if let w = wifiAddr, !onDirect {
            // iOS doesn't say whether a Wi-Fi reaches the internet; it never needs binding here either.
            out["wifi"] = ["connected": true, "validated": true, "internet": true, "gateway": w.gatewayGuess]
        } else {
            out["wifi"] = NSNull()
        }
        var direct: [String: Any] = ["joined": onDirect]
        if onDirect {
            direct["gateway"] = Self.directPrefix + "1"
            if let s = joinedSsid { direct["ssid"] = s }
        }
        out["direct"] = direct
        return out
    }

    private func changed() {
        let s = stateJson()
        let sig = (try? JSONSerialization.data(withJSONObject: s, options: [.sortedKeys])).map { String(decoding: $0, as: UTF8.self) } ?? ""
        lock.lock()
        let same = sig == lastSent
        lastSent = sig
        lock.unlock()
        if !same { notifyListeners("netChanged", data: s) }
    }

    @objc func state(_ call: CAPPluginCall) {
        call.resolve(stateJson())
    }

    @objc func bindWifi(_ call: CAPPluginCall) {
        call.resolve(stateJson())
    }

    // MARK: find

    @objc func find(_ call: CAPPluginCall) {
        let pcId = call.string("pcId") ?? ""
        let timeout = min(max(call.int("timeoutMs") ?? 1500, 300), 8000)
        io.async {
            let found = Self.search(pcId: pcId, timeoutMs: timeout)
            call.resolve(["found": found])
        }
    }

    /// Sends "where is <pc>?" to every nearby address and gathers the answers.
    static func search(pcId: String, timeoutMs: Int) -> [[String: Any]] {
        let fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        guard fd >= 0 else { return [] }
        defer { Darwin.close(fd) }
        var yes: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_BROADCAST, &yes, socklen_t(MemoryLayout<Int32>.size))
        var tv = timeval(tv_sec: 0, tv_usec: 120_000)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        var local = sockaddr_in()
        local.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        local.sin_family = sa_family_t(AF_INET)
        local.sin_port = 0
        local.sin_addr = in_addr(s_addr: INADDR_ANY)
        _ = withUnsafePointer(to: &local) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) } }

        let msg = (try? JSONSerialization.data(withJSONObject: ["app": "stitch", "t": "where", "id": pcId])) ?? Data()
        var targets: [UInt32] = [inet("255.255.255.255")]
        var directTargets = Set<UInt32>()
        for i in Interfaces.ipv4() where !i.isLoopback {
            if let b = i.broadcast { targets.append(inet(b)) }
            let ip = inet(i.address)
            let mask = inet(i.netmask)
            // Every host of the subnet, at most a /24 around this phone.
            let wide = mask.bigEndian < 0xFFFFFF00
            let net = wide ? (ip.bigEndian & 0xFFFFFF00) : (ip.bigEndian & mask.bigEndian)
            let hostBits: UInt32 = wide ? 0xFF : ~mask.bigEndian
            if hostBits > 0 && hostBits <= 0xFF {
                for h in 1..<hostBits {
                    let addr = (net | h).bigEndian
                    if addr != ip { targets.append(addr) }
                }
            }
            if i.address.hasPrefix(directPrefix) { directTargets.insert(inet(directPrefix + "1")) }
        }
        targets.append(inet(directPrefix + "1"))
        var unique: [UInt32] = []
        var seenTargets = Set<UInt32>()
        for t in targets where t != 0 && seenTargets.insert(t).inserted { unique.append(t) }

        var found: [[String: Any]] = []
        var seen = Set<String>()
        let until = Date().addingTimeInterval(Double(timeoutMs) / 1000)
        var nextSend = Date.distantPast
        var buf = [UInt8](repeating: 0, count: 2048)
        while Date() < until {
            if Date() >= nextSend {
                msg.withUnsafeBytes { raw in
                    for t in unique {
                        var to = sockaddr_in()
                        to.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
                        to.sin_family = sa_family_t(AF_INET)
                        to.sin_port = port.bigEndian
                        to.sin_addr = in_addr(s_addr: t)
                        _ = withUnsafePointer(to: &to) {
                            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { sendto(fd, raw.baseAddress, raw.count, 0, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
                        }
                    }
                }
                nextSend = Date().addingTimeInterval(0.6)
            }
            var from = sockaddr_in()
            var len = socklen_t(MemoryLayout<sockaddr_in>.size)
            let n = withUnsafeMutablePointer(to: &from) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { recvfrom(fd, &buf, buf.count, 0, $0, &len) }
            }
            guard n > 0 else { continue }
            guard let j = try? JSONSerialization.jsonObject(with: Data(buf[0..<n])) as? [String: Any],
                  j["app"] as? String == "stitch", j["t"] as? String == "pc" else { continue }
            if !pcId.isEmpty && (j["id"] as? String) != pcId { continue }
            let addr = String(cString: inet_ntoa(from.sin_addr))
            guard seen.insert(addr).inserted else { continue }
            found.append([
                "address": addr,
                "port": (j["port"] as? NSNumber)?.intValue ?? 47847,
                "name": j["name"] as? String ?? "",
                "id": j["id"] as? String ?? "",
                "direct": addr.hasPrefix(directPrefix) || directTargets.contains(from.sin_addr.s_addr)
            ])
        }
        return found
    }

    private static func inet(_ s: String) -> UInt32 {
        var a = in_addr()
        return inet_pton(AF_INET, s, &a) == 1 ? a.s_addr : 0
    }

    // MARK: direct Wi-Fi

    @objc func joinDirect(_ call: CAPPluginCall) {
        guard let ssid = call.string("ssid"), !ssid.isEmpty else { return call.reject("No network name") }
        guard let pass = call.string("pass") else { return call.reject("No password") }
        let timeout = Double(min(max(call.int("timeoutMs") ?? 45_000, 5_000), 120_000)) / 1000
        if Interfaces.onDirect() {
            joinedSsid = ssid
            return call.resolve(stateJson())
        }
        let config = NEHotspotConfiguration(ssid: ssid, passphrase: pass, isWEP: false)
        config.joinOnce = true
        NEHotspotConfigurationManager.shared.apply(config) { [weak self] error in
            guard let self = self else { return }
            if let e = error as NSError?, !(e.domain == NEHotspotConfigurationErrorDomain && e.code == NEHotspotConfigurationError.alreadyAssociated.rawValue) {
                if e.domain == NEHotspotConfigurationErrorDomain && e.code == NEHotspotConfigurationError.userDenied.rawValue {
                    return call.reject("You said no to joining \(ssid).", DeviceError.canceledCode)
                }
                return self.manualJoin(call, ssid: ssid, pass: pass)
            }
            self.joinedSsid = ssid
            // The address arrives a moment after joining.
            self.io.async {
                let until = Date().addingTimeInterval(min(timeout, 12))
                while Date() < until && !Interfaces.onDirect() { Thread.sleep(forTimeInterval: 0.25) }
                if Interfaces.onDirect() {
                    call.resolve(self.stateJson())
                } else {
                    call.reject("Joined \(ssid), but the PC didn’t give this iPhone an address — is Stitch on the PC still hosting it?")
                }
                self.changed()
            }
        }
    }

    /// No Hotspot capability in this build: the user joins in Settings with the password on the clipboard.
    private func manualJoin(_ call: CAPPluginCall, ssid: String, pass: String) {
        DispatchQueue.main.async {
            UIPasteboard.general.string = pass
            call.reject("Join “\(ssid)” in Settings → Wi-Fi — its password is copied, just paste it. Then come back: Stitch connects by itself.", "MANUAL")
        }
    }

    @objc func leaveDirect(_ call: CAPPluginCall) {
        if let s = joinedSsid { NEHotspotConfigurationManager.shared.removeConfiguration(forSSID: s) }
        joinedSsid = nil
        io.asyncAfter(deadline: .now() + 0.8) { [weak self] in
            guard let self = self else { return }
            call.resolve(self.stateJson())
            self.changed()
        }
    }
}

/// IPv4 addresses of this phone's network interfaces (getifaddrs).
enum Interfaces {
    struct Addr {
        let name: String
        let address: String
        let netmask: String
        let broadcast: String?
        let isLoopback: Bool

        /// en0 is the Wi-Fi on iPhones and iPads.
        var isWifi: Bool { name == "en0" }

        /// iOS has no public route table: a home network's router is almost always .1 of the /24.
        var gatewayGuess: String {
            let parts = address.split(separator: ".")
            return parts.count == 4 ? "\(parts[0]).\(parts[1]).\(parts[2]).1" : address
        }
    }

    static func ipv4() -> [Addr] {
        var out: [Addr] = []
        var head: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&head) == 0, let first = head else { return out }
        defer { freeifaddrs(head) }
        var cur: UnsafeMutablePointer<ifaddrs>? = first
        while let p = cur {
            let ifa = p.pointee
            cur = ifa.ifa_next
            let flags = Int32(ifa.ifa_flags)
            guard flags & IFF_UP != 0, flags & IFF_RUNNING != 0,
                  let sa = ifa.ifa_addr, sa.pointee.sa_family == UInt8(AF_INET) else { continue }
            let name = String(cString: ifa.ifa_name)
            // Wi-Fi, the iPad's Ethernet / USB adapters and the phone's own hotspot; not cellular or VPN tunnels.
            guard name.hasPrefix("en") || name.hasPrefix("bridge") || name == "lo0" else { continue }
            let addr = string(sa)
            let mask = ifa.ifa_netmask.map(string) ?? "255.255.255.0"
            var bcast: String?
            if flags & IFF_BROADCAST != 0, let d = ifa.ifa_dstaddr, d.pointee.sa_family == UInt8(AF_INET) { bcast = string(d) }
            out.append(Addr(name: name, address: addr, netmask: mask, broadcast: bcast, isLoopback: flags & IFF_LOOPBACK != 0))
        }
        return out
    }

    static func onDirect() -> Bool {
        ipv4().contains { $0.isWifi && $0.address.hasPrefix(StitchNetPlugin.directPrefix) }
    }

    private static func string(_ sa: UnsafeMutablePointer<sockaddr>) -> String {
        var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
        let len = socklen_t(sa.pointee.sa_len)
        guard getnameinfo(sa, len, &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 else { return "" }
        return String(cString: host)
    }
}
