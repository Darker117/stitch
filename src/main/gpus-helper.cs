// Lists this PC's graphics adapters with their memory, for every vendor (Stitch compiles it once with the .NET
// Framework compiler that comes with Windows — see gpus.ts). nvidia-smi only knows NVIDIA cards; Windows' own
// Win32_VideoController caps memory at 4 GB. DXGI gives each adapter's real memory and its LUID; Windows' "GPU Adapter
// Memory" counters (by their English names, on any language of Windows) give what's in use per LUID.
//
//   stitch-gpus.exe [--util]   → one line of JSON on stdout
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

[ComImport, Guid("770aae78-f26f-4dba-a829-253c83d1b387"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IDXGIFactory1 {
  // IDXGIObject
  void SetPrivateData(); void SetPrivateDataInterface(); void GetPrivateData(); void GetParent();
  // IDXGIFactory
  void EnumAdapters(); void MakeWindowAssociation(); void GetWindowAssociation(); void CreateSwapChain(); void CreateSoftwareAdapter();
  // IDXGIFactory1
  [PreserveSig] int EnumAdapters1(uint index, [MarshalAs(UnmanagedType.Interface)] out IDXGIAdapter1 adapter);
}

[ComImport, Guid("29038f61-3839-4626-91fd-086879011a05"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IDXGIAdapter1 {
  // IDXGIObject
  void SetPrivateData(); void SetPrivateDataInterface(); void GetPrivateData(); void GetParent();
  // IDXGIAdapter
  void EnumOutputs(); void GetDesc(); void CheckInterfaceSupport();
  // IDXGIAdapter1
  [PreserveSig] int GetDesc1(out DXGI_ADAPTER_DESC1 desc);
}

[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
struct DXGI_ADAPTER_DESC1 {
  [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Description;
  public uint VendorId, DeviceId, SubSysId, Revision;
  public UIntPtr DedicatedVideoMemory, DedicatedSystemMemory, SharedSystemMemory;
  public uint LuidLow; public int LuidHigh;
  public uint Flags;
}

static class Program {
  [DllImport("dxgi.dll")] static extern int CreateDXGIFactory1(ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out IDXGIFactory1 factory);
  [DllImport("pdh.dll", CharSet = CharSet.Unicode)] static extern int PdhOpenQueryW(string source, IntPtr user, out IntPtr query);
  [DllImport("pdh.dll", CharSet = CharSet.Unicode)] static extern int PdhAddEnglishCounterW(IntPtr query, string path, IntPtr user, out IntPtr counter);
  [DllImport("pdh.dll")] static extern int PdhCollectQueryData(IntPtr query);
  [DllImport("pdh.dll", CharSet = CharSet.Unicode)] static extern int PdhGetFormattedCounterArrayW(IntPtr counter, uint format, ref uint size, out uint count, IntPtr buffer);
  [DllImport("pdh.dll")] static extern int PdhCloseQuery(IntPtr query);

  const uint FMT_DOUBLE = 0x200, FMT_LARGE = 0x400;
  const int MORE_DATA = unchecked((int)0x800007D2);

  // Every instance of a counter: its name and value (x64: name pointer at 0, status at 8, value at 16; 24 bytes each).
  static Dictionary<string, double> Read(IntPtr counter, bool real) {
    var o = new Dictionary<string, double>();
    uint size = 0, count;
    int r = PdhGetFormattedCounterArrayW(counter, real ? FMT_DOUBLE : FMT_LARGE, ref size, out count, IntPtr.Zero);
    if (r != MORE_DATA || size == 0) return o;
    IntPtr buf = Marshal.AllocHGlobal((int)size);
    try {
      if (PdhGetFormattedCounterArrayW(counter, real ? FMT_DOUBLE : FMT_LARGE, ref size, out count, buf) != 0) return o;
      for (int i = 0; i < count; i++) {
        IntPtr item = new IntPtr(buf.ToInt64() + i * 24L);
        string name = Marshal.PtrToStringUni(Marshal.ReadIntPtr(item));
        if (name == null || Marshal.ReadInt32(item, 8) != 0) continue;
        double v = real ? BitConverter.Int64BitsToDouble(Marshal.ReadInt64(item, 16)) : (double)Marshal.ReadInt64(item, 16);
        double was; o[name] = o.TryGetValue(name, out was) ? was + v : v;
      }
    } finally { Marshal.FreeHGlobal(buf); }
    return o;
  }

  static string Luid(string instance) {
    // "luid_0x00000000_0x0000D3B5_phys_0", "pid_1234_luid_0x00000000_0x0000D3B5_phys_0_eng_0_engtype_3D"
    int i = instance.IndexOf("luid_0x", StringComparison.OrdinalIgnoreCase);
    if (i < 0) return null;
    string[] p = instance.Substring(i + 5).Split('_');
    if (p.Length < 2) return null;
    try { return (Convert.ToInt32(p[0], 16).ToString("x8") + Convert.ToUInt32(p[1], 16).ToString("x8")); } catch { return null; }
  }

  static string Json(string s) {
    var b = new StringBuilder("\"");
    foreach (char c in s) {
      if (c == '"' || c == '\\') b.Append('\\').Append(c);
      else if (c < 32) b.Append("\\u").Append(((int)c).ToString("x4"));
      else b.Append(c);
    }
    return b.Append('"').ToString();
  }

  static int Main(string[] args) {
    bool util = Array.IndexOf(args, "--util") >= 0;
    var used = new Dictionary<string, double>();
    var shared = new Dictionary<string, double>();
    var busy = new Dictionary<string, double>();
    IntPtr q;
    if (PdhOpenQueryW(null, IntPtr.Zero, out q) == 0) {
      try {
        IntPtr cDed, cSh, cUtil = IntPtr.Zero;
        bool okDed = PdhAddEnglishCounterW(q, "\\GPU Adapter Memory(*)\\Dedicated Usage", IntPtr.Zero, out cDed) == 0;
        bool okSh = PdhAddEnglishCounterW(q, "\\GPU Adapter Memory(*)\\Shared Usage", IntPtr.Zero, out cSh) == 0;
        bool okUtil = util && PdhAddEnglishCounterW(q, "\\GPU Engine(*)\\Utilization Percentage", IntPtr.Zero, out cUtil) == 0;
        PdhCollectQueryData(q);
        if (okUtil) { Thread.Sleep(250); PdhCollectQueryData(q); }
        if (okDed) foreach (var kv in Read(cDed, false)) { string l = Luid(kv.Key); if (l != null) used[l] = (used.ContainsKey(l) ? used[l] : 0) + kv.Value; }
        if (okSh) foreach (var kv in Read(cSh, false)) { string l = Luid(kv.Key); if (l != null) shared[l] = (shared.ContainsKey(l) ? shared[l] : 0) + kv.Value; }
        if (okUtil) {
          // Each engine (3D, Compute, Copy, VideoDecode…) summed over the programs using it; the busiest one is the card's load.
          var perEngine = new Dictionary<string, double>();
          foreach (var kv in Read(cUtil, true)) {
            string l = Luid(kv.Key);
            int e = kv.Key.IndexOf("_eng_", StringComparison.OrdinalIgnoreCase);
            if (l == null || e < 0) continue;
            string key = l + kv.Key.Substring(e);
            perEngine[key] = (perEngine.ContainsKey(key) ? perEngine[key] : 0) + kv.Value;
          }
          foreach (var kv in perEngine) { string l = kv.Key.Substring(0, 16); if (!busy.ContainsKey(l) || busy[l] < kv.Value) busy[l] = kv.Value; }
        }
      } finally { PdhCloseQuery(q); }
    }

    var o = new StringBuilder("{\"adapters\":[");
    Guid iid = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
    IDXGIFactory1 factory;
    int hr = CreateDXGIFactory1(ref iid, out factory);
    if (hr != 0) { Console.Error.WriteLine("CreateDXGIFactory1 failed: 0x" + hr.ToString("x8")); return 2; }
    bool first = true;
    for (uint i = 0; ; i++) {
      IDXGIAdapter1 a;
      if (factory.EnumAdapters1(i, out a) != 0 || a == null) break;
      DXGI_ADAPTER_DESC1 d;
      if (a.GetDesc1(out d) != 0) continue;
      string luid = d.LuidHigh.ToString("x8") + d.LuidLow.ToString("x8");
      if (!first) o.Append(',');
      first = false;
      o.Append("{\"name\":").Append(Json((d.Description ?? "").Trim()));
      o.Append(",\"vendorId\":").Append(d.VendorId).Append(",\"deviceId\":").Append(d.DeviceId);
      o.Append(",\"luid\":\"").Append(luid).Append('"');
      o.Append(",\"dedicated\":").Append(d.DedicatedVideoMemory.ToUInt64()).Append(",\"shared\":").Append(d.SharedSystemMemory.ToUInt64());
      if ((d.Flags & 2) != 0) o.Append(",\"software\":true");
      double v;
      if (used.TryGetValue(luid, out v)) o.Append(",\"used\":").Append(((long)v).ToString(CultureInfo.InvariantCulture));
      if (shared.TryGetValue(luid, out v)) o.Append(",\"usedShared\":").Append(((long)v).ToString(CultureInfo.InvariantCulture));
      if (busy.TryGetValue(luid, out v)) o.Append(",\"util\":").Append(Math.Round(Math.Min(100.0, Math.Max(0.0, v))).ToString(CultureInfo.InvariantCulture));
      o.Append('}');
    }
    o.Append("]}");
    Console.Out.WriteLine(o.ToString());
    return 0;
  }
}
