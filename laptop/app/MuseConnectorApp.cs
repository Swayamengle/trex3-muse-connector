using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Net;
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
        private bool _allowExit = false;
        private bool _relayReachable = false;
        private string _relayStatusText = "Checking...";
        private long _pairExpiresAt = 0;
        private string _currentPairUrl = "";
        private string _currentPairCode = "";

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
                WindowState = FormWindowState.Minimized;
                ShowInTaskbar = false;
                Load += delegate { Hide(); };
            }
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
            menu.Items.Add("Open Muse Connector", null, delegate { ShowFromTray(); });
            menu.Items.Add("Pair Phone (QR)", null, delegate { ShowFromTray(); _tabs.SelectedIndex = 1; });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Exit", null, delegate { ExitApp(); });

            _tray = new NotifyIcon
            {
                Icon = this.Icon,
                Text = "Muse Connector " + VersionText,
                ContextMenuStrip = menu,
                Visible = true
            };
            _tray.DoubleClick += delegate { ShowFromTray(); };
            _tray.MouseClick += delegate(object sender, MouseEventArgs e)
            {
                if (e.Button == MouseButtons.Left) ShowFromTray();
            };
        }

        public void ShowFromTray()
        {
            if (InvokeRequired)
            {
                try { BeginInvoke((MethodInvoker)ShowFromTray); } catch { }
                return;
            }
            Show();
            ShowInTaskbar = true;
            WindowState = FormWindowState.Normal;
            BringToFront();
            TopMost = true;
            TopMost = false;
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

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (!_allowExit && e.CloseReason == CloseReason.UserClosing && _settings.closeToTray)
            {
                e.Cancel = true;
                Hide();
                ShowInTaskbar = false;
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
            Color btnBg = dark ? Color.FromArgb(51, 65, 85) : SystemColors.Control;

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
                if (c is Panel || c is GroupBox)
                {
                    c.BackColor = card;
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
                    if (b.FlatStyle != FlatStyle.Flat)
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
                }
                else if (c is Label || c is CheckBox)
                {
                    c.ForeColor = (c.Font.Size <= 8.6f && !c.Font.Bold) ? subFg : fg;
                    if (c.Parent is Panel || c.Parent is GroupBox)
                        c.BackColor = card;
                    else
                        c.BackColor = bg;
                }
            }
        }

        private void BuildUi()
        {
            Text = "Muse Connector " + VersionText;
            Size = new Size(720, 560);
            MinimumSize = new Size(680, 520);
            StartPosition = FormStartPosition.CenterScreen;
            Font = new Font("Segoe UI", 9.5f);
            BackColor = Color.FromArgb(248, 250, 252);
            Icon = CreateAppIcon();

            // Header bar
            var header = new Panel
            {
                Dock = DockStyle.Top,
                Height = 64,
                BackColor = Color.FromArgb(15, 23, 42),
                Padding = new Padding(18, 10, 18, 10)
            };
            var lblTitle = new Label
            {
                Text = "Muse Connector",
                ForeColor = Color.FromArgb(79, 209, 197),
                Font = new Font("Segoe UI", 16f, FontStyle.Bold),
                AutoSize = true,
                Location = new Point(18, 10)
            };
            var lblSub = new Label
            {
                Text = "Amazfit T-Rex 3 voice bridge to Muse for Windows  •  " + VersionText,
                ForeColor = Color.FromArgb(148, 163, 184),
                Font = new Font("Segoe UI", 9f),
                AutoSize = true,
                Location = new Point(20, 38)
            };
            header.Controls.Add(lblTitle);
            header.Controls.Add(lblSub);
            Controls.Add(header);

            _tabs = new TabControl
            {
                Dock = DockStyle.Fill,
                Padding = new Point(14, 6)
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

        private Label MakeStatusCard(Control parent, int x, int y, int w, string title)
        {
            var card = new Panel
            {
                Location = new Point(x, y),
                Size = new Size(w, 64),
                BackColor = Color.White,
                BorderStyle = BorderStyle.FixedSingle
            };
            card.Controls.Add(new Label
            {
                Text = title,
                ForeColor = Color.FromArgb(100, 116, 139),
                Font = new Font("Segoe UI", 8.5f, FontStyle.Bold),
                Location = new Point(10, 8),
                AutoSize = true
            });
            var val = new Label
            {
                Text = "...",
                ForeColor = Color.FromArgb(15, 23, 42),
                Font = new Font("Segoe UI", 11.5f, FontStyle.Bold),
                Location = new Point(10, 30),
                Size = new Size(w - 20, 26)
            };
            card.Controls.Add(val);
            parent.Controls.Add(card);
            return val;
        }

        private TabPage BuildDashboardTab()
        {
            var page = new TabPage("Dashboard") { BackColor = Color.FromArgb(248, 250, 252), Padding = new Padding(12) };

            _lblMuseStatus = MakeStatusCard(page, 16, 16, 152, "MUSE APP");
            _lblConnStatus = MakeStatusCard(page, 180, 16, 152, "CONNECTOR");
            _lblRelayStatus = MakeStatusCard(page, 344, 16, 160, "CLOUD RELAY");
            _lblLastActivity = MakeStatusCard(page, 516, 16, 152, "LAST REPLY");

            _btnStartStop = new Button
            {
                Text = "Start Connector",
                Location = new Point(16, 94),
                Size = new Size(160, 38),
                BackColor = Color.FromArgb(15, 118, 110),
                ForeColor = Color.White,
                FlatStyle = FlatStyle.Flat,
                Font = new Font("Segoe UI", 9.5f, FontStyle.Bold)
            };
            _btnStartStop.FlatAppearance.BorderSize = 0;
            _btnStartStop.Click += delegate { ToggleConnector(); };
            page.Controls.Add(_btnStartStop);

            _chkStartWithMuse = new CheckBox
            {
                Text = "Auto-start/stop with Muse app",
                Checked = _settings.startWithMuse,
                Location = new Point(196, 102),
                AutoSize = true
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
            page.Controls.Add(_chkStartWithMuse);

            _chkAutostart = new CheckBox
            {
                Text = "Start at Windows logon",
                Checked = IsScheduledTaskInstalled(),
                Location = new Point(440, 102),
                AutoSize = true
            };
            _chkAutostart.CheckedChanged += delegate
            {
                if (_syncingToggles) return;
                _syncingToggles = true;
                ToggleAutostart(_chkAutostart.Checked);
                if (_chkSettingsAutostart != null) _chkSettingsAutostart.Checked = _chkAutostart.Checked;
                _syncingToggles = false;
            };
            page.Controls.Add(_chkAutostart);

            // Setup checklist
            var grp = new GroupBox
            {
                Text = "Quick Setup Checklist",
                Location = new Point(16, 146),
                Size = new Size(652, 114),
                BackColor = Color.White
            };
            grp.Controls.Add(new Label
            {
                Text =
                    "1. Open the Muse Windows app (connector starts automatically if checked above).\r\n" +
                    "2. Open the 'Pair Phone (QR)' tab and scan with your phone camera, then paste into Zepp app Settings.\r\n" +
                    "3. On your Amazfit T-Rex 3, open Muse Connector and tap Ping, then Speak!\r\n\r\n" +
                    "Note: Zepp OS requires installing the small Watch App + Side Service inside the Zepp phone app.",
                Location = new Point(14, 24),
                Size = new Size(624, 82),
                ForeColor = Color.FromArgb(51, 65, 85),
                Font = new Font("Segoe UI", 9f)
            });
            page.Controls.Add(grp);

            // Test buttons
            var btnPing = new Button { Text = "Ping Relay", Location = new Point(16, 274), Size = new Size(124, 34) };
            btnPing.Click += delegate { RunRelayPingUi(); };
            var btnPaste = new Button { Text = "Paste Test", Location = new Point(150, 274), Size = new Size(124, 34) };
            btnPaste.Click += delegate { RunConnectorFlagAsync("--paste-test"); };
            var btnApprove = new Button { Text = "Approval Test", Location = new Point(284, 274), Size = new Size(134, 34) };
            btnApprove.Click += delegate { RunConnectorFlagAsync("--approval-test"); };
            var btnPairNow = new Button { Text = "Pair Phone (QR) →", Location = new Point(512, 274), Size = new Size(156, 34) };
            btnPairNow.Click += delegate { _tabs.SelectedIndex = 1; };
            page.Controls.AddRange(new Control[] { btnPing, btnPaste, btnApprove, btnPairNow });

            _txtTestOutput = new TextBox
            {
                Location = new Point(16, 320),
                Size = new Size(652, 122),
                Multiline = true,
                ReadOnly = true,
                ScrollBars = ScrollBars.Vertical,
                Font = new Font("Consolas", 8.5f),
                BackColor = Color.FromArgb(15, 23, 42),
                ForeColor = Color.FromArgb(226, 232, 240),
                Text = "Ready. Use the test buttons above to verify relay connectivity, paste, or approval scanning."
            };
            page.Controls.Add(_txtTestOutput);
            return page;
        }

        private TabPage BuildQrTab()
        {
            var page = new TabPage("Pair Phone (QR)") { BackColor = Color.FromArgb(248, 250, 252) };

            _picQr = new PictureBox
            {
                Location = new Point(28, 24),
                Size = new Size(276, 276),
                SizeMode = PictureBoxSizeMode.Zoom,
                BackColor = Color.White,
                BorderStyle = BorderStyle.FixedSingle
            };
            page.Controls.Add(_picQr);

            var lblH = new Label
            {
                Text = "Scan with your phone camera",
                Font = new Font("Segoe UI", 13f, FontStyle.Bold),
                ForeColor = Color.FromArgb(15, 23, 42),
                Location = new Point(328, 24),
                AutoSize = true
            };
            _lblPairCode = new Label
            {
                Text = "---- ----",
                Font = new Font("Consolas", 22f, FontStyle.Bold),
                ForeColor = Color.FromArgb(15, 118, 110),
                Location = new Point(328, 60),
                Size = new Size(340, 44)
            };
            _lblPairExpiry = new Label
            {
                Text = "Click 'Generate New QR' to create a 5-minute one-time code.",
                ForeColor = Color.FromArgb(100, 116, 139),
                Location = new Point(328, 108),
                Size = new Size(340, 24)
            };
            var btnGen = new Button
            {
                Text = "Generate New QR",
                Location = new Point(328, 144),
                Size = new Size(164, 38),
                BackColor = Color.FromArgb(15, 118, 110),
                ForeColor = Color.White,
                FlatStyle = FlatStyle.Flat,
                Font = new Font("Segoe UI", 9.5f, FontStyle.Bold)
            };
            btnGen.FlatAppearance.BorderSize = 0;
            btnGen.Click += delegate { GeneratePairingQrAsync(); };

            var btnCopyLink = new Button { Text = "Copy Link", Location = new Point(502, 144), Size = new Size(82, 38) };
            btnCopyLink.Click += delegate
            {
                if (!string.IsNullOrEmpty(_currentPairUrl)) Clipboard.SetText(_currentPairUrl);
            };
            var btnCopyCode = new Button { Text = "Copy Code", Location = new Point(590, 144), Size = new Size(86, 38) };
            btnCopyCode.Click += delegate
            {
                if (!string.IsNullOrEmpty(_currentPairCode)) Clipboard.SetText(_currentPairCode);
            };

            _lblPairNote = new Label
            {
                Text =
                    "How to pair:\r\n" +
                    "1. Point your phone camera at the QR code.\r\n" +
                    "2. Tap 'Copy Pairing Link' on the web page that opens.\r\n" +
                    "3. Open Zepp app → Muse Connector → Settings.\r\n" +
                    "4. Paste into 'Pairing Link or Code' and tap Pair.\r\n\r\n" +
                    "Why one paste? Mobile browsers cannot write directly into\r\n" +
                    "Zepp app storage. The code works once and expires in 5 min.",
                Location = new Point(328, 198),
                Size = new Size(348, 148),
                ForeColor = Color.FromArgb(51, 65, 85),
                Font = new Font("Segoe UI", 9f)
            };

            page.Controls.AddRange(new Control[] { lblH, _lblPairCode, _lblPairExpiry, btnGen, btnCopyLink, btnCopyCode, _lblPairNote });
            return page;
        }

        private TabPage BuildSettingsTab()
        {
            var page = new TabPage("Settings") { BackColor = Color.FromArgb(248, 250, 252) };

            page.Controls.Add(new Label
            {
                Text = "Cloud Relay URL",
                Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
                Location = new Point(24, 28),
                AutoSize = true
            });
            _txtRelayUrl = new TextBox
            {
                Text = _settings.relayUrl,
                Location = new Point(24, 52),
                Size = new Size(632, 28)
            };
            page.Controls.Add(_txtRelayUrl);
            page.Controls.Add(new Label
            {
                Text = "Your HTTPS relay endpoint (e.g. https://trex3-muse-relay.<name>.workers.dev).",
                ForeColor = Color.FromArgb(100, 116, 139),
                Location = new Point(24, 84),
                AutoSize = true
            });

            page.Controls.Add(new Label
            {
                Text = "Relay Token (secret, stored DPAPI-encrypted on this Windows account)",
                Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
                Location = new Point(24, 122),
                AutoSize = true
            });
            _txtRelayToken = new TextBox
            {
                Text = _plainToken,
                UseSystemPasswordChar = true,
                Location = new Point(24, 146),
                Size = new Size(534, 28)
            };
            _btnShowToken = new Button
            {
                Text = "Show",
                Location = new Point(568, 145),
                Size = new Size(88, 29)
            };
            _btnShowToken.Click += delegate
            {
                _txtRelayToken.UseSystemPasswordChar = !_txtRelayToken.UseSystemPasswordChar;
                _btnShowToken.Text = _txtRelayToken.UseSystemPasswordChar ? "Show" : "Hide";
            };
            page.Controls.Add(_txtRelayToken);
            page.Controls.Add(_btnShowToken);

            var btnSave = new Button
            {
                Text = "Save Settings",
                Location = new Point(24, 198),
                Size = new Size(140, 38),
                BackColor = Color.FromArgb(15, 118, 110),
                ForeColor = Color.White,
                FlatStyle = FlatStyle.Flat,
                Font = new Font("Segoe UI", 9.5f, FontStyle.Bold)
            };
            btnSave.FlatAppearance.BorderSize = 0;
            btnSave.Click += delegate { SaveSettingsFromUi(); };

            var btnNewToken = new Button
            {
                Text = "Generate New Token",
                Location = new Point(176, 198),
                Size = new Size(168, 38)
            };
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

            _lblSettingsStatus = new Label
            {
                Text = "Settings stored at: " + SettingsStore.SettingsPath,
                ForeColor = Color.FromArgb(100, 116, 139),
                Location = new Point(24, 246),
                Size = new Size(632, 22)
            };

            var grpPrefs = new GroupBox
            {
                Text = "App Behavior & Appearance",
                Location = new Point(24, 278),
                Size = new Size(632, 118),
                BackColor = Color.White
            };

            _chkCloseToTray = new CheckBox
            {
                Text = "Close to tray (X button minimizes instead of quitting)",
                Checked = _settings.closeToTray,
                Location = new Point(16, 26),
                AutoSize = true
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
                Location = new Point(16, 54),
                AutoSize = true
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
                Location = new Point(16, 82),
                AutoSize = true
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
                Location = new Point(384, 26),
                AutoSize = true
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
                Location = new Point(384, 54),
                AutoSize = true
            };
            _chkSettingsAutostart.CheckedChanged += delegate
            {
                if (_syncingToggles) return;
                _syncingToggles = true;
                ToggleAutostart(_chkSettingsAutostart.Checked);
                if (_chkAutostart != null) _chkAutostart.Checked = _chkSettingsAutostart.Checked;
                _syncingToggles = false;
            };

            grpPrefs.Controls.AddRange(new Control[]
            {
                _chkCloseToTray, _chkDarkMode, _chkNotifications, _chkSettingsStartWithMuse, _chkSettingsAutostart
            });

            page.Controls.Add(new Label
            {
                Text = "Multi-user note: each relay uses one RELAY_TOKEN today. New users should deploy their own free Cloudflare Worker (docs/CLOUD-DEPLOY.md).",
                ForeColor = Color.FromArgb(71, 85, 105),
                Location = new Point(24, 408),
                Size = new Size(632, 34)
            });

            page.Controls.AddRange(new Control[] { btnSave, btnNewToken, _lblSettingsStatus, grpPrefs });
            return page;
        }

        private TabPage BuildHelpTab()
        {
            var page = new TabPage("Help") { BackColor = Color.FromArgb(248, 250, 252) };

            var grpSteps = new GroupBox
            {
                Text = "How to Set Up & Use",
                Location = new Point(20, 20),
                Size = new Size(644, 198),
                BackColor = Color.White
            };
            grpSteps.Controls.Add(new Label
            {
                Text =
                    "1. Install watch app: Enable Developer Mode in Zepp app → scan the Zeus preview QR to install\r\n" +
                    "    Muse Connector on your Amazfit T-Rex 3.\r\n\r\n" +
                    "2. Pair your phone: Open 'Pair Phone (QR)' tab → click Generate New QR → scan with your phone\r\n" +
                    "    Camera app → tap Copy Pairing Link → paste into Zepp app → Muse Connector → Settings → Pair.\r\n\r\n" +
                    "3. Talk from your watch: Tap Ping to confirm 'Relay OK', then tap Speak (or Type).\r\n\r\n" +
                    "4. Approvals: When Muse asks permission on your laptop, watch vibrates and shows Approve/Deny.\r\n" +
                    "    Press top-right SELECT (or tap Approve) to allow once, BACK (or tap Deny) to reject.\r\n" +
                    "    Voice cannot approve requests.",
                Location = new Point(16, 26),
                Size = new Size(612, 162),
                Font = new Font("Segoe UI", 9.2f)
            });
            page.Controls.Add(grpSteps);

            var grpTrouble = new GroupBox
            {
                Text = "Troubleshooting Checklist",
                Location = new Point(20, 232),
                Size = new Size(644, 148),
                BackColor = Color.White
            };
            grpTrouble.Controls.Add(new Label
            {
                Text =
                    "• Zepp app battery: On your phone, set Zepp battery usage to Unrestricted so background\r\n" +
                    "  bridging keeps working while the screen is locked.\r\n\r\n" +
                    "• Bluetooth: Keep Bluetooth ON and watch connected to your phone.\r\n\r\n" +
                    "• Muse app: Keep the Muse Windows app open on your PC (it may stay minimized in the taskbar).\r\n\r\n" +
                    "• Logs: Check the Logs tab if a prompt fails or times out.",
                Location = new Point(16, 26),
                Size = new Size(612, 112),
                Font = new Font("Segoe UI", 9.2f)
            });
            page.Controls.Add(grpTrouble);
            return page;
        }

        private TabPage BuildAboutTab()
        {
            var page = new TabPage("About") { BackColor = Color.FromArgb(248, 250, 252) };

            var card = new Panel
            {
                Location = new Point(24, 24),
                Size = new Size(636, 286),
                BackColor = Color.White,
                BorderStyle = BorderStyle.FixedSingle
            };

            card.Controls.Add(new Label
            {
                Text = "Muse Connector",
                Font = new Font("Segoe UI", 18f, FontStyle.Bold),
                ForeColor = Color.FromArgb(15, 118, 110),
                Location = new Point(22, 20),
                AutoSize = true
            });
            card.Controls.Add(new Label
            {
                Text = "Version " + VersionText + "  •  Free & open personal watch-to-Muse bridge",
                Font = new Font("Segoe UI", 9.5f),
                ForeColor = Color.FromArgb(100, 116, 139),
                Location = new Point(24, 56),
                AutoSize = true
            });
            card.Controls.Add(new Label
            {
                Text =
                    "Created by: Swayam Mengle\r\n\r\n" +
                    "Supported watch: Amazfit T-Rex 3 (480×480 round, Zepp OS 4.0)\r\n\r\n" +
                    "Relay: Permanently free Cloudflare Workers + SQLite Durable Object\r\n" +
                    "            (optional local Node.js relay included in relay/server.js)\r\n\r\n" +
                    "Note: Zepp OS requires the Watch App + Side Service inside the Zepp phone app.",
                Font = new Font("Segoe UI", 9.5f),
                Location = new Point(24, 96),
                Size = new Size(588, 132)
            });

            var lnk = new LinkLabel
            {
                Text = "https://github.com/Swayamengle/trex3-muse-connector",
                Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
                Location = new Point(24, 238),
                AutoSize = true
            };
            lnk.LinkClicked += delegate
            {
                try { Process.Start("https://github.com/Swayamengle/trex3-muse-connector"); } catch { }
            };
            card.Controls.Add(lnk);
            page.Controls.Add(card);
            return page;
        }

        private TabPage BuildLogsTab()
        {
            var page = new TabPage("Logs") { BackColor = Color.FromArgb(248, 250, 252) };
            var btnRefresh = new Button { Text = "Refresh", Location = new Point(16, 12), Size = new Size(92, 30) };
            btnRefresh.Click += delegate { LoadLogsTail(); };
            var btnOpenDir = new Button { Text = "Open Log Folder", Location = new Point(116, 12), Size = new Size(132, 30) };
            btnOpenDir.Click += delegate
            {
                try { Process.Start("explorer.exe", Path.GetDirectoryName(_connectorLogPath)); } catch { }
            };
            _txtLogs = new TextBox
            {
                Location = new Point(16, 50),
                Size = new Size(652, 392),
                Multiline = true,
                ReadOnly = true,
                ScrollBars = ScrollBars.Both,
                WordWrap = false,
                Font = new Font("Consolas", 8.25f),
                BackColor = Color.FromArgb(15, 23, 42),
                ForeColor = Color.FromArgb(226, 232, 240)
            };
            page.Controls.AddRange(new Control[] { btnRefresh, btnOpenDir, _txtLogs });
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
                        return;
                    }
                    _currentPairCode = code;
                    _currentPairUrl = pairUrl;
                    _pairExpiresAt = exp;
                    _lblPairCode.Text = code;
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
                }
                else
                {
                    _lblPairExpiry.Text = "Code expired — click Generate New QR.";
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
                    Application.EnableVisualStyles();
                    Application.SetCompatibleTextRenderingDefault(false);
                    var form = new MainForm(FindRepoRoot(), startMinimized);
                    var stopFlag = false;
                    var listener = new Thread(delegate()
                    {
                        while (!stopFlag)
                        {
                            if (showEvent.WaitOne(500) && !stopFlag)
                            {
                                form.ShowFromTray();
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
