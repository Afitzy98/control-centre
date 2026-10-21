// Reads this Mac's sensors and prints them as one line of JSON, for server/src/stats.ts.
// Nothing here needs root: temperatures come from the HID event system (as Apple Silicon
// reports them), fans and power from the SMC, GPU use from the accelerator's statistics,
// memory from the kernel, the battery from its registry entry. Compiled on first use.

import Foundation
import IOKit

// --- Temperatures: HID sensors on the vendor page (0xff00, usage 5) -------------------------

@_silgen_name("IOHIDEventSystemClientCreate") func IOHIDEventSystemClientCreate(_ allocator: CFAllocator?) -> Unmanaged<AnyObject>?
@_silgen_name("IOHIDEventSystemClientSetMatching") func IOHIDEventSystemClientSetMatching(_ client: AnyObject, _ matching: CFDictionary) -> Int32
@_silgen_name("IOHIDEventSystemClientCopyServices") func IOHIDEventSystemClientCopyServices(_ client: AnyObject) -> Unmanaged<CFArray>?
@_silgen_name("IOHIDServiceClientCopyProperty") func IOHIDServiceClientCopyProperty(_ service: AnyObject, _ key: CFString) -> Unmanaged<AnyObject>?
@_silgen_name("IOHIDServiceClientCopyEvent") func IOHIDServiceClientCopyEvent(_ service: AnyObject, _ type: Int64, _ options: Int32, _ timestamp: Int64) -> Unmanaged<AnyObject>?
@_silgen_name("IOHIDEventGetFloatValue") func IOHIDEventGetFloatValue(_ event: AnyObject, _ field: Int32) -> Double

let temperatureEvent: Int64 = 15

func temperatures() -> [String: [Double]] {
  var found: [String: [Double]] = [:]
  guard let client = IOHIDEventSystemClientCreate(kCFAllocatorDefault)?.takeRetainedValue() else { return found }
  _ = IOHIDEventSystemClientSetMatching(client, ["PrimaryUsagePage": 0xff00, "PrimaryUsage": 5] as CFDictionary)
  guard let services = IOHIDEventSystemClientCopyServices(client)?.takeRetainedValue() as? [AnyObject] else { return found }
  for service in services {
    guard let name = IOHIDServiceClientCopyProperty(service, "Product" as CFString)?.takeRetainedValue() as? String,
          let event = IOHIDServiceClientCopyEvent(service, temperatureEvent, 0, 0)?.takeRetainedValue() else { continue }
    let value = IOHIDEventGetFloatValue(event, Int32(temperatureEvent << 16))
    // Unwired sensors read 0 or nonsense.
    if value > 5 && value < 150 { found[name, default: []].append(value) }
  }
  return found
}

// --- SMC: fans and system power --------------------------------------------------------------

// SMCKeyData_t from the SMC user client, laid out to match the C struct (80 bytes).
struct SMCKeyData {
  var key: UInt32 = 0
  var vers: (UInt8, UInt8, UInt8, UInt8, UInt16) = (0, 0, 0, 0, 0)
  var pLimit: (UInt16, UInt16, UInt32, UInt32, UInt32) = (0, 0, 0, 0, 0)
  var dataSize: UInt32 = 0
  var dataType: UInt32 = 0
  var dataAttributes: UInt8 = 0
  var padding: (UInt8, UInt8, UInt8) = (0, 0, 0)
  var result: UInt8 = 0
  var status: UInt8 = 0
  var command: UInt8 = 0
  var data32: UInt32 = 0
  var bytes: (UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8,
              UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8) =
    (0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)
}

final class SMC {
  private var connection: io_connect_t = 0

  init?() {
    let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("AppleSMC"))
    guard service != 0 else { return nil }
    defer { IOObjectRelease(service) }
    guard IOServiceOpen(service, mach_task_self_, 0, &connection) == kIOReturnSuccess else { return nil }
  }

  deinit { IOServiceClose(connection) }

  private func call(_ input: inout SMCKeyData) -> SMCKeyData? {
    var output = SMCKeyData()
    var size = MemoryLayout<SMCKeyData>.stride
    let r = IOConnectCallStructMethod(connection, 2, &input, MemoryLayout<SMCKeyData>.stride, &output, &size)
    return r == kIOReturnSuccess && output.result == 0 ? output : nil
  }

  /// A key's value, for the float and small integer types the keys we read use.
  func read(_ name: String) -> Double? {
    let key = name.utf8.reduce(UInt32(0)) { $0 << 8 | UInt32($1) }
    var info = SMCKeyData(); info.key = key; info.command = 9
    guard let found = call(&info) else { return nil }
    var request = SMCKeyData(); request.key = key; request.dataSize = found.dataSize; request.command = 5
    guard let value = call(&request) else { return nil }
    let bytes = withUnsafeBytes(of: value.bytes) { Array($0.prefix(Int(found.dataSize))) }
    switch (found.dataType, bytes.count) {
    case (0x666c7420, 4): return Double(bytes.withUnsafeBytes { $0.loadUnaligned(as: Float.self) }) // "flt "
    case (0x75693820, 1): return Double(bytes[0]) // "ui8 "
    case (0x75693136, 2): return Double(UInt16(bytes[0]) << 8 | UInt16(bytes[1])) // "ui16"
    default: return nil
    }
  }
}

// --- GPU use and the battery, from the registry ---------------------------------------------

func registryProperties(_ className: String) -> [[String: Any]] {
  var iterator: io_iterator_t = 0
  guard IOServiceGetMatchingServices(kIOMainPortDefault, IOServiceMatching(className), &iterator) == kIOReturnSuccess else { return [] }
  defer { IOObjectRelease(iterator) }
  var all: [[String: Any]] = []
  while case let entry = IOIteratorNext(iterator), entry != 0 {
    var props: Unmanaged<CFMutableDictionary>?
    if IORegistryEntryCreateCFProperties(entry, &props, kCFAllocatorDefault, 0) == kIOReturnSuccess,
       let dict = props?.takeRetainedValue() as? [String: Any] { all.append(dict) }
    IOObjectRelease(entry)
  }
  return all
}

// --- Memory, counted as Activity Monitor does: app memory, wired and compressed -------------

func memory() -> [String: Any] {
  var stats = vm_statistics64()
  var count = mach_msg_type_number_t(MemoryLayout<vm_statistics64>.stride / MemoryLayout<integer_t>.stride)
  let r = withUnsafeMutablePointer(to: &stats) {
    $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { host_statistics64(mach_host_self(), HOST_VM_INFO64, $0, &count) }
  }
  guard r == KERN_SUCCESS else { return [:] }
  let page = Double(vm_kernel_page_size)
  let app = Double(stats.internal_page_count) - Double(stats.purgeable_count)
  let used = (app + Double(stats.wire_count) + Double(stats.compressor_page_count)) * page

  var pressure: Int32 = 0
  var size = MemoryLayout<Int32>.size
  sysctlbyname("kern.memorystatus_vm_pressure_level", &pressure, &size, nil, 0)
  var swap = xsw_usage()
  size = MemoryLayout<xsw_usage>.size
  sysctlbyname("vm.swapusage", &swap, &size, nil, 0)

  return [
    "used": used,
    "compressed": Double(stats.compressor_page_count) * page,
    // 1 normal, 2 warning, 4 critical.
    "pressure": pressure == 4 ? "critical" : pressure == 2 ? "warning" : "normal",
    "swapUsed": Double(swap.xsu_used),
  ]
}

// --- Out --------------------------------------------------------------------------------------

func round1(_ v: Double) -> Double { (v * 10).rounded() / 10 }

var out: [String: Any] = ["memory": memory()]

let temps = temperatures()
var temp: [String: Any] = [:]
// The CPU's die sensors (PMU tdie*): the hottest is what throttling follows.
let die = temps.filter { $0.key.hasPrefix("PMU tdie") }.flatMap { $0.value }
if !die.isEmpty {
  temp["cpu"] = round1(die.max()!)
  temp["cpuAverage"] = round1(die.reduce(0, +) / Double(die.count))
}
if let nand = temps.first(where: { $0.key.hasPrefix("NAND") })?.value.max() { temp["ssd"] = round1(nand) }
if let battery = temps["gas gauge battery"]?.max() { temp["battery"] = round1(battery) }
out["temps"] = temp

if let smc = SMC() {
  let count = Int(smc.read("FNum") ?? 0)
  out["fans"] = (0..<count).compactMap { i -> [String: Double]? in
    guard let rpm = smc.read("F\(i)Ac") else { return nil }
    return ["rpm": rpm.rounded(), "max": (smc.read("F\(i)Mx") ?? 0).rounded()]
  }
  // PSTR: the whole system's power draw, in watts.
  if let watts = smc.read("PSTR"), watts > 0 { out["power"] = round1(watts) }
}

let gpu = registryProperties("IOAccelerator")
  .compactMap { ($0["PerformanceStatistics"] as? [String: Any])?["Device Utilization %"] as? Int }
if let use = gpu.max() { out["gpu"] = use }

if let battery = registryProperties("AppleSmartBattery").first,
   let current = battery["CurrentCapacity"] as? Int {
  out["battery"] = [
    "percent": current,
    "charging": battery["IsCharging"] as? Bool ?? false,
    "plugged": battery["ExternalConnected"] as? Bool ?? false,
  ]
}

let data = try JSONSerialization.data(withJSONObject: out, options: [.sortedKeys])
FileHandle.standardOutput.write(data)
FileHandle.standardOutput.write("\n".data(using: .utf8)!)
