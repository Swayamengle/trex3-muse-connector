using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace Trex3MuseConnector
{
    internal sealed class AppSettings
    {
        public string relayUrl = "";
        public string protectedToken = "";
        public bool startWithMuse = true;
        public bool autostartWindows = true;
        public bool closeToTray = true;
        public bool darkMode = false;
        public bool showNotifications = true;
    }

    internal static class SettingsStore
    {
        private static readonly byte[] Entropy = Encoding.UTF8.GetBytes("Trex3MuseConnector-DPAPI-v2");
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

        public static string SettingsDir
        {
            get
            {
                return Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "MuseConnector"
                );
            }
        }

        public static string SettingsPath
        {
            get { return Path.Combine(SettingsDir, "settings.json"); }
        }

        public static string ProtectToken(string plain)
        {
            if (string.IsNullOrEmpty(plain)) return "";
            byte[] data = Encoding.UTF8.GetBytes(plain);
            byte[] enc = ProtectedData.Protect(data, Entropy, DataProtectionScope.CurrentUser);
            return Convert.ToBase64String(enc);
        }

        public static string UnprotectToken(string protectedB64)
        {
            if (string.IsNullOrEmpty(protectedB64)) return "";
            try
            {
                byte[] enc = Convert.FromBase64String(protectedB64);
                byte[] data = ProtectedData.Unprotect(enc, Entropy, DataProtectionScope.CurrentUser);
                return Encoding.UTF8.GetString(data);
            }
            catch
            {
                return "";
            }
        }

        public static string GenerateStrongToken()
        {
            byte[] buf = new byte[32];
            using (var rng = RandomNumberGenerator.Create())
            {
                rng.GetBytes(buf);
            }
            return Convert.ToBase64String(buf).TrimEnd('=').Replace('+', '-').Replace('/', '_');
        }

        private static Dictionary<string, string> ReadDotEnv(string path)
        {
            var dict = new Dictionary<string, string>(StringComparer.Ordinal);
            if (!File.Exists(path)) return dict;
            foreach (string raw in File.ReadAllLines(path, Encoding.UTF8))
            {
                string line = raw.Trim();
                if (line.Length == 0 || line.StartsWith("#")) continue;
                if (line.StartsWith("export ")) line = line.Substring(7).Trim();
                int eq = line.IndexOf('=');
                if (eq <= 0) continue;
                string k = line.Substring(0, eq).Trim();
                string v = line.Substring(eq + 1).Trim();
                if (v.Length >= 2 && ((v[0] == '"' && v[v.Length - 1] == '"') || (v[0] == '\'' && v[v.Length - 1] == '\'')))
                {
                    v = v.Substring(1, v.Length - 2);
                }
                if (k.Length > 0) dict[k] = v;
            }
            return dict;
        }

        public static AppSettings LoadOrMigrate(string repoRoot, out string plainToken, out string note)
        {
            note = "";
            if (File.Exists(SettingsPath))
            {
                try
                {
                    string raw = File.ReadAllText(SettingsPath, Encoding.UTF8);
                    AppSettings loaded = Json.Deserialize<AppSettings>(raw) ?? new AppSettings();
                    plainToken = UnprotectToken(loaded.protectedToken);
                    return loaded;
                }
                catch
                {
                    // Fall through to migration/init.
                }
            }

            var s = new AppSettings();
            string envPath = Path.Combine(repoRoot, ".env");
            Dictionary<string, string> env = ReadDotEnv(envPath);
            string envUrl = env.ContainsKey("RELAY_URL") ? env["RELAY_URL"].Trim().TrimEnd('/') : "";
            string envToken = env.ContainsKey("RELAY_TOKEN") ? env["RELAY_TOKEN"].Trim() : "";

            if (!string.IsNullOrEmpty(envUrl) || !string.IsNullOrEmpty(envToken))
            {
                s.relayUrl = envUrl;
                plainToken = envToken;
                s.protectedToken = ProtectToken(plainToken);
                note = "Migrated existing settings from .env into DPAPI-protected storage.";
            }
            else
            {
                s.relayUrl = "";
                plainToken = GenerateStrongToken();
                s.protectedToken = ProtectToken(plainToken);
                note = "Generated a new random relay token. Configure your relay URL in Settings.";
            }
            Save(s, plainToken);
            return s;
        }

        public static void Save(AppSettings s, string plainToken)
        {
            if (!Directory.Exists(SettingsDir))
            {
                Directory.CreateDirectory(SettingsDir);
            }
            s.relayUrl = (s.relayUrl ?? "").Trim().TrimEnd('/');
            s.protectedToken = ProtectToken((plainToken ?? "").Trim());
            string raw = Json.Serialize(s);
            File.WriteAllText(SettingsPath, raw, new UTF8Encoding(false));
        }
    }

    internal static class RelayHttp
    {
        private const string UserAgent = "trex3-muse-connector/2.0";
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

        static RelayHttp()
        {
            // Ensure TLS 1.2 for Cloudflare Workers / Render on .NET Framework 4.x.
            try
            {
                ServicePointManager.SecurityProtocol |= (SecurityProtocolType)3072 | (SecurityProtocolType)768;
            }
            catch { }
        }

        public static bool Ping(string relayUrl, out string message)
        {
            message = "";
            if (string.IsNullOrEmpty(relayUrl))
            {
                message = "Relay URL is not set.";
                return false;
            }
            try
            {
                var req = (HttpWebRequest)WebRequest.Create(relayUrl.TrimEnd('/') + "/health");
                req.Method = "GET";
                req.Timeout = 8000;
                req.UserAgent = UserAgent;
                req.Accept = "application/json";
                using (var resp = (HttpWebResponse)req.GetResponse())
                using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    string body = sr.ReadToEnd();
                    if ((int)resp.StatusCode == 200 && body.Contains("\"ok\":true"))
                    {
                        message = "Relay OK (" + (int)resp.StatusCode + ")";
                        return true;
                    }
                    message = "Unexpected response: HTTP " + (int)resp.StatusCode;
                    return false;
                }
            }
            catch (Exception ex)
            {
                message = ex.Message;
                return false;
            }
        }

        public static bool CreatePairCode(string relayUrl, string token, out string code, out string pairUrl, out long expiresAt, out string error)
        {
            code = "";
            pairUrl = "";
            expiresAt = 0;
            error = "";
            if (string.IsNullOrEmpty(relayUrl) || string.IsNullOrEmpty(token))
            {
                error = "Set Relay URL and Relay Token in Settings first.";
                return false;
            }
            try
            {
                var req = (HttpWebRequest)WebRequest.Create(relayUrl.TrimEnd('/') + "/pair/create");
                req.Method = "POST";
                req.Timeout = 10000;
                req.UserAgent = UserAgent;
                req.Accept = "application/json";
                req.ContentType = "application/json";
                req.Headers["Authorization"] = "Bearer " + token;
                req.ContentLength = 0;
                using (var resp = (HttpWebResponse)req.GetResponse())
                using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    string body = sr.ReadToEnd();
                    var map = Json.Deserialize<Dictionary<string, object>>(body);
                    code = map.ContainsKey("code") ? Convert.ToString(map["code"]) : "";
                    pairUrl = map.ContainsKey("pairUrl") ? Convert.ToString(map["pairUrl"]) : "";
                    expiresAt = map.ContainsKey("expiresAt") ? Convert.ToInt64(map["expiresAt"]) : 0;
                    if (string.IsNullOrEmpty(code) || string.IsNullOrEmpty(pairUrl))
                    {
                        error = "Relay did not return pairing code.";
                        return false;
                    }
                    return true;
                }
            }
            catch (WebException wex)
            {
                string detail = wex.Message;
                if (wex.Response != null)
                {
                    try
                    {
                        using (var sr = new StreamReader(wex.Response.GetResponseStream(), Encoding.UTF8))
                        {
                            detail = "HTTP " + (int)((HttpWebResponse)wex.Response).StatusCode + ": " + sr.ReadToEnd();
                        }
                    }
                    catch { }
                }
                error = detail;
                return false;
            }
            catch (Exception ex)
            {
                error = ex.Message;
                return false;
            }
        }

        public static bool GetPairStatus(string relayUrl, string token, string code, out bool phoneConfirmed, out bool exeApproved, out bool used, out long expiresAt, out string error)
        {
            phoneConfirmed = false;
            exeApproved = false;
            used = false;
            expiresAt = 0;
            error = "";
            if (string.IsNullOrEmpty(relayUrl) || string.IsNullOrEmpty(token) || string.IsNullOrEmpty(code))
            {
                error = "Missing relay config or code.";
                return false;
            }
            try
            {
                string url = relayUrl.TrimEnd('/') + "/pair/status?code=" + Uri.EscapeDataString(code);
                var req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = "GET";
                req.Timeout = 8000;
                req.UserAgent = UserAgent;
                req.Accept = "application/json";
                req.Headers["Authorization"] = "Bearer " + token;
                using (var resp = (HttpWebResponse)req.GetResponse())
                using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    var map = Json.Deserialize<Dictionary<string, object>>(sr.ReadToEnd());
                    if (map != null)
                    {
                        phoneConfirmed = map.ContainsKey("phoneConfirmed") && Convert.ToBoolean(map["phoneConfirmed"]);
                        exeApproved = map.ContainsKey("exeApproved") && Convert.ToBoolean(map["exeApproved"]);
                        used = map.ContainsKey("used") && Convert.ToBoolean(map["used"]);
                        expiresAt = map.ContainsKey("expiresAt") ? Convert.ToInt64(map["expiresAt"]) : 0;
                    }
                    return true;
                }
            }
            catch (WebException wex)
            {
                string detail = wex.Message;
                if (wex.Response != null)
                {
                    try
                    {
                        using (var sr = new StreamReader(wex.Response.GetResponseStream(), Encoding.UTF8))
                        {
                            detail = "HTTP " + (int)((HttpWebResponse)wex.Response).StatusCode + ": " + sr.ReadToEnd();
                        }
                    }
                    catch { }
                }
                error = detail;
                return false;
            }
            catch (Exception ex)
            {
                error = ex.Message;
                return false;
            }
        }

        public static bool ApprovePairCode(string relayUrl, string token, string code, out string error)
        {
            error = "";
            if (string.IsNullOrEmpty(relayUrl) || string.IsNullOrEmpty(token) || string.IsNullOrEmpty(code))
            {
                error = "Missing relay config or code.";
                return false;
            }
            try
            {
                string payload = Json.Serialize(new Dictionary<string, string> { { "code", code } });
                byte[] bytes = Encoding.UTF8.GetBytes(payload);
                var req = (HttpWebRequest)WebRequest.Create(relayUrl.TrimEnd('/') + "/pair/approve");
                req.Method = "POST";
                req.Timeout = 10000;
                req.UserAgent = UserAgent;
                req.Accept = "application/json";
                req.ContentType = "application/json";
                req.Headers["Authorization"] = "Bearer " + token;
                req.ContentLength = bytes.Length;
                using (var rs = req.GetRequestStream())
                {
                    rs.Write(bytes, 0, bytes.Length);
                }
                using (var resp = (HttpWebResponse)req.GetResponse())
                {
                    return (int)resp.StatusCode >= 200 && (int)resp.StatusCode < 300;
                }
            }
            catch (WebException wex)
            {
                string detail = wex.Message;
                if (wex.Response != null)
                {
                    try
                    {
                        using (var sr = new StreamReader(wex.Response.GetResponseStream(), Encoding.UTF8))
                        {
                            detail = "HTTP " + (int)((HttpWebResponse)wex.Response).StatusCode + ": " + sr.ReadToEnd();
                        }
                    }
                    catch { }
                }
                error = detail;
                return false;
            }
            catch (Exception ex)
            {
                error = ex.Message;
                return false;
            }
        }
    }

    internal sealed class MainForm : Form
    {
        private const string VersionText = "v2.0.0-dev";
        private const string TargetProcessName = "Muse.Root";
        private const string TaskName = "Trex3MuseConnector";
        private const int PollIntervalMs = 5000;
        private const int AbsentThreshold = 2;
        private const int BaseBackoffMs = 5000;
        private const int MaxBackoffMs = 60000;

        private readonly string _repoRoot;
        private readonly string _connectorScript;
        private readonly string _connectorLogPath;
        private readonly string _appLogPath;
        private readonly object _logLock = new object();
        private readonly object _procLock = new object();

        private AppSettings _settings;
        private string _plainToken = "";
        private int _ownedConnectorPid = 0;
        private int _absentCount = 0;
        private int _backoffMs = BaseBackoffMs;
        private DateTime _nextStartAllowed = DateTime.MinValue;
        private bool _manualStopped = false;
        private bool _startHiddenPending = false;
        private bool _allowExit = false;
        private bool _relayReachable = false;
        private string _relayStatusText = "Checking...";
        private long _pairExpiresAt = 0;
        private string _currentPairUrl = "";
        private string _currentPairCode = "";
        private bool _pairPhoneConfirmed = false;
        private bool _pairExeApproved = false;
        private bool _pairUsed = false;
        private bool _pairPollInFlight = false;

        private NotifyIcon _tray;
        private System.Windows.Forms.Timer _watchTimer;
        private System.Windows.Forms.Timer _uiTimer;
        private TabControl _tabs;

        // Dashboard controls
        private Label _lblMuseStatus;
        private Label _lblConnStatus;
        private Label _lblRelayStatus;
        private Label _lblLastActivity;
        private Button _btnStartStop;
        private CheckBox _chkStartWithMuse;
        private CheckBox _chkAutostart;
        private TextBox _txtTestOutput;

        // QR tab controls
        private PictureBox _picQr;
        private Label _lblPairCode;
        private Label _lblPairExpiry;
        private Label _lblPairStatus;
        private Button _btnSendConfig;
        private Label _lblPairNote;

        // Settings tab controls
        private TextBox _txtRelayUrl;
        private TextBox _txtRelayToken;
        private Button _btnShowToken;
        private CheckBox _chkCloseToTray;
        private CheckBox _chkSettingsAutostart;
        private CheckBox _chkSettingsStartWithMuse;
        private CheckBox _chkDarkMode;
        private CheckBox _chkNotifications;
        private Label _lblSettingsStatus;
        private bool _syncingToggles = false;

        // Logs tab controls
        private TextBox _txtLogs;

        public MainForm(string repoRoot, bool startMinimized)
        {
            _repoRoot = repoRoot;
            _connectorScript = Path.Combine(repoRoot, "laptop", "connector.py");
            _connectorLogPath = Path.Combine(repoRoot, "laptop", "connector.log");
            _appLogPath = Path.Combine(repoRoot, "laptop", "app.log");

            string migrationNote;
            _settings = SettingsStore.LoadOrMigrate(repoRoot, out _plainToken, out migrationNote);
            if (!string.IsNullOrEmpty(migrationNote)) Log("INFO", migrationNote);

            BuildUi();
            BuildTray();
            ApplyTheme(_settings.darkMode);
            Log("INFO", "MuseConnector " + VersionText + " started (repo=" + _repoRoot + ")");

            _watchTimer = new System.Windows.Forms.Timer();
            _watchTimer.Interval = PollIntervalMs;
            _watchTimer.Tick += delegate { PollTick(); };
            _watchTimer.Start();

            _uiTimer = new System.Windows.Forms.Timer();
            _uiTimer.Interval = 1500;
            _uiTimer.Tick += delegate { RefreshUiTick(); };
            _uiTimer.Start();

            // Initial immediate check + async relay health ping.
            PollTick();
            CheckRelayAsync();

            if (startMinimized)
            {
                _startHiddenPending = true;
            }
        }

        protected override void SetVisibleCore(bool value)
        {
            if (_startHiddenPending)
            {
                _startHiddenPending = false;
                if (!IsHandleCreated) CreateHandle();
                base.SetVisibleCore(false);
                return;
            }
            base.SetVisibleCore(value);
        }

        private void Log(string level, string msg)
        {
            string line = string.Format("[{0}] [{1}] {2}{3}",
                DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss"), level, msg, Environment.NewLine);
            lock (_logLock)
            {
                try { File.AppendAllText(_appLogPath, line, new UTF8Encoding(false)); } catch { }
            }
        }

        private static Icon CreateAppIcon()
        {
            using (var bmp = new Bitmap(32, 32))
            using (var g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);
                using (var b = new SolidBrush(Color.FromArgb(15, 118, 110)))
                    g.FillEllipse(b, 1, 1, 30, 30);
                using (var p = new Pen(Color.FromArgb(79, 209, 197), 2f))
                    g.DrawEllipse(p, 2, 2, 28, 28);
                using (var w = new SolidBrush(Color.White))
                {
                    g.FillRectangle(w, 13, 7, 6, 12);
                    g.FillEllipse(w, 13, 5, 6, 6);
                    g.FillEllipse(w, 13, 15, 6, 6);
                }
                using (var wp = new Pen(Color.White, 2f))
                {
                    g.DrawArc(wp, 9, 11, 14, 12, 0, 180);
                    g.DrawLine(wp, 16, 23, 16, 27);
                    g.DrawLine(wp, 12, 27, 20, 27);
                }
                return Icon.FromHandle(bmp.GetHicon());
            }
        }

        private void BuildTray()
        {
            var menu = new ContextMenuStrip();
            menu.Items.Add("Open Muse Connector", null, delegate { ShowFromTray("tray menu"); });
            menu.Items.Add("Pair Phone (QR)", null, delegate { ShowFromTray("tray menu QR"); _tabs.SelectedIndex = 1; });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Exit", null, delegate { ExitApp(); });

            _tray = new NotifyIcon
            {
                Icon = this.Icon,
                Text = "Muse Connector " + VersionText,
                ContextMenuStrip = menu,
                Visible = true
            };
            _tray.DoubleClick += delegate { ShowFromTray("tray double-click"); };
            _tray.MouseClick += delegate(object sender, MouseEventArgs e)
            {
                if (e.Button == MouseButtons.Left) ShowFromTray("tray left-click");
            };
        }

        public void ShowFromTray(string reason = "signal")
        {
            if (InvokeRequired)
            {
                try { BeginInvoke((MethodInvoker)delegate { ShowFromTray(reason); }); } catch { }
                return;
            }
            _startHiddenPending = false;
            Log("INFO", "ShowFromTray (" + reason + ")");
            Show();
            if (WindowState == FormWindowState.Minimized)
            {
                WindowState = FormWindowState.Normal;
            }
            BringToFront();
            Activate();
        }

        private void ExitApp()
        {
            _allowExit = true;
            _watchTimer.Stop();
            _uiTimer.Stop();
            StopOwnedConnector("app exit");
            _tray.Visible = false;
            _tray.Dispose();
            Close();
        }

        private const int WM_CLOSE = 0x0010;
        private const int WM_SYSCOMMAND = 0x0112;
        private const int SC_CLOSE = 0xF060;

        protected override void WndProc(ref Message m)
        {
            if (!_allowExit && _settings != null && _settings.closeToTray)
            {
                if (m.Msg == WM_CLOSE || (m.Msg == WM_SYSCOMMAND && (m.WParam.ToInt32() & 0xFFF0) == SC_CLOSE))
                {
                    Log("INFO", "Hide to tray (WndProc msg=0x" + m.Msg.ToString("X") + ")");
                    Hide();
                    return;
                }
            }
            base.WndProc(ref m);
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            Log("INFO", "OnFormClosing (allowExit=" + _allowExit + ", closeToTray=" + (_settings != null && _settings.closeToTray) + ", reason=" + e.CloseReason + ")");
            if (!_allowExit && e.CloseReason == CloseReason.UserClosing && _settings.closeToTray)
            {
                e.Cancel = true;
                Log("INFO", "Hide to tray (OnFormClosing)");
                // Do NOT toggle ShowInTaskbar here: changing it calls RecreateHandle()
                // which can re-show a hidden WinForms window. Hide() already removes
                // the taskbar button cleanly.
                Hide();
                return;
            }
            if (!_allowExit && e.CloseReason == CloseReason.UserClosing)
            {
                _allowExit = true;
                _watchTimer.Stop();
                _uiTimer.Stop();
                StopOwnedConnector("app closed");
                _tray.Visible = false;
                _tray.Dispose();
            }
            base.OnFormClosing(e);
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            Log("INFO", "OnFormClosed (reason=" + e.CloseReason + ")");
            base.OnFormClosed(e);
        }

        private void Notify(string title, string message, ToolTipIcon icon)
        {
            if (!_settings.showNotifications || _tray == null) return;
            try
            {
                _tray.ShowBalloonTip(3000, title, message, icon);
            }
            catch { }
        }

        private void ApplyTheme(bool dark)
        {
            Color bg = dark ? Color.FromArgb(15, 23, 42) : Color.FromArgb(248, 250, 252);
            Color card = dark ? Color.FromArgb(30, 41, 59) : Color.White;
            Color fg = dark ? Color.FromArgb(241, 245, 249) : Color.FromArgb(15, 23, 42);
            Color subFg = dark ? Color.FromArgb(148, 163, 184) : Color.FromArgb(71, 85, 105);
            Color inputBg = dark ? Color.FromArgb(15, 23, 42) : Color.White;
            Color btnBg = dark ? Color.FromArgb(51, 65, 85) : Color.FromArgb(226, 232, 240);

            BackColor = bg;
            foreach (TabPage tp in _tabs.TabPages)
            {
                tp.BackColor = bg;
                tp.ForeColor = fg;
                ApplyThemeRecursive(tp, bg, card, fg, subFg, inputBg, btnBg, dark);
            }
            // Keep QR area always crisp white for reliable phone camera scanning.
            if (_picQr != null) _picQr.BackColor = Color.White;
            if (_txtTestOutput != null)
            {
                _txtTestOutput.BackColor = Color.FromArgb(15, 23, 42);
                _txtTestOutput.ForeColor = Color.FromArgb(226, 232, 240);
            }
            if (_txtLogs != null)
            {
                _txtLogs.BackColor = Color.FromArgb(15, 23, 42);
                _txtLogs.ForeColor = Color.FromArgb(226, 232, 240);
            }
        }

        private static void ApplyThemeRecursive(Control parent, Color bg, Color card, Color fg, Color subFg, Color inputBg, Color btnBg, bool dark)
        {
            foreach (Control c in parent.Controls)
            {
                if (c is PictureBox) continue;
                string tag = c.Tag as string;

                if (tag == "surface")
                {
                    c.BackColor = bg;
                    c.ForeColor = fg;
                    ApplyThemeRecursive(c, bg, card, fg, subFg, inputBg, btnBg, dark);
                }
                else if (tag == "card" || c is GroupBox)
                {
                    c.BackColor = card;
                    c.ForeColor = fg;
                    ApplyThemeRecursive(c, bg, card, fg, subFg, inputBg, btnBg, dark);
                }
                else if (c is TableLayoutPanel || c is FlowLayoutPanel || c is Panel)
                {
                    c.BackColor = (parent.Tag as string == "card" || parent is GroupBox) ? card : bg;
                    c.ForeColor = fg;
                    ApplyThemeRecursive(c, bg, card, fg, subFg, inputBg, btnBg, dark);
                }
                else if (c is TextBox)
                {
                    c.BackColor = inputBg;
                    c.ForeColor = fg;
                }
                else if (c is Button)
                {
                    var b = (Button)c;
                    if (tag != "accent")
                    {
                        b.BackColor = btnBg;
                        b.ForeColor = fg;
                    }
                }
                else if (c is LinkLabel)
                {
                    var ll = (LinkLabel)c;
                    ll.LinkColor = dark ? Color.FromArgb(79, 209, 197) : Color.FromArgb(15, 118, 110);
                    ll.ActiveLinkColor = Color.FromArgb(20, 184, 166);
                    ll.BackColor = Color.Transparent;
                }
                else if (c is Label || c is CheckBox)
                {
                    if (tag == "muted") c.ForeColor = subFg;
                    else if (tag == "brand") c.ForeColor = dark ? Color.FromArgb(79, 209, 197) : Color.FromArgb(15, 118, 110);
                    else if (tag != "status") c.ForeColor = fg;
                    c.BackColor = Color.Transparent;
                }
            }
        }

        private static Panel MakeScrollSurface()
        {
            return new Panel
            {
                Dock = DockStyle.Fill,
                AutoScroll = true,
                Padding = new Padding(16),
                Tag = "surface"
            };
        }

        private static Panel MakeCard(Padding padding)
        {
            return new Panel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                AutoSizeMode = AutoSizeMode.GrowAndShrink,
                BackColor = Color.White,
                BorderStyle = BorderStyle.FixedSingle,
                Padding = padding,
                Margin = new Padding(0, 0, 0, 12),
                Tag = "card"
            };
        }

        private static Button MakeAccentButton(string text, int width, int height)
        {
            var b = new Button
            {
                Text = text,
                Size = new Size(width, height),
                BackColor = Color.FromArgb(15, 118, 110),
                ForeColor = Color.White,
                FlatStyle = FlatStyle.Flat,
                Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
                Cursor = Cursors.Hand,
                Tag = "accent",
                Margin = new Padding(0, 0, 8, 8)
            };
            b.FlatAppearance.BorderSize = 0;
            return b;
        }

        private static Button MakeSecondaryButton(string text, int width, int height)
        {
            var b = new Button
            {
                Text = text,
                Size = new Size(width, height),
                FlatStyle = FlatStyle.Flat,
                Font = new Font("Segoe UI", 9f),
                Cursor = Cursors.Hand,
                Margin = new Padding(0, 0, 8, 8)
            };
            b.FlatAppearance.BorderSize = 1;
            b.FlatAppearance.BorderColor = Color.FromArgb(148, 163, 184);
            return b;
        }

        private void BuildUi()
        {
            Text = "Muse Connector " + VersionText;
            AutoScaleMode = AutoScaleMode.Dpi;
            AutoScaleDimensions = new SizeF(96f, 96f);
            Size = new Size(820, 650);
            MinimumSize = new Size(680, 520);
            StartPosition = FormStartPosition.CenterScreen;
            Font = new Font("Segoe UI", 9.5f, FontStyle.Regular, GraphicsUnit.Point);
            BackColor = Color.FromArgb(248, 250, 252);
            Icon = CreateAppIcon();

            // Header bar (auto-sized so title + subtitle never clip at any DPI)
            var header = new Panel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                AutoSizeMode = AutoSizeMode.GrowAndShrink,
                BackColor = Color.FromArgb(15, 23, 42),
                Padding = new Padding(20, 12, 20, 14)
            };
            var hdrLayout = new TableLayoutPanel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                AutoSizeMode = AutoSizeMode.GrowAndShrink,
                ColumnCount = 1,
                RowCount = 2,
                BackColor = Color.Transparent,
                Margin = new Padding(0),
                Padding = new Padding(0)
            };
            hdrLayout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
            hdrLayout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            hdrLayout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            hdrLayout.Controls.Add(new Label
            {
                Text = "Muse Connector",
                ForeColor = Color.FromArgb(79, 209, 197),
                Font = new Font("Segoe UI", 15.5f, FontStyle.Bold),
                AutoSize = true,
                Margin = new Padding(0, 0, 0, 2)
            }, 0, 0);
            hdrLayout.Controls.Add(new Label
            {
                Text = "Amazfit T-Rex 3 voice bridge to Muse for Windows  •  " + VersionText,
                ForeColor = Color.FromArgb(148, 163, 184),
                Font = new Font("Segoe UI", 9f),
                AutoSize = true,
                Margin = new Padding(1, 2, 0, 0)
            }, 0, 1);
            header.Controls.Add(hdrLayout);
            Controls.Add(header);

            _tabs = new TabControl
            {
                Dock = DockStyle.Fill,
                Padding = new Point(14, 6),
                Font = new Font("Segoe UI", 9.5f)
            };
            _tabs.TabPages.Add(BuildDashboardTab());
            _tabs.TabPages.Add(BuildQrTab());
            _tabs.TabPages.Add(BuildSettingsTab());
            _tabs.TabPages.Add(BuildLogsTab());
            _tabs.TabPages.Add(BuildHelpTab());
            _tabs.TabPages.Add(BuildAboutTab());
            Controls.Add(_tabs);
            header.BringToFront();
            _tabs.BringToFront();
        }

        private Label MakeStatusCard(TableLayoutPanel grid, int col, string title)
        {
            var card = new Panel
            {
                Dock = DockStyle.Fill,
                BackColor = Color.White,
                BorderStyle = BorderStyle.FixedSingle,
                Padding = new Padding(12, 10, 12, 10),
                Margin = new Padding(col == 0 ? 0 : 6, 0, col == 3 ? 0 : 6, 0),
                MinimumSize = new Size(120, 72),
                Tag = "card"
            };
            var inner = new TableLayoutPanel
            {
                Dock = DockStyle.Fill,
                ColumnCount = 1,
                RowCount = 2,
                BackColor = Color.Transparent
            };
            inner.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            inner.RowStyles.Add(new RowStyle(SizeType.Percent, 100f));
            inner.Controls.Add(new Label
            {
                Text = title,
                ForeColor = Color.FromArgb(100, 116, 139),
                Font = new Font("Segoe UI", 8f, FontStyle.Bold),
                AutoSize = true,
                Tag = "muted",
                Margin = new Padding(0, 0, 0, 4)
            }, 0, 0);
            var val = new Label
            {
                Text = "...",
                ForeColor = Color.FromArgb(15, 23, 42),
                Font = new Font("Segoe UI", 11.5f, FontStyle.Bold),
                AutoSize = true,
                Anchor = AnchorStyles.Left | AnchorStyles.Top,
                Tag = "status",
                Margin = new Padding(0)
            };
            inner.Controls.Add(val, 0, 1);
            card.Controls.Add(inner);
            grid.Controls.Add(card, col, 0);
            return val;
        }

        private TabPage BuildDashboardTab()
        {
            var page = new TabPage("Dashboard");
            var root = new TableLayoutPanel
            {
                Dock = DockStyle.Fill,
                ColumnCount = 1,
                RowCount = 5,
                Padding = new Padding(16),
                Tag = "surface"
            };
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.Percent, 100f));

            // Row 0: 4 equal status cards
            var cards = new TableLayoutPanel
            {
                Dock = DockStyle.Top,
                ColumnCount = 4,
                RowCount = 1,
                Height = 84,
                Margin = new Padding(0, 0, 0, 12)
            };
            for (int i = 0; i < 4; i++) cards.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 25f));
            _lblMuseStatus = MakeStatusCard(cards, 0, "MUSE APP");
            _lblConnStatus = MakeStatusCard(cards, 1, "CONNECTOR");
            _lblRelayStatus = MakeStatusCard(cards, 2, "CLOUD RELAY");
            _lblLastActivity = MakeStatusCard(cards, 3, "LAST REPLY");
            root.Controls.Add(cards, 0, 0);

            // Row 1: Action bar
            var actions = new FlowLayoutPanel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                WrapContents = true,
                Margin = new Padding(0, 0, 0, 10)
            };
            _btnStartStop = MakeAccentButton("Start Connector", 164, 38);
            _btnStartStop.Click += delegate { ToggleConnector(); };
            actions.Controls.Add(_btnStartStop);

            _chkStartWithMuse = new CheckBox
            {
                Text = "Auto-start/stop with Muse app",
                Checked = _settings.startWithMuse,
                AutoSize = true,
                Margin = new Padding(12, 9, 14, 6)
            };
            _chkStartWithMuse.CheckedChanged += delegate
            {
                if (_syncingToggles) return;
                _syncingToggles = true;
                _settings.startWithMuse = _chkStartWithMuse.Checked;
                if (_chkSettingsStartWithMuse != null) _chkSettingsStartWithMuse.Checked = _chkStartWithMuse.Checked;
                SettingsStore.Save(_settings, _plainToken);
                _syncingToggles = false;
            };
            actions.Controls.Add(_chkStartWithMuse);

            _chkAutostart = new CheckBox
            {
                Text = "Start at Windows logon",
                Checked = IsScheduledTaskInstalled(),
                AutoSize = true,
                Margin = new Padding(4, 9, 0, 6)
            };
            _chkAutostart.CheckedChanged += delegate
            {
                if (_syncingToggles) return;
                _syncingToggles = true;
                ToggleAutostart(_chkAutostart.Checked);
                if (_chkSettingsAutostart != null) _chkSettingsAutostart.Checked = _chkAutostart.Checked;
                _syncingToggles = false;
            };
            actions.Controls.Add(_chkAutostart);
            root.Controls.Add(actions, 0, 1);

            // Row 2: Setup checklist card
            var grp = new GroupBox
            {
                Text = "Quick Setup Checklist",
                Dock = DockStyle.Top,
                AutoSize = true,
                Padding = new Padding(14, 10, 14, 12),
                Margin = new Padding(0, 0, 0, 12),
                Tag = "card"
            };
            grp.Controls.Add(new Label
            {
                Text =
                    "1. Open the Muse Windows app (connector starts automatically if checked above).\r\n" +
                    "2. Open 'Pair Phone (QR)' → scan with phone Camera → tap Confirm This Phone → tap Send config here → tap Auto-fill in Zepp.\r\n" +
                    "3. On your Amazfit T-Rex 3, open Muse Connector and tap Ping, then Speak!\r\n\r\n" +
                    "Note: Zepp OS requires the small Watch App + Side Service inside the Zepp phone app.",
                Dock = DockStyle.Fill,
                AutoSize = true,
                Font = new Font("Segoe UI", 9f),
                Tag = "muted"
            });
            root.Controls.Add(grp, 0, 2);

            // Row 3: Test buttons
            var tests = new FlowLayoutPanel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                WrapContents = true,
                Margin = new Padding(0, 0, 0, 8)
            };
            var btnPing = MakeSecondaryButton("Ping Relay", 124, 34);
            btnPing.Click += delegate { RunRelayPingUi(); };
            var btnPaste = MakeSecondaryButton("Paste Test", 124, 34);
            btnPaste.Click += delegate { RunConnectorFlagAsync("--paste-test"); };
            var btnApprove = MakeSecondaryButton("Approval Test", 136, 34);
            btnApprove.Click += delegate { RunConnectorFlagAsync("--approval-test"); };
            var btnPairNow = MakeSecondaryButton("Pair Phone (QR) →", 160, 34);
            btnPairNow.Click += delegate { _tabs.SelectedIndex = 1; };
            tests.Controls.AddRange(new Control[] { btnPing, btnPaste, btnApprove, btnPairNow });
            root.Controls.Add(tests, 0, 3);

            // Row 4: Output console fills remaining height
            _txtTestOutput = new TextBox
            {
                Dock = DockStyle.Fill,
                MinimumSize = new Size(0, 120),
                Multiline = true,
                ReadOnly = true,
                ScrollBars = ScrollBars.Vertical,
                Font = new Font("Consolas", 8.75f),
                BackColor = Color.FromArgb(15, 23, 42),
                ForeColor = Color.FromArgb(226, 232, 240),
                Text = "Ready. Use the test buttons above to verify relay connectivity, paste, or approval scanning."
            };
            root.Controls.Add(_txtTestOutput, 0, 4);

            page.Controls.Add(root);
            return page;
        }

        private TabPage BuildQrTab()
        {
            var page = new TabPage("Pair Phone (QR)");
            var surface = MakeScrollSurface();

            var layout = new TableLayoutPanel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                ColumnCount = 2,
                RowCount = 1,
                Margin = new Padding(0)
            };
            layout.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 316f));
            layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));

            var qrCard = new Panel
            {
                Dock = DockStyle.Top,
                Height = 304,
                BackColor = Color.White,
                BorderStyle = BorderStyle.FixedSingle,
                Padding = new Padding(12),
                Margin = new Padding(0, 0, 18, 12),
                Tag = "card"
            };
            _picQr = new PictureBox
            {
                Dock = DockStyle.Fill,
                SizeMode = PictureBoxSizeMode.Zoom,
                BackColor = Color.White
            };
            qrCard.Controls.Add(_picQr);
            layout.Controls.Add(qrCard, 0, 0);

            var right = new TableLayoutPanel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                ColumnCount = 1,
                RowCount = 6,
                Margin = new Padding(0)
            };
            right.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            right.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            right.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            right.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            right.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            right.RowStyles.Add(new RowStyle(SizeType.AutoSize));

            right.Controls.Add(new Label
            {
                Text = "Scan with your phone camera",
                Font = new Font("Segoe UI", 13.5f, FontStyle.Bold),
                AutoSize = true,
                Margin = new Padding(0, 0, 0, 4)
            }, 0, 0);

            _lblPairCode = new Label
            {
                Text = "---- ----",
                Font = new Font("Consolas", 22f, FontStyle.Bold),
                AutoSize = true,
                Tag = "brand",
                Margin = new Padding(0, 0, 0, 4)
            };
            right.Controls.Add(_lblPairCode, 0, 1);

            _lblPairExpiry = new Label
            {
                Text = "Click 'Generate New QR' to create a 5-minute one-time code.",
                AutoSize = true,
                Tag = "muted",
                Margin = new Padding(0, 0, 0, 12)
            };
            right.Controls.Add(_lblPairExpiry, 0, 2);

            var btnRow = new FlowLayoutPanel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                WrapContents = true,
                Margin = new Padding(0, 0, 0, 8)
            };
            var btnGen = MakeAccentButton("Generate New QR", 160, 38);
            btnGen.Click += delegate { GeneratePairingQrAsync(); };

            _btnSendConfig = MakeAccentButton("Send config", 132, 38);
            _btnSendConfig.Enabled = false;
            _btnSendConfig.BackColor = Color.FromArgb(100, 116, 139);
            _btnSendConfig.Click += delegate { SendPairConfigAsync(); };

            var btnCopyLink = MakeSecondaryButton("Copy Link", 96, 38);
            btnCopyLink.Click += delegate
            {
                if (!string.IsNullOrEmpty(_currentPairUrl)) Clipboard.SetText(_currentPairUrl);
            };
            var btnCopyCode = MakeSecondaryButton("Copy Code", 96, 38);
            btnCopyCode.Click += delegate
            {
                if (!string.IsNullOrEmpty(_currentPairCode)) Clipboard.SetText(_currentPairCode);
            };
            btnRow.Controls.AddRange(new Control[] { btnGen, _btnSendConfig, btnCopyLink, btnCopyCode });
            right.Controls.Add(btnRow, 0, 3);

            _lblPairStatus = new Label
            {
                Text = "Status: Waiting to generate QR.",
                Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
                AutoSize = true,
                Tag = "status",
                ForeColor = Color.FromArgb(100, 116, 139),
                Margin = new Padding(0, 4, 0, 12)
            };
            right.Controls.Add(_lblPairStatus, 0, 4);

            var infoCard = MakeCard(new Padding(14));
            _lblPairNote = new Label
            {
                Text =
                    "Auto-fill pairing (recommended):\r\n" +
                    "1. Point your phone Camera at the QR code.\r\n" +
                    "2. Tap 'Confirm This Phone' on the page that opens.\r\n" +
                    "3. Here in Muse Connector, tap 'Send config'.\r\n" +
                    "4. Open Zepp → Muse Connector → Settings and tap 'Auto-fill'.\r\n\r\n" +
                    "Fallback: You can still tap 'Copy Pairing Link' on the phone page\r\n" +
                    "and paste it in Zepp settings under 'Pairing Link or Code'.\r\n" +
                    "One-time code, expires in 5 minutes.",
                Dock = DockStyle.Fill,
                AutoSize = true,
                Font = new Font("Segoe UI", 9f),
                Tag = "muted"
            };
            infoCard.Controls.Add(_lblPairNote);
            right.Controls.Add(infoCard, 0, 5);

            layout.Controls.Add(right, 1, 0);
            surface.Controls.Add(layout);
            page.Controls.Add(surface);
            return page;
        }

        private TabPage BuildSettingsTab()
        {
            var page = new TabPage("Settings");
            var surface = MakeScrollSurface();

            var stack = new TableLayoutPanel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                ColumnCount = 1,
                RowCount = 4,
                Margin = new Padding(0)
            };
            stack.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            stack.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            stack.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            stack.RowStyles.Add(new RowStyle(SizeType.AutoSize));

            // Relay card
            var relayCard = new GroupBox
            {
                Text = "Cloud Relay Connection",
                Dock = DockStyle.Top,
                AutoSize = true,
                Padding = new Padding(14, 12, 14, 14),
                Margin = new Padding(0, 0, 0, 12),
                Tag = "card"
            };
            var relayGrid = new TableLayoutPanel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                ColumnCount = 2,
                RowCount = 6
            };
            relayGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
            relayGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 96f));

            relayGrid.Controls.Add(new Label
            {
                Text = "Cloud Relay URL",
                Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
                AutoSize = true,
                Margin = new Padding(0, 0, 0, 4)
            }, 0, 0);
            relayGrid.SetColumnSpan(relayGrid.GetControlFromPosition(0, 0), 2);

            _txtRelayUrl = new TextBox
            {
                Text = _settings.relayUrl,
                Dock = DockStyle.Fill,
                Margin = new Padding(0, 0, 0, 4)
            };
            relayGrid.Controls.Add(_txtRelayUrl, 0, 1);
            relayGrid.SetColumnSpan(_txtRelayUrl, 2);

            var lblUrlHelp = new Label
            {
                Text = "Your HTTPS relay endpoint (e.g. https://trex3-muse-relay.<name>.workers.dev).",
                AutoSize = true,
                Tag = "muted",
                Font = new Font("Segoe UI", 8.5f),
                Margin = new Padding(0, 0, 0, 10)
            };
            relayGrid.Controls.Add(lblUrlHelp, 0, 2);
            relayGrid.SetColumnSpan(lblUrlHelp, 2);

            var lblTok = new Label
            {
                Text = "Relay Token (secret, stored DPAPI-encrypted on this Windows account)",
                Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
                AutoSize = true,
                Margin = new Padding(0, 0, 0, 4)
            };
            relayGrid.Controls.Add(lblTok, 0, 3);
            relayGrid.SetColumnSpan(lblTok, 2);

            _txtRelayToken = new TextBox
            {
                Text = _plainToken,
                UseSystemPasswordChar = true,
                Dock = DockStyle.Fill,
                Margin = new Padding(0, 2, 8, 6)
            };
            _btnShowToken = MakeSecondaryButton("Show", 88, 30);
            _btnShowToken.Dock = DockStyle.Fill;
            _btnShowToken.Margin = new Padding(0, 0, 0, 6);
            _btnShowToken.Click += delegate
            {
                _txtRelayToken.UseSystemPasswordChar = !_txtRelayToken.UseSystemPasswordChar;
                _btnShowToken.Text = _txtRelayToken.UseSystemPasswordChar ? "Show" : "Hide";
            };
            relayGrid.Controls.Add(_txtRelayToken, 0, 4);
            relayGrid.Controls.Add(_btnShowToken, 1, 4);

            var saveRow = new FlowLayoutPanel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                WrapContents = true,
                Margin = new Padding(0, 6, 0, 0)
            };
            var btnSave = MakeAccentButton("Save Settings", 142, 36);
            btnSave.Click += delegate { SaveSettingsFromUi(); };
            var btnNewToken = MakeSecondaryButton("Generate New Token", 168, 36);
            btnNewToken.Click += delegate
            {
                var r = MessageBox.Show(
                    "Generate a new random token? You will also need to update RELAY_TOKEN on your relay and re-pair your watch.",
                    "Confirm New Token",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Warning
                );
                if (r == DialogResult.Yes)
                {
                    _txtRelayToken.Text = SettingsStore.GenerateStrongToken();
                    _lblSettingsStatus.Text = "New token generated (click Save Settings to persist).";
                }
            };
            saveRow.Controls.AddRange(new Control[] { btnSave, btnNewToken });
            relayGrid.Controls.Add(saveRow, 0, 5);
            relayGrid.SetColumnSpan(saveRow, 2);

            relayCard.Controls.Add(relayGrid);
            stack.Controls.Add(relayCard, 0, 0);

            _lblSettingsStatus = new Label
            {
                Text = "Settings stored at: " + SettingsStore.SettingsPath,
                AutoSize = true,
                Tag = "muted",
                Font = new Font("Segoe UI", 8.5f),
                Margin = new Padding(2, 0, 0, 12)
            };
            stack.Controls.Add(_lblSettingsStatus, 0, 1);

            // Behavior & Appearance card
            var grpPrefs = new GroupBox
            {
                Text = "App Behavior & Appearance",
                Dock = DockStyle.Top,
                AutoSize = true,
                Padding = new Padding(14, 12, 14, 14),
                Margin = new Padding(0, 0, 0, 12),
                Tag = "card"
            };
            var prefGrid = new TableLayoutPanel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                ColumnCount = 2,
                RowCount = 3
            };
            prefGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 58f));
            prefGrid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 42f));

            _chkCloseToTray = new CheckBox
            {
                Text = "Close to tray (X button minimizes instead of quitting)",
                Checked = _settings.closeToTray,
                AutoSize = true,
                Margin = new Padding(0, 2, 12, 8)
            };
            _chkCloseToTray.CheckedChanged += delegate
            {
                _settings.closeToTray = _chkCloseToTray.Checked;
                SettingsStore.Save(_settings, _plainToken);
            };

            _chkDarkMode = new CheckBox
            {
                Text = "Dark mode (keeps QR code white for camera scanning)",
                Checked = _settings.darkMode,
                AutoSize = true,
                Margin = new Padding(0, 2, 12, 8)
            };
            _chkDarkMode.CheckedChanged += delegate
            {
                _settings.darkMode = _chkDarkMode.Checked;
                SettingsStore.Save(_settings, _plainToken);
                ApplyTheme(_settings.darkMode);
            };

            _chkNotifications = new CheckBox
            {
                Text = "Show tray notifications on connect / error",
                Checked = _settings.showNotifications,
                AutoSize = true,
                Margin = new Padding(0, 2, 12, 2)
            };
            _chkNotifications.CheckedChanged += delegate
            {
                _settings.showNotifications = _chkNotifications.Checked;
                SettingsStore.Save(_settings, _plainToken);
            };

            _chkSettingsStartWithMuse = new CheckBox
            {
                Text = "Start connector with Muse",
                Checked = _settings.startWithMuse,
                AutoSize = true,
                Margin = new Padding(0, 2, 0, 8)
            };
            _chkSettingsStartWithMuse.CheckedChanged += delegate
            {
                if (_syncingToggles) return;
                _syncingToggles = true;
                _settings.startWithMuse = _chkSettingsStartWithMuse.Checked;
                if (_chkStartWithMuse != null) _chkStartWithMuse.Checked = _chkSettingsStartWithMuse.Checked;
                SettingsStore.Save(_settings, _plainToken);
                _syncingToggles = false;
            };

            _chkSettingsAutostart = new CheckBox
            {
                Text = "Start with Windows",
                Checked = IsScheduledTaskInstalled(),
                AutoSize = true,
                Margin = new Padding(0, 2, 0, 8)
            };
            _chkSettingsAutostart.CheckedChanged += delegate
            {
                if (_syncingToggles) return;
                _syncingToggles = true;
                ToggleAutostart(_chkSettingsAutostart.Checked);
                if (_chkAutostart != null) _chkAutostart.Checked = _chkSettingsAutostart.Checked;
                _syncingToggles = false;
            };

            prefGrid.Controls.Add(_chkCloseToTray, 0, 0);
            prefGrid.Controls.Add(_chkSettingsStartWithMuse, 1, 0);
            prefGrid.Controls.Add(_chkDarkMode, 0, 1);
            prefGrid.Controls.Add(_chkSettingsAutostart, 1, 1);
            prefGrid.Controls.Add(_chkNotifications, 0, 2);

            grpPrefs.Controls.Add(prefGrid);
            stack.Controls.Add(grpPrefs, 0, 2);

            stack.Controls.Add(new Label
            {
                Text = "Multi-user note: each relay uses one RELAY_TOKEN today. New users should deploy their own free Cloudflare Worker (docs/CLOUD-DEPLOY.md).",
                AutoSize = true,
                Dock = DockStyle.Top,
                Tag = "muted",
                Font = new Font("Segoe UI", 8.5f),
                Margin = new Padding(2, 0, 0, 8)
            }, 0, 3);

            surface.Controls.Add(stack);
            page.Controls.Add(surface);
            return page;
        }

        private TabPage BuildHelpTab()
        {
            var page = new TabPage("Help");
            var surface = MakeScrollSurface();

            var stack = new TableLayoutPanel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                ColumnCount = 1,
                RowCount = 2
            };
            stack.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            stack.RowStyles.Add(new RowStyle(SizeType.AutoSize));

            var grpSteps = new GroupBox
            {
                Text = "How to Set Up & Use",
                Dock = DockStyle.Top,
                AutoSize = true,
                Padding = new Padding(16, 12, 16, 14),
                Margin = new Padding(0, 0, 0, 14),
                Tag = "card"
            };
            grpSteps.Controls.Add(new Label
            {
                Text =
                    "1. Install watch app: Enable Developer Mode in Zepp app → scan the Zeus preview QR to install Muse Connector on your Amazfit T-Rex 3.\r\n\r\n" +
                    "2. Pair your phone (Auto-fill): Open 'Pair Phone (QR)' → click Generate New QR → scan with your phone Camera app → tap 'Confirm This Phone' → return here and tap 'Send config' → open Zepp → Muse Connector → Settings and tap 'Auto-fill'.\r\n\r\n" +
                    "3. Fallback pairing: Copy the link on the phone page and paste into 'Pairing Link or Code' in Zepp settings.\r\n\r\n" +
                    "4. Talk from your watch: Tap Ping to confirm 'Relay OK', then tap Speak (or Type).\r\n\r\n" +
                    "5. Approvals: When Muse asks permission on your laptop, your watch vibrates and shows Approve / Deny. Press top-right SELECT (or tap Approve) to allow once, BACK (or tap Deny) to reject. Voice cannot approve requests.",
                Dock = DockStyle.Fill,
                AutoSize = true,
                Font = new Font("Segoe UI", 9.25f)
            });
            stack.Controls.Add(grpSteps, 0, 0);

            var grpTrouble = new GroupBox
            {
                Text = "Troubleshooting Checklist",
                Dock = DockStyle.Top,
                AutoSize = true,
                Padding = new Padding(16, 12, 16, 14),
                Margin = new Padding(0, 0, 0, 8),
                Tag = "card"
            };
            grpTrouble.Controls.Add(new Label
            {
                Text =
                    "• Zepp app battery: On your phone, set Zepp battery usage to Unrestricted so background bridging keeps working while the screen is locked.\r\n\r\n" +
                    "• Bluetooth: Keep Bluetooth ON and watch connected to your phone.\r\n\r\n" +
                    "• Muse app: Keep the Muse Windows app open on your PC (it may stay minimized in the taskbar).\r\n\r\n" +
                    "• Logs: Check the Logs tab if a prompt fails or times out.\r\n\r\n" +
                    "• Dark mode / blurry text: Restart the app once after changing Windows display scaling.",
                Dock = DockStyle.Fill,
                AutoSize = true,
                Font = new Font("Segoe UI", 9.25f)
            });
            stack.Controls.Add(grpTrouble, 0, 1);

            surface.Controls.Add(stack);
            page.Controls.Add(surface);
            return page;
        }

        private TabPage BuildAboutTab()
        {
            var page = new TabPage("About");
            var surface = MakeScrollSurface();

            var card = MakeCard(new Padding(24, 22, 24, 22));
            var grid = new TableLayoutPanel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                ColumnCount = 1,
                RowCount = 4
            };
            grid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            grid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            grid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            grid.RowStyles.Add(new RowStyle(SizeType.AutoSize));

            grid.Controls.Add(new Label
            {
                Text = "Muse Connector",
                Font = new Font("Segoe UI", 19f, FontStyle.Bold),
                AutoSize = true,
                Tag = "brand",
                Margin = new Padding(0, 0, 0, 4)
            }, 0, 0);

            grid.Controls.Add(new Label
            {
                Text = "Version " + VersionText + "  •  Free & open personal watch-to-Muse bridge",
                Font = new Font("Segoe UI", 9.5f),
                AutoSize = true,
                Tag = "muted",
                Margin = new Padding(0, 0, 0, 16)
            }, 0, 1);

            grid.Controls.Add(new Label
            {
                Text =
                    "Created by: Swayam Mengle\r\n\r\n" +
                    "Supported watch: Amazfit T-Rex 3 (480×480 round, Zepp OS 4.0)\r\n\r\n" +
                    "Relay: Permanently free Cloudflare Workers + SQLite Durable Object\r\n" +
                    "            (optional local Node.js relay included in relay/server.js)\r\n\r\n" +
                    "Note: Zepp OS requires the Watch App + Side Service inside the Zepp phone app.",
                AutoSize = true,
                Font = new Font("Segoe UI", 9.5f),
                Margin = new Padding(0, 0, 0, 18)
            }, 0, 2);

            var lnk = new LinkLabel
            {
                Text = "https://github.com/Swayamengle/trex3-muse-connector",
                Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
                AutoSize = true,
                Margin = new Padding(0)
            };
            lnk.LinkClicked += delegate
            {
                try { Process.Start("https://github.com/Swayamengle/trex3-muse-connector"); } catch { }
            };
            grid.Controls.Add(lnk, 0, 3);

            card.Controls.Add(grid);
            surface.Controls.Add(card);
            page.Controls.Add(surface);
            return page;
        }

        private TabPage BuildLogsTab()
        {
            var page = new TabPage("Logs");
            var root = new TableLayoutPanel
            {
                Dock = DockStyle.Fill,
                ColumnCount = 1,
                RowCount = 2,
                Padding = new Padding(16),
                Tag = "surface"
            };
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.Percent, 100f));

            var bar = new FlowLayoutPanel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                Margin = new Padding(0, 0, 0, 8)
            };
            var btnRefresh = MakeSecondaryButton("Refresh", 96, 32);
            btnRefresh.Click += delegate { LoadLogsTail(); };
            var btnOpenDir = MakeSecondaryButton("Open Log Folder", 136, 32);
            btnOpenDir.Click += delegate
            {
                try { Process.Start("explorer.exe", Path.GetDirectoryName(_connectorLogPath)); } catch { }
            };
            bar.Controls.AddRange(new Control[] { btnRefresh, btnOpenDir });
            root.Controls.Add(bar, 0, 0);

            _txtLogs = new TextBox
            {
                Dock = DockStyle.Fill,
                Multiline = true,
                ReadOnly = true,
                ScrollBars = ScrollBars.Both,
                WordWrap = false,
                Font = new Font("Consolas", 8.5f),
                BackColor = Color.FromArgb(15, 23, 42),
                ForeColor = Color.FromArgb(226, 232, 240)
            };
            root.Controls.Add(_txtLogs, 0, 1);

            page.Controls.Add(root);
            return page;
        }

        private void SaveSettingsFromUi()
        {
            _settings.relayUrl = _txtRelayUrl.Text.Trim().TrimEnd('/');
            _plainToken = _txtRelayToken.Text.Trim();
            SettingsStore.Save(_settings, _plainToken);
            _lblSettingsStatus.Text = "Saved at " + DateTime.Now.ToString("HH:mm:ss") + " (DPAPI encrypted).";
            Log("INFO", "Settings saved (relay host=" + SafeHost(_settings.relayUrl) + ")");
            CheckRelayAsync();
        }

        private static string SafeHost(string url)
        {
            try
            {
                var u = new Uri(url);
                return u.GetLeftPart(UriPartial.Authority);
            }
            catch
            {
                return "<invalid>";
            }
        }

        private string FindPythonExe(bool windowed)
        {
            string embedPy = Path.Combine(_repoRoot, "python", windowed ? "pythonw.exe" : "python.exe");
            if (File.Exists(embedPy)) return embedPy;

            string venvPy = Path.Combine(_repoRoot, "laptop", ".venv", "Scripts", windowed ? "pythonw.exe" : "python.exe");
            if (File.Exists(venvPy)) return venvPy;

            return windowed ? "pythonw.exe" : "python.exe";
        }

        private static bool IsProcessRunning(string name)
        {
            Process[] procs = null;
            try
            {
                procs = Process.GetProcessesByName(name);
                bool found = procs.Length > 0;
                foreach (var p in procs) p.Dispose();
                return found;
            }
            catch
            {
                return false;
            }
        }

        private static bool IsPidAlive(int pid)
        {
            if (pid <= 0) return false;
            try
            {
                using (var p = Process.GetProcessById(pid)) return !p.HasExited;
            }
            catch { return false; }
        }

        private void StartConnector(string reason)
        {
            lock (_procLock)
            {
                if (IsPidAlive(_ownedConnectorPid)) return;
                if (!File.Exists(_connectorScript))
                {
                    Log("ERROR", "connector.py not found at " + _connectorScript);
                    return;
                }
                string py = FindPythonExe(true);
                var psi = new ProcessStartInfo
                {
                    FileName = py,
                    Arguments = "-u \"" + _connectorScript + "\"",
                    WorkingDirectory = _repoRoot,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden
                };
                if (!string.IsNullOrEmpty(_settings.relayUrl)) psi.EnvironmentVariables["RELAY_URL"] = _settings.relayUrl;
                if (!string.IsNullOrEmpty(_plainToken)) psi.EnvironmentVariables["RELAY_TOKEN"] = _plainToken;

                var proc = Process.Start(psi);
                if (proc != null)
                {
                    _ownedConnectorPid = proc.Id;
                    proc.Dispose();
                    _manualStopped = false;
                    Log("INFO", "Started connector pid=" + _ownedConnectorPid + " (" + reason + ")");
                    Notify("Muse Connector", "Connector started (" + reason + ").", ToolTipIcon.Info);
                }
            }
        }

        private void StopOwnedConnector(string reason)
        {
            int pid;
            lock (_procLock)
            {
                pid = _ownedConnectorPid;
                _ownedConnectorPid = 0;
            }
            if (pid <= 0 || !IsPidAlive(pid)) return;
            Log("INFO", "Stopping connector pid=" + pid + " (" + reason + ")");
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = "taskkill.exe",
                    Arguments = "/T /F /PID " + pid,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden
                };
                using (var k = Process.Start(psi))
                {
                    if (k != null) k.WaitForExit(5000);
                }
            }
            catch (Exception ex)
            {
                Log("WARN", "taskkill failed: " + ex.Message);
            }
        }

        private void ToggleConnector()
        {
            if (IsPidAlive(_ownedConnectorPid))
            {
                _manualStopped = true;
                StopOwnedConnector("user clicked Stop");
            }
            else
            {
                _manualStopped = false;
                StartConnector("user clicked Start");
            }
            RefreshUiTick();
        }

        private void PollTick()
        {
            bool museOpen = IsProcessRunning(TargetProcessName);
            bool alive = IsPidAlive(_ownedConnectorPid);

            if (_ownedConnectorPid > 0 && !alive)
            {
                if (museOpen && !_manualStopped)
                {
                    Log("WARN", "Connector exited unexpectedly while Muse is open; backoff=" + _backoffMs + "ms");
                    Notify("Muse Connector", "Connector stopped unexpectedly — retrying shortly.", ToolTipIcon.Warning);
                    _nextStartAllowed = DateTime.UtcNow.AddMilliseconds(_backoffMs);
                    _backoffMs = Math.Min(_backoffMs * 2, MaxBackoffMs);
                }
                _ownedConnectorPid = 0;
            }

            if (museOpen)
            {
                _absentCount = 0;
                if (_settings.startWithMuse && !_manualStopped && _ownedConnectorPid == 0 && DateTime.UtcNow >= _nextStartAllowed)
                {
                    try { StartConnector("Muse app detected"); }
                    catch (Exception ex)
                    {
                        Log("ERROR", "Start failed: " + ex.Message);
                        _nextStartAllowed = DateTime.UtcNow.AddMilliseconds(_backoffMs);
                        _backoffMs = Math.Min(_backoffMs * 2, MaxBackoffMs);
                    }
                }
            }
            else
            {
                _absentCount++;
                if (_settings.startWithMuse && _ownedConnectorPid > 0 && _absentCount >= AbsentThreshold)
                {
                    StopOwnedConnector("Muse absent for 2 consecutive polls");
                    _backoffMs = BaseBackoffMs;
                    _nextStartAllowed = DateTime.MinValue;
                }
            }
        }

        private void CheckRelayAsync()
        {
            string url = _settings.relayUrl;
            ThreadPool.QueueUserWorkItem(delegate
            {
                string msg;
                bool ok = RelayHttp.Ping(url, out msg);
                _relayReachable = ok;
                _relayStatusText = ok ? "Reachable" : (string.IsNullOrEmpty(url) ? "Not set" : "Unreachable");
            });
        }

        private void RunRelayPingUi()
        {
            _txtTestOutput.Text = "Pinging relay...";
            string url = _settings.relayUrl;
            ThreadPool.QueueUserWorkItem(delegate
            {
                string msg;
                bool ok = RelayHttp.Ping(url, out msg);
                _relayReachable = ok;
                _relayStatusText = ok ? "Reachable" : "Unreachable";
                BeginInvoke((MethodInvoker)delegate
                {
                    _txtTestOutput.Text = (ok ? "PASS: " : "FAIL: ") + msg;
                });
            });
        }

        private void RunConnectorFlagAsync(string flag)
        {
            _txtTestOutput.Text = "Running " + flag + "...";
            string py = FindPythonExe(false);
            string script = _connectorScript;
            string root = _repoRoot;
            ThreadPool.QueueUserWorkItem(delegate
            {
                string output = "";
                try
                {
                    var psi = new ProcessStartInfo
                    {
                        FileName = py,
                        Arguments = "-u \"" + script + "\" " + flag,
                        WorkingDirectory = root,
                        UseShellExecute = false,
                        CreateNoWindow = true,
                        RedirectStandardOutput = true,
                        RedirectStandardError = true
                    };
                    using (var p = Process.Start(psi))
                    {
                        string o = p.StandardOutput.ReadToEnd();
                        string e = p.StandardError.ReadToEnd();
                        p.WaitForExit(30000);
                        output = (o + Environment.NewLine + e).Trim();
                    }
                }
                catch (Exception ex)
                {
                    output = "Error: " + ex.Message;
                }
                BeginInvoke((MethodInvoker)delegate
                {
                    _txtTestOutput.Text = output;
                });
            });
        }

        private void GeneratePairingQrAsync()
        {
            _lblPairExpiry.Text = "Creating one-time pairing code...";
            _lblPairStatus.Text = "Status: Creating code...";
            _lblPairStatus.ForeColor = Color.FromArgb(2, 132, 199);
            _pairPhoneConfirmed = false;
            _pairExeApproved = false;
            _pairUsed = false;
            _btnSendConfig.Enabled = false;
            _btnSendConfig.BackColor = Color.FromArgb(100, 116, 139);
            string url = _settings.relayUrl;
            string tok = _plainToken;
            ThreadPool.QueueUserWorkItem(delegate
            {
                string code, pairUrl, err;
                long exp;
                bool ok = RelayHttp.CreatePairCode(url, tok, out code, out pairUrl, out exp, out err);
                BeginInvoke((MethodInvoker)delegate
                {
                    if (!ok)
                    {
                        _lblPairExpiry.Text = "Error: " + err;
                        _lblPairStatus.Text = "Status: Failed to create QR.";
                        _lblPairStatus.ForeColor = Color.FromArgb(185, 28, 28);
                        return;
                    }
                    _currentPairCode = code;
                    _currentPairUrl = pairUrl;
                    _pairExpiresAt = exp;
                    _lblPairCode.Text = code;
                    _lblPairStatus.Text = "Status: Waiting for phone Camera scan + Confirm...";
                    _lblPairStatus.ForeColor = Color.FromArgb(2, 132, 199);
                    try
                    {
                        var old = _picQr.Image;
                        _picQr.Image = QrCode.RenderBitmap(pairUrl, 7, 4);
                        if (old != null) old.Dispose();
                    }
                    catch (Exception ex)
                    {
                        _lblPairExpiry.Text = "QR render error: " + ex.Message;
                    }
                    Log("INFO", "Generated pairing QR (code=" + code + ")");
                });
            });
        }

        private void SendPairConfigAsync()
        {
            if (string.IsNullOrEmpty(_currentPairCode) || !_pairPhoneConfirmed || _pairUsed) return;
            _btnSendConfig.Enabled = false;
            _lblPairStatus.Text = "Status: Approving config release...";
            _lblPairStatus.ForeColor = Color.FromArgb(2, 132, 199);
            string url = _settings.relayUrl;
            string tok = _plainToken;
            string code = _currentPairCode;
            ThreadPool.QueueUserWorkItem(delegate
            {
                string err;
                bool ok = RelayHttp.ApprovePairCode(url, tok, code, out err);
                BeginInvoke((MethodInvoker)delegate
                {
                    if (!ok)
                    {
                        _lblPairStatus.Text = "Status: Send config failed — " + err;
                        _lblPairStatus.ForeColor = Color.FromArgb(185, 28, 28);
                        _btnSendConfig.Enabled = _pairPhoneConfirmed && !_pairUsed;
                        return;
                    }
                    _pairExeApproved = true;
                    _btnSendConfig.BackColor = Color.FromArgb(5, 150, 105);
                    _lblPairStatus.Text = "Config ready! Open Zepp Settings and tap Auto-fill.";
                    _lblPairStatus.ForeColor = Color.FromArgb(5, 150, 105);
                    Log("INFO", "Approved pairing config release (code=" + code + ")");
                });
            });
        }

        private void PollPairStatusAsync()
        {
            if (_pairPollInFlight || string.IsNullOrEmpty(_currentPairCode) || _pairUsed) return;
            long nowMs = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
            if (_pairExpiresAt > 0 && nowMs >= _pairExpiresAt) return;

            _pairPollInFlight = true;
            string url = _settings.relayUrl;
            string tok = _plainToken;
            string code = _currentPairCode;
            ThreadPool.QueueUserWorkItem(delegate
            {
                bool phoneConfirmed, exeApproved, used;
                long exp;
                string err;
                bool ok = RelayHttp.GetPairStatus(url, tok, code, out phoneConfirmed, out exeApproved, out used, out exp, out err);
                try
                {
                    BeginInvoke((MethodInvoker)delegate
                    {
                        _pairPollInFlight = false;
                        if (!ok || code != _currentPairCode) return;
                        _pairPhoneConfirmed = phoneConfirmed;
                        _pairExeApproved = exeApproved;
                        _pairUsed = used;
                        if (used)
                        {
                            _btnSendConfig.Enabled = false;
                            _btnSendConfig.BackColor = Color.FromArgb(100, 116, 139);
                            _lblPairStatus.Text = "Paired! Config delivered to Zepp settings.";
                            _lblPairStatus.ForeColor = Color.FromArgb(5, 150, 105);
                            Notify("Muse Connector", "Phone paired successfully via Auto-fill!", ToolTipIcon.Info);
                            Log("INFO", "Pairing completed via auto-fill/claim (code=" + code + ")");
                        }
                        else if (exeApproved)
                        {
                            _btnSendConfig.Enabled = false;
                            _btnSendConfig.BackColor = Color.FromArgb(5, 150, 105);
                            _lblPairStatus.Text = "Config ready! Open Zepp Settings and tap Auto-fill.";
                            _lblPairStatus.ForeColor = Color.FromArgb(5, 150, 105);
                        }
                        else if (phoneConfirmed)
                        {
                            _btnSendConfig.Enabled = true;
                            _btnSendConfig.BackColor = Color.FromArgb(15, 118, 110);
                            _lblPairStatus.Text = "Phone confirmed! Tap Send config above.";
                            _lblPairStatus.ForeColor = Color.FromArgb(15, 118, 110);
                        }
                    });
                }
                catch
                {
                    _pairPollInFlight = false;
                }
            });
        }

        private string ReadLastReplyTime()
        {
            try
            {
                if (!File.Exists(_connectorLogPath)) return "None";
                string[] lines = File.ReadAllLines(_connectorLogPath);
                for (int i = lines.Length - 1; i >= Math.Max(0, lines.Length - 80); i--)
                {
                    if (lines[i].Contains("Stage post=") && lines[i].Length >= 20)
                    {
                        return lines[i].Substring(12, 8);
                    }
                }
            }
            catch { }
            return "None";
        }

        private void LoadLogsTail()
        {
            try
            {
                var sb = new StringBuilder();
                if (File.Exists(_connectorLogPath))
                {
                    string[] lines = File.ReadAllLines(_connectorLogPath);
                    int start = Math.Max(0, lines.Length - 60);
                    for (int i = start; i < lines.Length; i++) sb.AppendLine(lines[i]);
                }
                else
                {
                    sb.AppendLine("(no connector.log yet)");
                }
                _txtLogs.Text = sb.ToString();
                _txtLogs.SelectionStart = _txtLogs.Text.Length;
                _txtLogs.ScrollToCaret();
            }
            catch { }
        }

        private void RefreshUiTick()
        {
            bool museOpen = IsProcessRunning(TargetProcessName);
            bool connAlive = IsPidAlive(_ownedConnectorPid);

            _lblMuseStatus.Text = museOpen ? "Open" : "Closed";
            _lblMuseStatus.ForeColor = museOpen ? Color.FromArgb(5, 150, 105) : Color.FromArgb(185, 28, 28);

            _lblConnStatus.Text = connAlive ? ("Running (" + _ownedConnectorPid + ")") : "Stopped";
            _lblConnStatus.ForeColor = connAlive ? Color.FromArgb(5, 150, 105) : Color.FromArgb(180, 83, 9);

            _lblRelayStatus.Text = _relayStatusText;
            _lblRelayStatus.ForeColor = _relayReachable ? Color.FromArgb(5, 150, 105) : Color.FromArgb(185, 28, 28);

            _lblLastActivity.Text = ReadLastReplyTime();
            _btnStartStop.Text = connAlive ? "Stop Connector" : "Start Connector";
            _btnStartStop.BackColor = connAlive ? Color.FromArgb(185, 28, 28) : Color.FromArgb(15, 118, 110);

            if (_pairExpiresAt > 0)
            {
                long nowMs = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
                long remSec = (_pairExpiresAt - nowMs) / 1000;
                if (remSec > 0)
                {
                    _lblPairExpiry.Text = string.Format("Expires in {0}:{1:D2}  (one-time use)", remSec / 60, remSec % 60);
                    if (!_pairUsed) PollPairStatusAsync();
                }
                else
                {
                    _lblPairExpiry.Text = "Code expired — click Generate New QR.";
                    _btnSendConfig.Enabled = false;
                    _btnSendConfig.BackColor = Color.FromArgb(100, 116, 139);
                }
            }

            if (_tabs.SelectedIndex == 3)
            {
                LoadLogsTail();
            }
        }

        private static bool IsScheduledTaskInstalled()
        {
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = "schtasks.exe",
                    Arguments = "/Query /TN \"" + TaskName + "\"",
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true
                };
                using (var p = Process.Start(psi))
                {
                    p.WaitForExit(3000);
                    return p.ExitCode == 0;
                }
            }
            catch { return false; }
        }

        private void ToggleAutostart(bool enable)
        {
            try
            {
                string exe = Application.ExecutablePath;
                string cmd = enable
                    ? "Register-ScheduledTask -TaskName '" + TaskName + "' -Action (New-ScheduledTaskAction -Execute '" + exe.Replace("'", "''") + "' -Argument '--tray') -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME) -Settings (New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew) -Force"
                    : "Unregister-ScheduledTask -TaskName '" + TaskName + "' -Confirm:$false -ErrorAction SilentlyContinue";
                var psi = new ProcessStartInfo
                {
                    FileName = "powershell.exe",
                    Arguments = "-NoProfile -ExecutionPolicy Bypass -Command \"" + cmd + "\"",
                    UseShellExecute = false,
                    CreateNoWindow = true
                };
                using (var p = Process.Start(psi)) { p.WaitForExit(5000); }
                _settings.autostartWindows = enable;
                SettingsStore.Save(_settings, _plainToken);
                Log("INFO", "Autostart task " + (enable ? "enabled" : "disabled"));
            }
            catch (Exception ex)
            {
                Log("WARN", "ToggleAutostart failed: " + ex.Message);
            }
        }
    }

    internal static class Program
    {
        [DllImport("user32.dll")]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        private static void EnableDpiAwareness()
        {
            try
            {
                // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
                if (SetProcessDpiAwarenessContext((IntPtr)(-4))) return;
            }
            catch { }
            try { SetProcessDPIAware(); } catch { }
        }

        private static string FindRepoRoot()
        {
            string exeDir = AppDomain.CurrentDomain.BaseDirectory;
            var d = new DirectoryInfo(exeDir);
            // Layout A: <repo>\laptop\app\MuseConnector.exe
            if (d.Parent != null && d.Parent.Parent != null && File.Exists(Path.Combine(d.Parent.Parent.FullName, "laptop", "connector.py")))
            {
                return d.Parent.Parent.FullName;
            }
            // Layout B (release zip): <dir>\MuseConnector.exe + <dir>\laptop\connector.py
            if (File.Exists(Path.Combine(exeDir, "laptop", "connector.py")))
            {
                return exeDir;
            }
            return exeDir;
        }

        [STAThread]
        private static int Main(string[] args)
        {
            if (args.Length >= 3 && args[0] == "--verify-qr")
            {
                using (var bmp = QrCode.RenderBitmap(args[1], 6, 4))
                {
                    bmp.Save(args[2], System.Drawing.Imaging.ImageFormat.Png);
                }
                return 0;
            }

            if (args.Length >= 1 && args[0] == "--smoke-test")
            {
                string root = FindRepoRoot();
                string tok, note;
                var s = SettingsStore.LoadOrMigrate(root, out tok, out note);
                Console.WriteLine(
                    "SMOKE OK repo=" + root +
                    " hasUrl=" + !string.IsNullOrEmpty(s.relayUrl) +
                    " tokenLen=" + tok.Length +
                    " closeToTray=" + s.closeToTray +
                    " darkMode=" + s.darkMode +
                    " notifications=" + s.showNotifications +
                    " startWithMuse=" + s.startWithMuse
                );
                return 0;
            }

            bool startMinimized = false;
            foreach (string a in args)
            {
                if (a == "--tray" || a == "--start-minimized") startMinimized = true;
            }

            const string showEventName = @"Local\Trex3MuseConnectorShowUi";
            bool createdNew;
            using (var mutex = new Mutex(true, @"Local\Trex3MuseConnectorApp", out createdNew))
            {
                if (!createdNew)
                {
                    // Signal existing instance to bring its UI window to the front.
                    try
                    {
                        using (var ev = EventWaitHandle.OpenExisting(showEventName))
                        {
                            ev.Set();
                        }
                    }
                    catch { }
                    return 0;
                }

                bool createdEvent;
                using (var showEvent = new EventWaitHandle(false, EventResetMode.AutoReset, showEventName, out createdEvent))
                {
                    EnableDpiAwareness();
                    Application.EnableVisualStyles();
                    Application.SetCompatibleTextRenderingDefault(false);
                    var form = new MainForm(FindRepoRoot(), startMinimized);
                    Application.ThreadException += delegate(object sender, ThreadExceptionEventArgs te)
                    {
                        try { File.AppendAllText(Path.Combine(FindRepoRoot(), "laptop", "app.log"), "[UNHANDLED UI] " + te.Exception + Environment.NewLine); } catch { }
                    };
                    AppDomain.CurrentDomain.UnhandledException += delegate(object sender, UnhandledExceptionEventArgs ue)
                    {
                        try { File.AppendAllText(Path.Combine(FindRepoRoot(), "laptop", "app.log"), "[UNHANDLED] " + ue.ExceptionObject + Environment.NewLine); } catch { }
                    };
                    var stopFlag = false;
                    var listener = new Thread(delegate()
                    {
                        while (!stopFlag)
                        {
                            if (showEvent.WaitOne(500) && !stopFlag)
                            {
                                form.ShowFromTray("second-instance signal");
                            }
                        }
                    })
                    {
                        IsBackground = true
                    };
                    listener.Start();
                    try
                    {
                        Application.Run(form);
                    }
                    finally
                    {
                        stopFlag = true;
                        try { showEvent.Set(); } catch { }
                    }
                    return 0;
                }
            }
        }
    }
}
