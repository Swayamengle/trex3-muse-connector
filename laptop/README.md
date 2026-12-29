q# laptop

Windows connector and lightweight auto-watcher for `trex3-muse-connector`.

Receives prompts from the cloud relay, switches to the Muse Windows app's **Main chat** (`Muse.Root.exe`), prefixes prompts with `Smartwatch: `, pastes and verifies submission, waits for the new reply (and relays any `Allow for this task` / `Deny` approval cards to the watch), sends the reply back, and switches back to the previous side chat.

Requirements: laptop awake/unlocked, Muse Windows app open, and `../.env` configured locally with `RELAY_URL` and `RELAY_TOKEN` (never committed).

## Run from Antigravity / VS Code (Tasks)

Press **`Ctrl+Shift+P`** → **`Tasks: Run Task`** and choose:
- **`Run Connector`** — background task running `laptop/.venv/Scripts/python.exe -u laptop/connector.py`
- **`Connector Dry Run`** — locate Muse surface, composer, and message count (sends nothing)
- **`Connector Paste Test`** — switch to Main chat, paste a harmless marker, verify, clear without sending, switch back
- **`Connector Approval Test`** — scan for an approval card without clicking anything

Tasks are defined in `.vscode/tasks.json`.

## Auto-start Watcher (`laptop/watcher/`)

`MuseWatcher.exe` is a tiny native .NET Framework executable (~10.5 KB, zero external dependencies, compiled with built-in `csc.exe`).

- Polls every **5 seconds** for **`Muse.Root`** (`Muse.Root.exe`).
- Single-instance mutex (`Local\Trex3MuseWatcher`).
- When Muse is open and connector is not running: launches hidden via `laptop\.venv\Scripts\pythonw.exe` (`-u laptop\connector.py`) and logs to `laptop/watcher.log` (connector logs to `laptop/connector.log`).
- When Muse is absent for **2 consecutive polls**: stops **only** the connector process tree it started (never kills unrelated Python processes).
- If connector crashes while Muse is open: restarts with exponential backoff (`5s` → `60s` max).

### Build Watcher

```powershell
powershell -ExecutionPolicy Bypass -File laptop\watcher\build.ps1
```

### Install Auto-start at Windows Logon (Scheduled Task, detached from IDE)

Using Task Scheduler ensures `MuseWatcher.exe` runs under `svchost.exe` — completely outside Antigravity/VS Code's Job Object, so closing the IDE never kills it:

```powershell
$exe = (Resolve-Path 'laptop\watcher\MuseWatcher.exe').Path
$action = New-ScheduledTaskAction -Execute $exe
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'Trex3MuseWatcher' -Action $action -Trigger $trigger -Settings $settings -Force
Start-ScheduledTask -TaskName 'Trex3MuseWatcher'
```

### Uninstall Auto-start & Stop Watcher

```powershell
Unregister-ScheduledTask -TaskName 'Trex3MuseWatcher' -Confirm:$false -ErrorAction SilentlyContinue
Get-Process -Name 'MuseWatcher' -ErrorAction SilentlyContinue | Stop-Process -Force
```

## Manual CLI Commands

```powershell
# Syntax check
laptop\.venv\Scripts\python.exe -m py_compile laptop\connector.py

# Diagnostic / dry tests (send nothing)
laptop\.venv\Scripts\python.exe laptop\connector.py --inspect
laptop\.venv\Scripts\python.exe laptop\connector.py --dry-run
laptop\.venv\Scripts\python.exe laptop\connector.py --switch-test
laptop\.venv\Scripts\python.exe laptop\connector.py --paste-test
laptop\.venv\Scripts\python.exe laptop\connector.py --approval-test

# Echo mode (no Muse UI automation)
laptop\.venv\Scripts\python.exe laptop\connector.py --echo
```
