// Which apps are using the microphone now, and the titles of the windows calls
// happen in. Prints one line of JSON and exits:
//
//   {"mic":["ms-teams"],"windows":[{"app":"ms-teams","title":"Weekly sync | Microsoft Teams"}]}
//
// It asks Windows' audio mixer who is recording, as the volume mixer does. It
// never opens the microphone, so it hears nothing. Programs started by the
// process given as its argument (Buddy, and its browsers) are left out.
//
// Built by scripts/stage.mjs with the C# compiler that comes with Windows.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

static class Calls
{
    const int RENDER = 0, CAPTURE = 1, ACTIVE = 1;
    static readonly Regex ABOUT = new Regex(@"^(Google )?Meet\b|\b[a-z]{3}-[a-z]{4}-[a-z]{3}\b|Microsoft Teams|\bZoom\b");

    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumerator { }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceEnumerator { [PreserveSig] int EnumAudioEndpoints(int flow, int states, out IMMDeviceCollection devices); }

    [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceCollection { [PreserveSig] int GetCount(out int count); [PreserveSig] int Item(int i, out IMMDevice device); }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDevice { [PreserveSig] int Activate(ref Guid id, int context, IntPtr options, [MarshalAs(UnmanagedType.IUnknown)] out object made); }

    [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionManager2 { int Unused1(); int Unused2(); [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator sessions); }

    [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionEnumerator { [PreserveSig] int GetCount(out int count); [PreserveSig] int GetSession(int i, [MarshalAs(UnmanagedType.IUnknown)] out object session); }

    [ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionControl2
    {
        [PreserveSig] int GetState(out int state);
        int U1(); int U2(); int U3(); int U4(); int U5(); int U6(); int U7(); int U8();
        int U9(); int U10();
        [PreserveSig] int GetProcessId(out int pid);
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct ProcessEntry { public int Size, Usage, Id; public IntPtr Heap; public int Module, Threads, Parent, Priority, Flags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Exe; }

    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(int flags, int pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry e);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry e);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);

    delegate bool EachWindow(IntPtr w, IntPtr p);
    [DllImport("user32.dll")] static extern bool EnumWindows(EachWindow each, IntPtr p);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr w);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr w, StringBuilder text, int max);
    [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr w, out int pid);

    static readonly Dictionary<int, int> parents = new Dictionary<int, int>();
    static readonly Dictionary<int, string> names = new Dictionary<int, string>();

    static void Processes()
    {
        IntPtr all = CreateToolhelp32Snapshot(2, 0);
        if (all == new IntPtr(-1)) return;
        var e = new ProcessEntry(); e.Size = Marshal.SizeOf(typeof(ProcessEntry));
        for (bool more = Process32FirstW(all, ref e); more; more = Process32NextW(all, ref e))
        {
            parents[e.Id] = e.Parent;
            string exe = e.Exe.ToLowerInvariant();
            names[e.Id] = exe.EndsWith(".exe") ? exe.Substring(0, exe.Length - 4) : exe;
        }
        CloseHandle(all);
    }

    /** The app a process belongs to; null for one of Buddy's own. A web view belongs to whatever it is in. */
    static string AppOf(int pid, int own)
    {
        string app = null;
        for (int i = 0, p = pid; i < 12 && p != 0; i++)
        {
            string name;
            if (p == own) return null;
            if (!names.TryGetValue(p, out name)) break;
            if (app == null && name != "msedgewebview2") app = name;
            if (!parents.TryGetValue(p, out p)) break;
        }
        return app;
    }

    static List<int> Using(int flow)
    {
        var pids = new List<int>();
        var enumerator = (IMMDeviceEnumerator)(object)new MMDeviceEnumerator();
        IMMDeviceCollection devices; int count;
        if (enumerator.EnumAudioEndpoints(flow, 1, out devices) != 0 || devices.GetCount(out count) != 0) return pids;
        for (int d = 0; d < count; d++)
        {
            try
            {
                IMMDevice device; object made; IAudioSessionEnumerator sessions; int n;
                Guid id = typeof(IAudioSessionManager2).GUID;
                if (devices.Item(d, out device) != 0 || device.Activate(ref id, 23, IntPtr.Zero, out made) != 0) continue;
                if (((IAudioSessionManager2)made).GetSessionEnumerator(out sessions) != 0 || sessions.GetCount(out n) != 0) continue;
                for (int s = 0; s < n; s++)
                {
                    object session; int state, pid;
                    if (sessions.GetSession(s, out session) != 0) continue;
                    var control = (IAudioSessionControl2)session;
                    if (control.GetState(out state) == 0 && state == ACTIVE && control.GetProcessId(out pid) >= 0 && pid != 0) pids.Add(pid);
                }
            }
            catch (Exception) { /* a device that went away */ }
        }
        return pids;
    }

    static string Text(string s)
    {
        var o = new StringBuilder("\"");
        foreach (char c in s) { if (c == '"' || c == '\\') o.Append('\\').Append(c); else if (c < 32 || c > 126) o.AppendFormat("\\u{0:x4}", (int)c); else o.Append(c); }
        return o.Append('"').ToString();
    }

    [MTAThread]
    static int Main(string[] args)
    {
        int own = 0, flow = CAPTURE;
        foreach (string a in args) { if (a == "--speakers") flow = RENDER; else int.TryParse(a, out own); }     // --speakers: for testing
        Processes();
        var mic = new List<string>();
        foreach (int pid in Using(flow)) { string app = AppOf(pid, own); if (app != null && !mic.Contains(app)) mic.Add(app); }

        // A browser's window is only of interest if it is showing a call: what else someone is reading is their business.
        var browsers = new HashSet<string> { "msedge", "chrome", "firefox", "brave", "vivaldi", "opera", "arc" };
        var calls = new HashSet<string>(browsers) { "ms-teams", "teams", "zoom" };
        var windows = new List<string>();
        EnumWindows(delegate(IntPtr w, IntPtr p)
        {
            if (!IsWindowVisible(w)) return true;
            int pid; GetWindowThreadProcessId(w, out pid);
            string app = AppOf(pid, own);
            if (app == null || !calls.Contains(app)) return true;
            var title = new StringBuilder(400);
            if (GetWindowTextW(w, title, title.Capacity) > 0 && (!browsers.Contains(app) || ABOUT.IsMatch(title.ToString()))) windows.Add("{\"app\":" + Text(app) + ",\"title\":" + Text(title.ToString()) + "}");
            return true;
        }, IntPtr.Zero);

        Console.WriteLine("{\"mic\":[" + string.Join(",", mic.ConvertAll(Text).ToArray()) + "],\"windows\":[" + string.Join(",", windows.ToArray()) + "]}");
        return 0;
    }
}
