// Stitch's direct Wi-Fi host: a Wi-Fi Direct group owner in legacy mode (an access point phones join with a password).
// Stitch compiles it on first use with the csc.exe that comes with Windows (.NET Framework 4) against Windows' own WinRT
// metadata (src/main/remote/direct.ts hostExe), so nothing ships or installs. Events and async calls are written the way
// that old compiler with split metadata accepts (the interop facades referenced; operations polled, not awaited).
// Reads the network name and password from STITCH_DIRECT_SSID / STITCH_DIRECT_PASS; prints one line per event:
//   radio <On|Off|None|Unknown>   status <Created|Started|Stopped|Aborted>   error <why>   client <name>   left
// Stops when its stdin closes (Stitch quit or stopped hosting). "radio" as the first argument only says whether the
// Wi-Fi radio is on; "radio-on" asks Windows to switch it on. Both exit right away.
using System;
using System.Collections.Generic;
using System.Threading;
using Windows.Devices.Radios;
using Windows.Foundation;
using Windows.Devices.WiFiDirect;
using Windows.Security.Credentials;

public static class StitchDirect
{
    static readonly object Gate = new object();
    static readonly List<WiFiDirectDevice> Devices = new List<WiFiDirectDevice>();

    static void Say(string s)
    {
        lock (Gate)
        {
            Console.Out.WriteLine(s);
            Console.Out.Flush();
        }
    }

    // Old csc with Windows' split metadata can't use AsTask / await on WinRT operations: poll them instead.
    static T Wait<T>(IAsyncOperation<T> op)
    {
        while (op.Status == AsyncStatus.Started) Thread.Sleep(15);
        if (op.Status != AsyncStatus.Completed) throw new InvalidOperationException("WinRT call " + op.Status + (op.ErrorCode != null ? ": " + op.ErrorCode.Message : ""));
        return op.GetResults();
    }

    static Radio WifiRadio()
    {
        try
        {
            foreach (var r in Wait(Radio.GetRadiosAsync())) if (r.Kind == RadioKind.WiFi) return r;
        }
        catch (Exception) { }
        return null;
    }

    public static int Main(string[] args)
    {
        if (args.Length > 0 && args[0] == "radio")
        {
            var r = WifiRadio();
            Say("radio " + (r == null ? "None" : r.State.ToString()));
            return 0;
        }
        if (args.Length > 0 && args[0] == "radio-on")
        {
            try
            {
                var access = Wait(Radio.RequestAccessAsync());
                var r = WifiRadio();
                if (r == null) { Say("radio None"); return 2; }
                var res = Wait(r.SetStateAsync(RadioState.On));
                Say("radio-set " + res + " " + access);
                Say("radio " + r.State);
            }
            catch (Exception e) { Say("error " + e.Message); }
            return 0;
        }

        var radio = WifiRadio();
        Say("radio " + (radio == null ? "None" : radio.State.ToString()));
        if (radio == null) { Say("unavailable This PC has no Wi-Fi adapter"); return 2; }
        if (radio.State != RadioState.On) return 3;

        var ssid = Environment.GetEnvironmentVariable("STITCH_DIRECT_SSID");
        var pass = Environment.GetEnvironmentVariable("STITCH_DIRECT_PASS");
        if (string.IsNullOrEmpty(ssid) || string.IsNullOrEmpty(pass)) { Say("error No network name or password"); return 1; }

        WiFiDirectAdvertisementPublisher pub;
        try
        {
            pub = new WiFiDirectAdvertisementPublisher();
            var ad = pub.Advertisement;
            ad.IsAutonomousGroupOwnerEnabled = true;
            ad.ListenStateDiscoverability = WiFiDirectAdvertisementListenStateDiscoverability.Normal;
            ad.LegacySettings.IsEnabled = true;
            ad.LegacySettings.Ssid = ssid;
            var cred = new PasswordCredential();
            cred.Password = pass;
            ad.LegacySettings.Passphrase = cred;
        }
        catch (Exception e) { Say("unavailable " + e.Message); return 2; }

        var done = new ManualResetEvent(false);
        pub.StatusChanged += (new TypedEventHandler<WiFiDirectAdvertisementPublisher, WiFiDirectAdvertisementPublisherStatusChangedEventArgs>((s, e) =>
        {
            Say("status " + e.Status);
            if (e.Status == WiFiDirectAdvertisementPublisherStatus.Aborted) Say("error " + e.Error);
            if (e.Status == WiFiDirectAdvertisementPublisherStatus.Aborted || e.Status == WiFiDirectAdvertisementPublisherStatus.Stopped) done.Set();
        }));

        // A phone that joins arrives as a connection request; Windows drops it unless it's taken up.
        var listener = new WiFiDirectConnectionListener();
        listener.ConnectionRequested += (new TypedEventHandler<WiFiDirectConnectionListener, WiFiDirectConnectionRequestedEventArgs>((s, e) =>
        {
            try
            {
                var req = e.GetConnectionRequest();
                var info = req.DeviceInformation;
                var dev = Wait(WiFiDirectDevice.FromIdAsync(info.Id));
                if (dev == null) { Say("error Couldn't accept " + info.Name); return; }
                dev.ConnectionStatusChanged += (new TypedEventHandler<WiFiDirectDevice, object>((d, o) =>
                {
                    if (d.ConnectionStatus != WiFiDirectConnectionStatus.Disconnected) return;
                    bool had;
                    lock (Gate) had = Devices.Remove(d);
                    if (had) Say("left");
                }));
                lock (Gate) Devices.Add(dev);
                Say("client " + info.Name);
            }
            catch (Exception ex) { Say("error " + ex.Message); }
        }));

        pub.Start();

        // Phones that left: not every driver reports it, so look every few seconds too.
        var sweep = new Thread(() =>
        {
            while (true)
            {
                Thread.Sleep(4000);
                var gone = 0;
                lock (Gate)
                {
                    for (var i = Devices.Count - 1; i >= 0; i--)
                    {
                        WiFiDirectConnectionStatus st;
                        try { st = Devices[i].ConnectionStatus; } catch (Exception) { st = WiFiDirectConnectionStatus.Disconnected; }
                        if (st == WiFiDirectConnectionStatus.Disconnected) { Devices.RemoveAt(i); gone++; }
                    }
                }
                for (var i = 0; i < gone; i++) Say("left");
            }
        });
        sweep.IsBackground = true;
        sweep.Start();

        // Stitch closes stdin to stop (or goes away).
        var reader = new Thread(() =>
        {
            try { while (Console.In.ReadLine() != null) { } } catch (Exception) { }
            done.Set();
        });
        reader.IsBackground = true;
        reader.Start();
        done.WaitOne();

        try { pub.Stop(); } catch (Exception) { }
        lock (Gate)
        {
            foreach (var d in Devices) try { ((IDisposable)d).Dispose(); } catch (Exception) { }
            Devices.Clear();
        }
        GC.KeepAlive(listener);
        return 0;
    }
}
