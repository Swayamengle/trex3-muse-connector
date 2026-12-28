using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

namespace Trex3MuseWatcher
{
    internal static class Program
    {
        private const string DefaultTargetProcess = "Muse.Root";
        private const string DefaultMutexName = @"Local\Trex3MuseWatcher";
        private const int DefaultPollMs = 5000;
        private const int AbsentThreshold = 2;
        private const int BaseBackoffMs = 5000;
        private const int MaxBackoffMs = 60000;

        private static readonly object LogLock = new object();
        private static string _logPath = "";

        private sealed class Options
        {
            public string TargetProcess = DefaultTargetProcess;
            public string RepoRoot = "";
            public string ConnectorScript = "";
            public string LogFile = "";
            public int PollMs = DefaultPollMs;
            public int MaxSeconds = 0;
            public bool Once = false;
            public bool NoLaunch = false;
            public bool IsTestOverride = false;
        }

        private static Options ParseArgs(string[] args)
        {
            var opts = new Options();
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (a == "--target-process" && i + 1 < args.Length)
                {
                    opts.TargetProcess = args[++i];
                    opts.IsTestOverride = true;
                }
                else if (a == "--repo-root" && i + 1 < args.Length)
                {
                    opts.RepoRoot = args[++i];
                }
                else if (a == "--connector-script" && i + 1 < args.Length)
                {
                    opts.ConnectorScript = args[++i];
                    opts.IsTestOverride = true;
                }
                else if (a == "--log-file" && i + 1 < args.Length)
                {
                    opts.LogFile = args[++i];
                }
                else if (a == "--poll-ms" && i + 1 < args.Length)
                {
                    int v;
                    if (int.TryParse(args[++i], out v) && v >= 100) opts.PollMs = v;
                }
                else if (a == "--max-seconds" && i + 1 < args.Length)
                {
                    int v;
                    if (int.TryParse(args[++i], out v) && v > 0) opts.MaxSeconds = v;
                }
                else if (a == "--once")
                {
                    opts.Once = true;
                }
                else if (a == "--no-launch")
                {
                    opts.NoLaunch = true;
                }
            }

            if (string.IsNullOrEmpty(opts.RepoRoot))
            {
                string exeDir = AppDomain.CurrentDomain.BaseDirectory;
                // Expected layout: <repo>\laptop\watcher\MuseWatcher.exe
                DirectoryInfo d = new DirectoryInfo(exeDir);
                if (d.Parent != null && d.Parent.Parent != null)
                {
                    opts.RepoRoot = d.Parent.Parent.FullName;
                }
                else
                {
                    opts.RepoRoot = exeDir;
                }
            }

            if (string.IsNullOrEmpty(opts.ConnectorScript))
            {
                opts.ConnectorScript = Path.Combine(opts.RepoRoot, "laptop", "connector.py");
            }
            if (string.IsNullOrEmpty(opts.LogFile))
            {
                opts.LogFile = Path.Combine(opts.RepoRoot, "laptop", "watcher.log");
            }
            return opts;
        }

        private static void Log(string level, string message)
        {
            string line = string.Format(
                "[{0}] [{1}] {2}{3}",
                DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff"),
                level,
                message,
                Environment.NewLine
            );
            lock (LogLock)
            {
                try
                {
                    string dir = Path.GetDirectoryName(_logPath);
                    if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir))
                    {
                        Directory.CreateDirectory(dir);
                    }
                    File.AppendAllText(_logPath, line, new UTF8Encoding(false));
                }
                catch
                {
                    // Ignore log I/O failures so watcher stays alive.
                }
            }
        }

        private static string FindPythonExe(string repoRoot)
        {
            string venvPythonW = Path.Combine(repoRoot, "laptop", ".venv", "Scripts", "pythonw.exe");
            if (File.Exists(venvPythonW)) return venvPythonW;

            string venvPython = Path.Combine(repoRoot, "laptop", ".venv", "Scripts", "python.exe");
            if (File.Exists(venvPython)) return venvPython;

            return "python.exe";
        }

        private static bool IsTargetProcessRunning(string targetName, bool defaultMode)
        {
            int selfPid = Process.GetCurrentProcess().Id;
            Process[] procs = null;
            try
            {
                procs = Process.GetProcessesByName(targetName);
                foreach (Process p in procs)
                {
                    try
                    {
                        if (p.Id == selfPid) continue;
                        if (defaultMode)
                        {
                            // In default mode, match Muse.Root specifically and ignore watcher/connector.
                            string name = p.ProcessName;
                            if (!string.Equals(name, DefaultTargetProcess, StringComparison.OrdinalIgnoreCase))
                            {
                                continue;
                            }
                        }
                        return true;
                    }
                    finally
                    {
                        p.Dispose();
                    }
                }
            }
            catch (Exception ex)
            {
                Log("WARN", "Process check failed: " + ex.Message);
            }
            return false;
        }

        private static bool IsPidAlive(int pid)
        {
            if (pid <= 0) return false;
            try
            {
                using (Process p = Process.GetProcessById(pid))
                {
                    return !p.HasExited;
                }
            }
            catch
            {
                return false;
            }
        }

        private static int StartConnector(Options opts)
        {
            string pythonExe = FindPythonExe(opts.RepoRoot);
            var psi = new ProcessStartInfo
            {
                FileName = pythonExe,
                Arguments = string.Format("-u \"{0}\"", opts.ConnectorScript),
                WorkingDirectory = opts.RepoRoot,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
            };
            Process proc = Process.Start(psi);
            if (proc == null)
            {
                throw new InvalidOperationException("Process.Start returned null");
            }
            int pid = proc.Id;
            proc.Dispose();
            Log("INFO", string.Format("Started connector pid={0} exe=\"{1}\" script=\"{2}\"", pid, pythonExe, opts.ConnectorScript));
            return pid;
        }

        private static void StopProcessTree(int pid, string reason)
        {
            if (pid <= 0) return;
            if (!IsPidAlive(pid))
            {
                Log("INFO", string.Format("Connector pid={0} already exited ({1})", pid, reason));
                return;
            }

            Log("INFO", string.Format("Stopping connector process tree pid={0} ({1})", pid, reason));
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = "taskkill.exe",
                    Arguments = string.Format("/T /F /PID {0}", pid),
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden,
                };
                using (Process killer = Process.Start(psi))
                {
                    if (killer != null)
                    {
                        killer.WaitForExit(5000);
                    }
                }
            }
            catch (Exception ex)
            {
                Log("WARN", "taskkill failed for pid=" + pid + ": " + ex.Message);
                try
                {
                    using (Process p = Process.GetProcessById(pid))
                    {
                        if (!p.HasExited) p.Kill();
                    }
                }
                catch
                {
                    // Already exited.
                }
            }
        }

        [STAThread]
        private static int Main(string[] args)
        {
            Options opts = ParseArgs(args);
            _logPath = opts.LogFile;

            string mutexName = opts.IsTestOverride
                ? DefaultMutexName + "_Test_" + Process.GetCurrentProcess().Id
                : DefaultMutexName;

            bool createdNew;
            using (var mutex = new Mutex(true, mutexName, out createdNew))
            {
                if (!createdNew)
                {
                    Log("INFO", "Another MuseWatcher instance is already running; exiting.");
                    return 0;
                }

                bool defaultMode = string.Equals(opts.TargetProcess, DefaultTargetProcess, StringComparison.OrdinalIgnoreCase);
                Log(
                    "INFO",
                    string.Format(
                        "MuseWatcher started (pid={0}, target=\"{1}\", poll={2}ms, repo=\"{3}\", noLaunch={4})",
                        Process.GetCurrentProcess().Id,
                        opts.TargetProcess,
                        opts.PollMs,
                        opts.RepoRoot,
                        opts.NoLaunch
                    )
                );

                int ownedPid = 0;
                int absentCount = 0;
                int backoffMs = BaseBackoffMs;
                DateTime nextStartAllowed = DateTime.MinValue;
                DateTime startedAt = DateTime.UtcNow;

                while (true)
                {
                    bool musePresent = IsTargetProcessRunning(opts.TargetProcess, defaultMode);
                    bool connectorAlive = IsPidAlive(ownedPid);

                    if (ownedPid > 0 && !connectorAlive)
                    {
                        if (musePresent)
                        {
                            Log("WARN", string.Format("Connector pid={0} exited while {1} is open; backoff={2}ms", ownedPid, opts.TargetProcess, backoffMs));
                            nextStartAllowed = DateTime.UtcNow.AddMilliseconds(backoffMs);
                            backoffMs = Math.Min(backoffMs * 2, MaxBackoffMs);
                        }
                        else
                        {
                            Log("INFO", string.Format("Connector pid={0} exited while {1} is absent", ownedPid, opts.TargetProcess));
                            backoffMs = BaseBackoffMs;
                        }
                        ownedPid = 0;
                    }

                    if (musePresent)
                    {
                        absentCount = 0;
                        if (ownedPid == 0 && !opts.NoLaunch && DateTime.UtcNow >= nextStartAllowed)
                        {
                            try
                            {
                                ownedPid = StartConnector(opts);
                                // Reset backoff once started; it doubles again only if it keeps crashing.
                            }
                            catch (Exception ex)
                            {
                                Log("ERROR", string.Format("Failed to start connector: {0}; retry in {1}ms", ex.Message, backoffMs));
                                nextStartAllowed = DateTime.UtcNow.AddMilliseconds(backoffMs);
                                backoffMs = Math.Min(backoffMs * 2, MaxBackoffMs);
                            }
                        }
                        else if (ownedPid > 0 && backoffMs > BaseBackoffMs && (DateTime.UtcNow - nextStartAllowed).TotalSeconds > 30)
                        {
                            // Healthy for >30s: reset crash backoff.
                            backoffMs = BaseBackoffMs;
                        }
                    }
                    else
                    {
                        absentCount++;
                        if (ownedPid > 0 && absentCount >= AbsentThreshold)
                        {
                            StopProcessTree(ownedPid, string.Format("{0} absent for {1} consecutive polls", opts.TargetProcess, absentCount));
                            ownedPid = 0;
                            backoffMs = BaseBackoffMs;
                            nextStartAllowed = DateTime.MinValue;
                        }
                    }

                    if (opts.Once)
                    {
                        Log("INFO", string.Format("Once check complete: targetPresent={0}, ownedPid={1}", musePresent, ownedPid));
                        return 0;
                    }

                    if (opts.MaxSeconds > 0 && (DateTime.UtcNow - startedAt).TotalSeconds >= opts.MaxSeconds)
                    {
                        if (ownedPid > 0)
                        {
                            StopProcessTree(ownedPid, "max-seconds reached");
                        }
                        Log("INFO", "MuseWatcher exiting after max-seconds.");
                        return 0;
                    }

                    Thread.Sleep(opts.PollMs);
                }
            }
        }
    }
}
