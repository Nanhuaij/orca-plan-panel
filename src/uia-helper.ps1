$ErrorActionPreference = 'Stop'

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8NoBom
[Console]::OutputEncoding = $utf8NoBom

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase

$csharp = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Automation;

public static class OrcaUiaHelper
{
    private static readonly object Sync = new object();
    private static AutomationElement _lastFocusedInput;
    private static AutomationElement _cachedWindow;
    private static HashSet<int> _orcaPids = new HashSet<int>();
    private static DateTime _pidsUpdatedAt = DateTime.MinValue;
    private static AutomationFocusChangedEventHandler _focusHandler;
    private static bool _listening;

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT
    {
        public uint type;
        public InputUnion u;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct InputUnion
    {
        [FieldOffset(0)]
        public KEYBDINPUT ki;
        [FieldOffset(0)]
        public MOUSEINPUT mi;
        [FieldOffset(0)]
        public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct HARDWAREINPUT
    {
        public uint uMsg;
        public ushort wParamL;
        public ushort wParamH;
    }

    private const uint INPUT_KEYBOARD = 1;
    private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const ushort VK_CONTROL = 0x11;
    private const ushort VK_END = 0x23;

    public sealed class WarmResult
    {
        public bool ok;
        public bool hasWindow;
        public bool hasFocused;
        public int candidates;
        public long warmMs;
    }

    public sealed class PingResult
    {
        public bool ok;
        public bool listening;
        public bool hasFocused;
    }

    public sealed class WriteResult
    {
        public bool ok;
        public string mode;
        public string source;
        public string reason;
        public string message;
        public int count;
        public bool appended;
        public bool focused;
        public long locateMs;
        public long readMs;
        public long writeMs;
        public long focusMs;
    }

    public sealed class ChatContextResult
    {
        public bool ok;
        public string reason;
        public string message;
        public string activeTabTitle;
        public string activeTabDescription;
        public string activeRowTitle;
        public string botName;
        public int chatInputs;
        public bool hasComposer;
    }

    private static bool HasClassToken(string className, string token)
    {
        if (string.IsNullOrEmpty(className) || string.IsNullOrEmpty(token)) return false;
        var padded = " " + className + " ";
        return padded.IndexOf(" " + token + " ", StringComparison.Ordinal) >= 0;
    }

    private static string ParseActiveTabTitle(string name)
    {
        string title = name.Trim();
        // The tab button name repeats the title after the close affordance.
        string[] closers = { " \u5173\u95ed\u9009\u9879\u5361 ", " Close Tab " };
        foreach (string closer in closers)
        {
            int at = title.IndexOf(closer, StringComparison.Ordinal);
            if (at > 0)
            {
                title = title.Substring(0, at).Trim();
                break;
            }
        }
        string[] states = { "\u5de5\u4f5c\u4e2d ", "Working " };
        foreach (string state in states)
        {
            if (title.StartsWith(state, StringComparison.Ordinal))
            {
                title = title.Substring(state.Length).Trim();
                break;
            }
        }
        string[] prefixes = { "\u5206\u652f\uff1a", "Branch: " };
        foreach (string prefix in prefixes)
        {
            if (title.StartsWith(prefix, StringComparison.Ordinal))
            {
                title = title.Substring(prefix.Length).Trim();
                break;
            }
        }
        return title;
    }

    private static HashSet<int> GetOrcaPids(bool forceRefresh)
    {
        lock (Sync)
        {
            if (!forceRefresh && _orcaPids.Count > 0 && (DateTime.UtcNow - _pidsUpdatedAt).TotalSeconds < 10)
            {
                return new HashSet<int>(_orcaPids);
            }
        }

        var next = new HashSet<int>();
        foreach (var proc in Process.GetProcessesByName("Orca"))
        {
            try
            {
                next.Add(proc.Id);
            }
            catch
            {
            }
            finally
            {
                proc.Dispose();
            }
        }

        lock (Sync)
        {
            _orcaPids = next;
            _pidsUpdatedAt = DateTime.UtcNow;
            return new HashSet<int>(_orcaPids);
        }
    }

    private static bool IsOrcaPid(int pid)
    {
        if (pid <= 0) return false;
        var pids = GetOrcaPids(false);
        if (pids.Contains(pid)) return true;
        pids = GetOrcaPids(true);
        return pids.Contains(pid);
    }

    private static bool HasAttachButtonNearby(AutomationElement edit)
    {
        var walker = TreeWalker.ControlViewWalker;
        var current = edit;
        Condition[] attachConditions = new Condition[AttachButtonNames.Length];
        for (int index = 0; index < AttachButtonNames.Length; index++)
        {
            attachConditions[index] = new AndCondition(
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button),
                new PropertyCondition(AutomationElement.NameProperty, AttachButtonNames[index])
            );
        }
        var attachCond = new OrCondition(attachConditions);

        for (int depth = 0; depth < 3; depth++)
        {
            AutomationElement parent = null;
            try
            {
                parent = walker.GetParent(current);
            }
            catch
            {
                return false;
            }
            if (parent == null) return false;

            try
            {
                var ct = parent.Current.ControlType;
                if (ct == ControlType.Window || ct == ControlType.Document) return false;
                var found = parent.FindFirst(TreeScope.Children, attachCond);
                if (found != null) return true;
            }
            catch
            {
                return false;
            }
            current = parent;
        }
        return false;
    }

    private static bool TryGetWritableValuePattern(AutomationElement el, out ValuePattern vp)
    {
        vp = null;
        try
        {
            object patternObj;
            if (!el.TryGetCurrentPattern(ValuePattern.Pattern, out patternObj)) return false;
            vp = patternObj as ValuePattern;
            if (vp == null) return false;
            return !vp.Current.IsReadOnly;
        }
        catch
        {
            vp = null;
            return false;
        }
    }

    // Orca's UI ships in several languages; match the composer by its placeholder
    // or by the attach button next to it, in either language.
    private static readonly string[] ChatInputPlaceholders = new string[]
    {
        "\u968f\u5fc3\u8f93\u5165", // 随心输入
        "Ask anything",
        "Type a message",
        "Send a message",
        "Message",
        "Ask Orca"
    };

    private static readonly string[] AttachButtonNames = new string[]
    {
        "\u9644\u52a0\u6587\u4ef6", // 附加文件
        "Attach",
        "Attach file",
        "Attach files",
        "Add attachment",
        "Add files"
    };

    private static bool IsChatInput(AutomationElement el, bool requireVisible, out ValuePattern vp)
    {
        vp = null;
        if (el == null) return false;
        try
        {
            var cur = el.Current;
            if (cur.ControlType != ControlType.Edit) return false;
            if (!cur.IsEnabled) return false;
            if (requireVisible && cur.IsOffscreen) return false;
            if (!IsOrcaPid(cur.ProcessId)) return false;
            if (!TryGetWritableValuePattern(el, out vp)) return false;

            var name = cur.Name ?? string.Empty;
            foreach (var placeholder in ChatInputPlaceholders)
            {
                if (name.StartsWith(placeholder, StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
            return HasAttachButtonNearby(el);
        }
        catch
        {
            vp = null;
            return false;
        }
    }

    private static void OnFocusChanged(object sender, AutomationFocusChangedEventArgs e)
    {
        var el = sender as AutomationElement;
        if (el == null) return;
        try
        {
            var cur = el.Current;
            if (cur.ControlType != ControlType.Edit) return;
            if (!IsOrcaPid(cur.ProcessId)) return;
            ValuePattern vp;
            if (IsChatInput(el, true, out vp))
            {
                lock (Sync)
                {
                    _lastFocusedInput = el;
                }
            }
        }
        catch
        {
        }
    }

    public static void EnsureListening()
    {
        lock (Sync)
        {
            if (_listening) return;
            try
            {
                _focusHandler = new AutomationFocusChangedEventHandler(OnFocusChanged);
                Automation.AddAutomationFocusChangedEventHandler(_focusHandler);
                _listening = true;
            }
            catch
            {
                _focusHandler = null;
                _listening = false;
            }
        }
    }

    public static void Shutdown()
    {
        lock (Sync)
        {
            if (_listening && _focusHandler != null)
            {
                try
                {
                    Automation.RemoveAutomationFocusChangedEventHandler(_focusHandler);
                }
                catch
                {
                }
                _focusHandler = null;
                _listening = false;
            }
            _lastFocusedInput = null;
            _cachedWindow = null;
        }
    }

    private static bool IsValidOrcaWindow(AutomationElement win)
    {
        if (win == null) return false;
        try
        {
            var cur = win.Current;
            if (cur.ControlType != ControlType.Window) return false;
            if (cur.IsOffscreen) return false;
            return IsOrcaPid(cur.ProcessId);
        }
        catch
        {
            return false;
        }
    }

    private static List<AutomationElement> FindOrcaWindows()
    {
        var result = new List<AutomationElement>();
        var pids = GetOrcaPids(true);
        if (pids.Count == 0) return result;

        var fg = GetForegroundWindow();
        AutomationElement fgWin = null;

        var root = AutomationElement.RootElement;
        var winCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Window);
        AutomationElementCollection children;
        try
        {
            children = root.FindAll(TreeScope.Children, winCond);
        }
        catch
        {
            return result;
        }

        foreach (AutomationElement child in children)
        {
            try
            {
                var cur = child.Current;
                if (cur.IsOffscreen) continue;
                if (!pids.Contains(cur.ProcessId)) continue;
                if (fg != IntPtr.Zero && new IntPtr(cur.NativeWindowHandle) == fg)
                {
                    fgWin = child;
                }
                else
                {
                    result.Add(child);
                }
            }
            catch
            {
            }
        }

        if (fgWin != null)
        {
            result.Insert(0, fgWin);
        }
        return result;
    }

    private static AutomationElement GetPrimaryWindow()
    {
        var fg = GetForegroundWindow();
        lock (Sync)
        {
            if (IsValidOrcaWindow(_cachedWindow))
            {
                try
                {
                    if (fg == IntPtr.Zero || new IntPtr(_cachedWindow.Current.NativeWindowHandle) == fg)
                    {
                        return _cachedWindow;
                    }
                }
                catch
                {
                    return _cachedWindow;
                }
            }
            else
            {
                _cachedWindow = null;
            }
        }

        var wins = FindOrcaWindows();
        if (wins.Count == 0)
        {
            lock (Sync)
            {
                return IsValidOrcaWindow(_cachedWindow) ? _cachedWindow : null;
            }
        }

        var chosen = wins[0];
        if (fg != IntPtr.Zero)
        {
            bool fgIsOrca = false;
            try
            {
                fgIsOrca = new IntPtr(chosen.Current.NativeWindowHandle) == fg;
            }
            catch
            {
            }
            if (!fgIsOrca)
            {
                lock (Sync)
                {
                    if (IsValidOrcaWindow(_cachedWindow))
                    {
                        return _cachedWindow;
                    }
                }
            }
        }

        lock (Sync)
        {
            _cachedWindow = chosen;
        }
        return chosen;
    }

    private static List<AutomationElement> FindAllChatInputs(AutomationElement win)
    {
        var list = new List<AutomationElement>();
        if (win == null) return list;

        var editCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit);
        AutomationElementCollection edits;
        try
        {
            edits = win.FindAll(TreeScope.Descendants, editCond);
        }
        catch
        {
            return list;
        }

        foreach (AutomationElement edit in edits)
        {
            ValuePattern vp;
            if (IsChatInput(edit, true, out vp))
            {
                list.Add(edit);
            }
        }
        return list;
    }

    private static void CaptureInitialFocusIfChatInput()
    {
        try
        {
            var focused = AutomationElement.FocusedElement;
            ValuePattern vp;
            if (IsChatInput(focused, true, out vp))
            {
                lock (Sync)
                {
                    _lastFocusedInput = focused;
                }
            }
        }
        catch
        {
        }
    }

    public static WarmResult Warm()
    {
        var sw = Stopwatch.StartNew();
        EnsureListening();
        CaptureInitialFocusIfChatInput();

        var win = GetPrimaryWindow();
        int count = 0;
        bool hasFocused = false;

        if (win != null)
        {
            var inputs = FindAllChatInputs(win);
            count = inputs.Count;
            lock (Sync)
            {
                ValuePattern vp;
                if (_lastFocusedInput != null && IsChatInput(_lastFocusedInput, true, out vp))
                {
                    hasFocused = true;
                }
                else if (inputs.Count == 1)
                {
                    _lastFocusedInput = inputs[0];
                    hasFocused = true;
                }
            }
        }

        sw.Stop();
        return new WarmResult
        {
            ok = true,
            hasWindow = win != null,
            hasFocused = hasFocused,
            candidates = count,
            warmMs = sw.ElapsedMilliseconds
        };
    }

    public static PingResult Ping()
    {
        bool listening;
        bool hasFocused = false;
        AutomationElement cached;
        lock (Sync)
        {
            listening = _listening;
            cached = _lastFocusedInput;
        }
        if (cached != null)
        {
            ValuePattern vp;
            hasFocused = IsChatInput(cached, true, out vp);
            if (!hasFocused)
            {
                lock (Sync)
                {
                    if (_lastFocusedInput == cached) _lastFocusedInput = null;
                }
            }
        }
        return new PingResult
        {
            ok = true,
            listening = listening,
            hasFocused = hasFocused
        };
    }

    public static ChatContextResult GetChatContext()
    {
        var win = GetPrimaryWindow();
        if (win == null)
        {
            return new ChatContextResult
            {
                ok = false,
                reason = "no_window",
                message = "\u672a\u627e\u5230 Orca \u7a97\u53e3"
            };
        }

        string activeTabTitle = "";
        string activeTabDescription = "";
        string activeRowTitle = "";
        System.Windows.Rect activeRowRect = System.Windows.Rect.Empty;

        AutomationElementCollection buttons;
        try
        {
            buttons = win.FindAll(
                TreeScope.Descendants,
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button)
            );
        }
        catch
        {
            buttons = null;
        }

        if (buttons != null)
        {
            foreach (AutomationElement button in buttons)
            {
                try
                {
                    var current = button.Current;
                    var className = current.ClassName ?? "";
                    var name = current.Name ?? "";
                    bool activeTab =
                        HasClassToken(className, "bg-tab-active") ||
                        HasClassToken(className, "bg-pill-active-bg");
                    if (activeTabTitle.Length == 0 && activeTab &&
                        className.IndexOf("w-full", StringComparison.Ordinal) >= 0 &&
                        name.Trim().Length > 0)
                    {
                        activeTabTitle = ParseActiveTabTitle(name);
                        activeTabDescription = "";
                    }
                    if (activeRowTitle.Length == 0 &&
                        className.IndexOf("group/bot-chat", StringComparison.Ordinal) >= 0 &&
                        HasClassToken(className, "bg-sidebar-accent") &&
                        name.Trim().Length > 0)
                    {
                        var dot = name.IndexOf(" \u00b7 ", StringComparison.Ordinal);
                        activeRowTitle = (dot > 0 ? name.Substring(0, dot) : name).Trim();
                        activeRowRect = current.BoundingRectangle;
                    }
                }
                catch
                {
                }
            }
        }

        string botName = "";
        if (!activeRowRect.IsEmpty && buttons != null)
        {
            double bestBottom = double.MinValue;
            foreach (AutomationElement button in buttons)
            {
                try
                {
                    var current = button.Current;
                    var name = current.Name ?? "";
                    string prefix = null;
                    foreach (var candidate in new string[]
                        { "\u6298\u53e0 ", "\u5c55\u5f00 ", "Collapse ", "Expand " })
                    {
                        if (name.StartsWith(candidate, StringComparison.OrdinalIgnoreCase))
                        {
                            prefix = candidate;
                            break;
                        }
                    }
                    if (prefix == null)
                    {
                        continue;
                    }
                    var label = name.Substring(prefix.Length).Trim();
                    if (label == "Bots" || label == "\u6240\u6709 bots" || label.Length == 0)
                    {
                        continue;
                    }
                    var rect = current.BoundingRectangle;
                    if (rect.IsEmpty) continue;
                    if (rect.Bottom <= activeRowRect.Top + 6 &&
                        rect.Left < activeRowRect.Right &&
                        rect.Right > activeRowRect.Left &&
                        rect.Bottom > bestBottom)
                    {
                        bestBottom = rect.Bottom;
                        botName = label;
                    }
                }
                catch
                {
                }
            }
        }

        if (activeTabTitle.Length > 0 && activeRowTitle.Length > 0 && botName.Length > 0)
        {
            bool tabMatchesBotRow =
                activeTabTitle.IndexOf(activeRowTitle, StringComparison.Ordinal) >= 0 ||
                activeRowTitle.IndexOf(activeTabTitle, StringComparison.Ordinal) >= 0 ||
                ((activeRowTitle == "\u4e3b\u804a\u5929" || activeRowTitle == "Home") &&
                 (activeTabTitle.IndexOf("\u4e3b\u804a\u5929", StringComparison.Ordinal) >= 0 ||
                  activeTabTitle.IndexOf("Home", StringComparison.Ordinal) >= 0 ||
                  activeTabTitle.IndexOf(botName, StringComparison.Ordinal) >= 0));
            if (!tabMatchesBotRow)
            {
                activeRowTitle = "";
                botName = "";
            }
        }

        var inputs = FindAllChatInputs(win);
        return new ChatContextResult
        {
            ok = true,
            activeTabTitle = activeTabTitle,
            activeTabDescription = activeTabDescription,
            activeRowTitle = activeRowTitle,
            botName = botName,
            chatInputs = inputs.Count,
            hasComposer = inputs.Count > 0
        };
    }

    private static string NormalizeNewlines(string value)
    {
        if (string.IsNullOrEmpty(value)) return string.Empty;
        return value.Replace("\r\n", "\n").Replace("\r", "\n");
    }

    private static string StripLeadingPlaceholder(string text, string placeholder)
    {
        if (string.IsNullOrEmpty(text) || string.IsNullOrEmpty(placeholder)) return text;
        if (!text.StartsWith(placeholder, StringComparison.Ordinal)) return text;
        if (text.Length == placeholder.Length) return string.Empty;
        if (text[placeholder.Length] == '\n' || text[placeholder.Length] == ' ')
        {
            return text.Substring(placeholder.Length + 1);
        }
        return text;
    }

    private static string CollapseBlankLines(string text)
    {
        if (string.IsNullOrEmpty(text)) return string.Empty;
        var lines = text.Split('\n');
        var nonEmpty = new List<string>(lines.Length);
        foreach (var line in lines)
        {
            var trimmed = line.TrimEnd();
            if (trimmed.Length > 0) nonEmpty.Add(trimmed);
        }
        return string.Join("\n", nonEmpty);
    }

    private static void SendCtrlEnd()
    {
        var inputs = new INPUT[4];
        inputs[0] = new INPUT
        {
            type = INPUT_KEYBOARD,
            u = new InputUnion { ki = new KEYBDINPUT { wVk = VK_CONTROL, dwFlags = 0 } }
        };
        inputs[1] = new INPUT
        {
            type = INPUT_KEYBOARD,
            u = new InputUnion { ki = new KEYBDINPUT { wVk = VK_END, dwFlags = KEYEVENTF_EXTENDEDKEY } }
        };
        inputs[2] = new INPUT
        {
            type = INPUT_KEYBOARD,
            u = new InputUnion { ki = new KEYBDINPUT { wVk = VK_END, dwFlags = KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP } }
        };
        inputs[3] = new INPUT
        {
            type = INPUT_KEYBOARD,
            u = new InputUnion { ki = new KEYBDINPUT { wVk = VK_CONTROL, dwFlags = KEYEVENTF_KEYUP } }
        };
        SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
    }

    public static WriteResult WritePrompt(string prompt)
    {
        EnsureListening();
        var locateSw = Stopwatch.StartNew();

        AutomationElement target = null;
        ValuePattern vp = null;
        string source = null;

        AutomationElement cachedFocused;
        lock (Sync)
        {
            cachedFocused = _lastFocusedInput;
        }

        if (cachedFocused != null && IsChatInput(cachedFocused, true, out vp))
        {
            target = cachedFocused;
            source = "focus";
        }
        else
        {
            lock (Sync)
            {
                if (_lastFocusedInput == cachedFocused) _lastFocusedInput = null;
            }

            var win = GetPrimaryWindow();
            if (win == null)
            {
                locateSw.Stop();
                return new WriteResult
                {
                    ok = false,
                    reason = "no_window",
                    message = "\u672a\u627e\u5230 Orca \u7a97\u53e3",
                    locateMs = locateSw.ElapsedMilliseconds
                };
            }

            var candidates = FindAllChatInputs(win);
            if (candidates.Count == 0)
            {
                // Retry once after refreshing window in case user switched windows
                lock (Sync) { _cachedWindow = null; }
                win = GetPrimaryWindow();
                if (win != null) candidates = FindAllChatInputs(win);
            }

            if (candidates.Count == 0)
            {
                locateSw.Stop();
                return new WriteResult
                {
                    ok = false,
                    reason = "not_found",
                    message = "\u672a\u627e\u5230\u804a\u5929\u8f93\u5165\u6846",
                    locateMs = locateSw.ElapsedMilliseconds
                };
            }

            if (candidates.Count > 1)
            {
                locateSw.Stop();
                return new WriteResult
                {
                    ok = false,
                    reason = "ambiguous",
                    count = candidates.Count,
                    message = "\u68c0\u6d4b\u5230\u591a\u4e2a\u804a\u5929\u8f93\u5165\u6846\uff0c\u8bf7\u5148\u70b9\u51fb\u76ee\u6807\u8f93\u5165\u6846",
                    locateMs = locateSw.ElapsedMilliseconds
                };
            }

            target = candidates[0];
            if (!TryGetWritableValuePattern(target, out vp))
            {
                locateSw.Stop();
                return new WriteResult
                {
                    ok = false,
                    reason = "readonly",
                    message = "\u804a\u5929\u8f93\u5165\u6846\u5f53\u524d\u4e0d\u53ef\u5199",
                    locateMs = locateSw.ElapsedMilliseconds
                };
            }
            source = "single";
            lock (Sync)
            {
                _lastFocusedInput = target;
            }
        }
        locateSw.Stop();

        var readSw = Stopwatch.StartNew();
        string existingRaw = string.Empty;
        try
        {
            existingRaw = vp.Current.Value ?? string.Empty;
        }
        catch (Exception ex)
        {
            readSw.Stop();
            lock (Sync)
            {
                if (_lastFocusedInput == target) _lastFocusedInput = null;
            }
            return new WriteResult
            {
                ok = false,
                reason = "write_failed",
                message = ex.Message,
                locateMs = locateSw.ElapsedMilliseconds,
                readMs = readSw.ElapsedMilliseconds
            };
        }
        readSw.Stop();

        var placeholder = string.Empty;
        try { placeholder = target.Current.Name ?? string.Empty; } catch { }

        var normalizedPrompt = NormalizeNewlines(prompt).Trim();
        var existing = StripLeadingPlaceholder(NormalizeNewlines(existingRaw), placeholder).Trim('\n');
        var appended = !string.IsNullOrWhiteSpace(existing);
        var nextText = appended ? (existing + "\n\n" + normalizedPrompt) : normalizedPrompt;
        var expectedEnd = CollapseBlankLines(normalizedPrompt);

        var writeSw = Stopwatch.StartNew();
        try
        {
            vp.SetValue(nextText);
            bool verified = false;
            string lastActual = string.Empty;
            int[] delays = new int[] { 15, 25, 40, 60, 100 };
            for (int i = 0; i <= delays.Length; i++)
            {
                var rawActual = NormalizeNewlines(vp.Current.Value ?? string.Empty);
                lastActual = CollapseBlankLines(StripLeadingPlaceholder(rawActual, placeholder));
                if (lastActual.EndsWith(expectedEnd, StringComparison.Ordinal))
                {
                    verified = true;
                    break;
                }
                if (i < delays.Length) Thread.Sleep(delays[i]);
            }
            if (!verified)
            {
                writeSw.Stop();
                return new WriteResult
                {
                    ok = false,
                    reason = "write_failed",
                    message = string.Format("verify timeout actualLen={0}", lastActual.Length),
                    locateMs = locateSw.ElapsedMilliseconds,
                    readMs = readSw.ElapsedMilliseconds,
                    writeMs = writeSw.ElapsedMilliseconds
                };
            }
        }
        catch (Exception ex)
        {
            writeSw.Stop();
            lock (Sync)
            {
                if (_lastFocusedInput == target) _lastFocusedInput = null;
            }
            return new WriteResult
            {
                ok = false,
                reason = "write_failed",
                message = ex.Message,
                locateMs = locateSw.ElapsedMilliseconds,
                readMs = readSw.ElapsedMilliseconds,
                writeMs = writeSw.ElapsedMilliseconds
            };
        }
        writeSw.Stop();

        var focusSw = Stopwatch.StartNew();
        bool focusedOk = false;
        try
        {
            target.SetFocus();
            Thread.Sleep(15);
            SendCtrlEnd();
            focusedOk = true;
        }
        catch
        {
            focusedOk = false;
        }
        focusSw.Stop();

        return new WriteResult
        {
            ok = true,
            mode = "input",
            source = source,
            appended = appended,
            focused = focusedOk,
            locateMs = locateSw.ElapsedMilliseconds,
            readMs = readSw.ElapsedMilliseconds,
            writeMs = writeSw.ElapsedMilliseconds,
            focusMs = focusSw.ElapsedMilliseconds
        };
    }
}
'@

Add-Type -TypeDefinition $csharp -ReferencedAssemblies UIAutomationClient, UIAutomationTypes, WindowsBase

function Write-JsonLine($obj) {
  [Console]::WriteLine(($obj | ConvertTo-Json -Compress))
}

try {
  while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $trimmed = $line.Trim()
    if ($trimmed.Length -eq 0) { continue }

    $req = $null
    try {
      $req = $trimmed | ConvertFrom-Json
    } catch {
      Write-JsonLine @{ id = $null; ok = $false; reason = 'bad_json'; message = $_.Exception.Message }
      continue
    }

    $id = $req.id
    $op = [string]$req.op
    try {
      switch ($op) {
        'warm' {
          $res = [OrcaUiaHelper]::Warm()
          Write-JsonLine @{
            id = $id
            ok = $res.ok
            hasWindow = $res.hasWindow
            hasFocused = $res.hasFocused
            candidates = $res.candidates
            warmMs = $res.warmMs
          }
        }
        'ping' {
          $res = [OrcaUiaHelper]::Ping()
          Write-JsonLine @{
            id = $id
            ok = $res.ok
            listening = $res.listening
            hasFocused = $res.hasFocused
          }
        }
        'chat-context' {
          $res = [OrcaUiaHelper]::GetChatContext()
          Write-JsonLine @{
            id = $id
            ok = $res.ok
            reason = $res.reason
            message = $res.message
            activeTabTitle = $res.activeTabTitle
            activeTabDescription = $res.activeTabDescription
            activeRowTitle = $res.activeRowTitle
            botName = $res.botName
            chatInputs = $res.chatInputs
            hasComposer = $res.hasComposer
          }
        }
        'write' {
          $prompt = [string]$req.prompt
          $res = [OrcaUiaHelper]::WritePrompt($prompt)
          Write-JsonLine @{
            id = $id
            ok = $res.ok
            mode = $res.mode
            source = $res.source
            reason = $res.reason
            message = $res.message
            count = $res.count
            appended = $res.appended
            focused = $res.focused
            locateMs = $res.locateMs
            readMs = $res.readMs
            writeMs = $res.writeMs
            focusMs = $res.focusMs
          }
        }
        'exit' {
          [OrcaUiaHelper]::Shutdown()
          Write-JsonLine @{ id = $id; ok = $true }
          break
        }
        default {
          Write-JsonLine @{ id = $id; ok = $false; reason = 'unknown_op'; message = "Unknown op: $op" }
        }
      }
      if ($op -eq 'exit') { break }
    } catch {
      Write-JsonLine @{ id = $id; ok = $false; reason = 'exception'; message = $_.Exception.Message }
    }
  }
} finally {
  [OrcaUiaHelper]::Shutdown()
}
