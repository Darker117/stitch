import Foundation
import Metal
import os
import UIKit

/// What this iPhone / iPad is: its name, chip, memory and storage (Android: DeviceProbe.kt + Soc.kt).
enum DeviceProbe {
    /// "iPhone14,8".
    static var machine: String {
        var info = utsname()
        uname(&info)
        let raw = withUnsafeBytes(of: &info.machine) { buf in String(decoding: buf.prefix { $0 != 0 }, as: UTF8.self) }
        // The simulator reports the Mac's architecture; it names the device it pretends to be in its environment.
        return ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] ?? raw
    }

    /// (marketing name, chip) per model identifier.
    private static let models: [String: (String, String)] = [
        "iPhone12,1": ("iPhone 11", "A13 Bionic"), "iPhone12,3": ("iPhone 11 Pro", "A13 Bionic"), "iPhone12,5": ("iPhone 11 Pro Max", "A13 Bionic"),
        "iPhone12,8": ("iPhone SE (2nd generation)", "A13 Bionic"),
        "iPhone13,1": ("iPhone 12 mini", "A14 Bionic"), "iPhone13,2": ("iPhone 12", "A14 Bionic"), "iPhone13,3": ("iPhone 12 Pro", "A14 Bionic"),
        "iPhone13,4": ("iPhone 12 Pro Max", "A14 Bionic"),
        "iPhone14,4": ("iPhone 13 mini", "A15 Bionic"), "iPhone14,5": ("iPhone 13", "A15 Bionic"), "iPhone14,2": ("iPhone 13 Pro", "A15 Bionic"),
        "iPhone14,3": ("iPhone 13 Pro Max", "A15 Bionic"), "iPhone14,6": ("iPhone SE (3rd generation)", "A15 Bionic"),
        "iPhone14,7": ("iPhone 14", "A15 Bionic"), "iPhone14,8": ("iPhone 14 Plus", "A15 Bionic"), "iPhone15,2": ("iPhone 14 Pro", "A16 Bionic"),
        "iPhone15,3": ("iPhone 14 Pro Max", "A16 Bionic"),
        "iPhone15,4": ("iPhone 15", "A16 Bionic"), "iPhone15,5": ("iPhone 15 Plus", "A16 Bionic"), "iPhone16,1": ("iPhone 15 Pro", "A17 Pro"),
        "iPhone16,2": ("iPhone 15 Pro Max", "A17 Pro"),
        "iPhone17,3": ("iPhone 16", "A18"), "iPhone17,4": ("iPhone 16 Plus", "A18"), "iPhone17,1": ("iPhone 16 Pro", "A18 Pro"),
        "iPhone17,2": ("iPhone 16 Pro Max", "A18 Pro"), "iPhone17,5": ("iPhone 16e", "A18"),
        "iPhone18,1": ("iPhone 17 Pro", "A19 Pro"), "iPhone18,2": ("iPhone 17 Pro Max", "A19 Pro"), "iPhone18,3": ("iPhone 17", "A19"),
        "iPhone18,4": ("iPhone Air", "A19 Pro"),
        "iPad13,18": ("iPad (10th generation)", "A14 Bionic"), "iPad13,19": ("iPad (10th generation)", "A14 Bionic"),
        "iPad15,7": ("iPad (A16)", "A16"), "iPad15,8": ("iPad (A16)", "A16"),
        "iPad14,1": ("iPad mini (6th generation)", "A15 Bionic"), "iPad14,2": ("iPad mini (6th generation)", "A15 Bionic"),
        "iPad16,1": ("iPad mini (A17 Pro)", "A17 Pro"), "iPad16,2": ("iPad mini (A17 Pro)", "A17 Pro"),
        "iPad13,1": ("iPad Air (4th generation)", "A14 Bionic"), "iPad13,2": ("iPad Air (4th generation)", "A14 Bionic"),
        "iPad13,16": ("iPad Air (5th generation)", "M1"), "iPad13,17": ("iPad Air (5th generation)", "M1"),
        "iPad14,8": ("iPad Air 11-inch (M2)", "M2"), "iPad14,9": ("iPad Air 11-inch (M2)", "M2"),
        "iPad14,10": ("iPad Air 13-inch (M2)", "M2"), "iPad14,11": ("iPad Air 13-inch (M2)", "M2"),
        "iPad15,3": ("iPad Air 11-inch (M3)", "M3"), "iPad15,4": ("iPad Air 11-inch (M3)", "M3"),
        "iPad15,5": ("iPad Air 13-inch (M3)", "M3"), "iPad15,6": ("iPad Air 13-inch (M3)", "M3"),
        "iPad13,4": ("iPad Pro 11-inch (3rd generation)", "M1"), "iPad13,5": ("iPad Pro 11-inch (3rd generation)", "M1"),
        "iPad13,6": ("iPad Pro 11-inch (3rd generation)", "M1"), "iPad13,7": ("iPad Pro 11-inch (3rd generation)", "M1"),
        "iPad13,8": ("iPad Pro 12.9-inch (5th generation)", "M1"), "iPad13,9": ("iPad Pro 12.9-inch (5th generation)", "M1"),
        "iPad13,10": ("iPad Pro 12.9-inch (5th generation)", "M1"), "iPad13,11": ("iPad Pro 12.9-inch (5th generation)", "M1"),
        "iPad14,3": ("iPad Pro 11-inch (4th generation)", "M2"), "iPad14,4": ("iPad Pro 11-inch (4th generation)", "M2"),
        "iPad14,5": ("iPad Pro 12.9-inch (6th generation)", "M2"), "iPad14,6": ("iPad Pro 12.9-inch (6th generation)", "M2"),
        "iPad16,3": ("iPad Pro 11-inch (M4)", "M4"), "iPad16,4": ("iPad Pro 11-inch (M4)", "M4"),
        "iPad16,5": ("iPad Pro 13-inch (M4)", "M4"), "iPad16,6": ("iPad Pro 13-inch (M4)", "M4")
    ]

    static var modelName: String { models[machine]?.0 ?? (machine.hasPrefix("iPad") ? "iPad" : "iPhone") }
    static var chip: String? { models[machine]?.1 }

    static var gpuName: String? { MTLCreateSystemDefaultDevice()?.name }

    static var ramBytes: UInt64 { ProcessInfo.processInfo.physicalMemory }

    /// What this app may use before iOS ends it (its memory limit is well under the phone's RAM).
    static var usableRamBytes: UInt64 {
        let available = UInt64(os_proc_available_memory())
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        let kr = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) }
        }
        let used = kr == KERN_SUCCESS ? UInt64(info.phys_footprint) : 0
        return available > 0 ? available + used : ramBytes / 2
    }

    static var freeStorageBytes: Int64 {
        let values = try? Paths.support.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
        return values?.volumeAvailableCapacityForImportantUsage ?? 0
    }

    /// The `info()` answer (contract: DeviceInfo in mobile/src/device/plugin.ts).
    static func info() -> [String: Any] {
        let llama = LlamaRuntime.available // llama.cpp and stable-diffusion.cpp ship together (StitchNative)
        let gpu = gpuName ?? "Apple GPU"
        func b(_ id: String, _ available: Bool, _ note: String?) -> [String: Any] {
            var o: [String: Any] = ["id": id, "available": available]
            if let n = note { o["note"] = n }
            return o
        }
        let noNpu = b("npu", false, "Stitch's NPU models are built for Snapdragon phones")
        let android = "Runs in Stitch for Android only"
        let soon = "Not in the iPhone app yet"
        let runtimes: [String: Any] = [
            "gguf": [noNpu, b("gpu", llama, llama ? "Metal · \(gpu)" : soon), b("cpu", llama, llama ? nil : soon)],
            "litertlm": [b("npu", false, android), b("gpu", false, android), b("cpu", false, android)],
            "sd-onnx": [b("npu", false, android), b("gpu", false, android), b("cpu", false, android)],
            "sd-cpp": [noNpu, b("gpu", llama, llama ? "Metal · \(gpu)" : soon), b("cpu", llama, llama ? nil : soon)],
            "tts-onnx": [b("npu", false, nil), b("gpu", false, nil), b("cpu", llama, llama ? "sherpa-onnx" : soon)],
            "tts-system": [b("npu", false, nil), b("gpu", false, nil), b("cpu", true, "iOS voices")]
        ]
        let backends: [String: Any] = [
            "text": [noNpu, b("gpu", llama, llama ? "Metal · \(gpu)" : soon), b("cpu", llama, llama ? nil : soon)],
            "image": [noNpu, b("gpu", llama, llama ? "Metal · \(gpu)" : soon), b("cpu", llama, llama ? nil : soon)],
            "voice": [b("npu", false, nil), b("gpu", false, nil), b("cpu", true, "iOS voices")]
        ]
        var out: [String: Any] = [
            "platform": "ios",
            "manufacturer": "Apple",
            "model": modelName,
            "soc": machine,
            "androidVersion": "",
            "osName": UIDevice.current.userInterfaceIdiom == .pad ? "iPadOS" : "iOS",
            "osVersion": UIDevice.current.systemVersion,
            "sdk": 0,
            "abi": "arm64",
            "ramBytes": ramBytes,
            "usableRamBytes": usableRamBytes,
            "freeStorageBytes": freeStorageBytes,
            "qualcomm": false,
            "gpu": gpu,
            "backends": backends,
            "runtimes": runtimes
        ]
        if let c = chip { out["socName"] = c }
        return out
    }
}
