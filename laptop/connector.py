"""Laptop connector: long-polls cloud relay and bridges prompts into Muse main chat via UIA."""

from __future__ import annotations

import argparse
import collections
import datetime
import hashlib
import json
import os
import sys
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable, TypeVar

LONG_POLL_WAIT_SECONDS = 25
REQUEST_TIMEOUT_SECONDS = 30.0
REPLY_POST_TIMEOUT_SECONDS = 15.0
RECONNECT_BACKOFF_SECONDS = 0.2
USER_AGENT = "trex3-muse-connector/1.0"

REPLY_TIMEOUT_SECONDS = 150.0
REPLY_POLL_SECONDS = 0.3
REPLY_STABLE_READS = 2
REPLY_STABLE_BUSY_READS = 3
APPROVAL_DECISION_TIMEOUT_SECONDS = 120.0
APPROVAL_DECISION_POLL_SECONDS = 0.5
APPROVAL_CARD_MAX_CHARS = 300

SWITCH_TIMEOUT_SECONDS = 3.0
SWITCH_POLL_SECONDS = 0.1
COMPOSER_CLEAR_TIMEOUT_SECONDS = 10.0
COMPOSER_CLEAR_POLL_SECONDS = 0.2
BASELINE_LOAD_TIMEOUT_SECONDS = 5.0
BASELINE_LOAD_POLL_SECONDS = 0.15
SEND_VERIFY_TIMEOUT_SECONDS = 5.0
SEND_VERIFY_POLL_SECONDS = 0.15

FOCUS_SETTLE_SECONDS = 0.03
CLIPBOARD_SETTLE_SECONDS = 0.02
PASTE_TO_SEND_SECONDS = 0.06
CLIPBOARD_RESTORE_DELAY_SECONDS = 0.05

STEP_TIMEOUT_SURFACE = 8.0
STEP_TIMEOUT_COMPOSER = 5.0
STEP_TIMEOUT_FOCUS = 4.0
STEP_TIMEOUT_SEND = 6.0
STEP_TIMEOUT_SWITCH = 5.0
STEP_TIMEOUT_POLL_READ = 5.0

ENV_FILE_PATH = Path(__file__).resolve().parent.parent / ".env"
LOG_FILE_PATH = Path(__file__).resolve().parent / "connector.log"
DEFAULT_INSPECT_OUT = Path(__file__).resolve().parent / "muse_inspect.txt"

MUSE_WINDOW_TITLE = "Muse"
MUSE_WINUI_CLASS = "WinUIDesktopWin32WindowClass"
MAIN_CHAT_COMPOSER_LABEL = "Message"
MAIN_CHAT_BUTTON_NAME = "Main chat"
SIDE_CHAT_PREFIX = "Message in "
WATCH_PROMPT_PREFIX = "Smartwatch: "

T = TypeVar("T")
_LOG_LOCK = threading.Lock()


class MuseAutomationError(RuntimeError):
    """Base error for Muse UI Automation failures."""


class MuseWindowNotFoundError(MuseAutomationError):
    """Raised when no Muse desktop window or Chrome Muse tab can be found."""


class ComposerNotFoundError(MuseAutomationError):
    """Raised when the Muse message composer Edit control cannot be located."""


class MainChatSwitchError(MuseAutomationError):
    """Raised when switching to Muse main chat cannot be verified."""


class ComposerBusyError(MuseAutomationError):
    """Raised when the Muse composer still contains unsent text after waiting."""


class StepTimeoutError(MuseAutomationError):
    """Raised when an individual UIA/clipboard/focus step hangs past its timeout."""


class ReplyTimeoutError(MuseAutomationError):
    """Raised when Muse does not produce a finished reply before timeout."""


class EmptyReplyError(MuseAutomationError):
    """Raised when Muse finishes without returning any new reply text."""


class DuplicateReplyError(MuseAutomationError):
    """Raised when no new reply differs from the previous assistant message."""


class MessageNotSentError(MuseAutomationError):
    """Raised when prompt submission could not be verified after retry."""


def _text_hash(text: str) -> str:
    return hashlib.sha256(text.strip().encode("utf-8", errors="replace")).hexdigest()[:12]


def _normalize_ws(text: str) -> str:
    return " ".join(text.split())


def _configure_unbuffered_stdout() -> None:
    """Force line-buffered stdout/stderr so background PowerShell jobs show logs immediately."""
    for stream in (sys.stdout, sys.stderr):
        try:
            if hasattr(stream, "reconfigure"):
                stream.reconfigure(line_buffering=True, write_through=True, errors="replace")
        except Exception:
            pass


def log(level: str, message: str) -> None:
    """Write a timestamped, flushed log line to stdout/stderr and laptop/connector.log."""
    ts = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]
    line = f"[{ts}] [{level}] {message}\n"
    with _LOG_LOCK:
        try:
            stream = sys.stderr if level in ("ERROR", "WARN") else sys.stdout
            stream.write(line)
            stream.flush()
        except Exception:
            pass
        try:
            with LOG_FILE_PATH.open("a", encoding="utf-8", errors="replace") as fh:
                fh.write(line)
                fh.flush()
        except Exception:
            pass


def log_exception(context: str, exc: BaseException) -> None:
    """Log an exception message plus formatted traceback."""
    tb = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__)).rstrip()
    log("ERROR", f"{context}: {type(exc).__name__}: {exc}\n{tb}")


def _run_with_timeout(label: str, fn: Callable[[], T], timeout_seconds: float) -> T:
    """Execute a potentially blocking UIA/COM call on a daemon thread with a hard timeout."""
    result: dict[str, Any] = {}
    done = threading.Event()

    def _runner() -> None:
        com_initialized = False
        try:
            try:
                import pythoncom

                pythoncom.CoInitialize()
                com_initialized = True
            except Exception:
                pass
            result["value"] = fn()
        except BaseException as exc:
            result["error"] = exc
        finally:
            if com_initialized:
                try:
                    import pythoncom

                    pythoncom.CoUninitialize()
                except Exception:
                    pass
            done.set()

    thread = threading.Thread(target=_runner, name=f"muse-{label}", daemon=True)
    thread.start()
    if not done.wait(timeout_seconds):
        raise StepTimeoutError(f"Step '{label}' timed out after {timeout_seconds:.1f}s.")
    if "error" in result:
        raise result["error"]
    return result["value"]


def _import_uia() -> tuple[Any, Any, Any]:
    """Import pywinauto/pyperclip lazily so --echo and py_compile stay lightweight."""
    try:
        import pyperclip
        from pywinauto import Desktop
        from pywinauto.keyboard import send_keys
    except ImportError as exc:
        raise MuseAutomationError(
            f"Missing UI automation library ({exc}). Install with: "
            "laptop\\.venv\\Scripts\\python.exe -m pip install -r laptop\\requirements.txt"
        ) from exc
    return Desktop, send_keys, pyperclip


def load_dotenv(path: Path) -> dict[str, str]:
    """Parse simple KEY=VALUE lines from a .env file without external packages."""
    values: dict[str, str] = {}
    if not path.is_file():
        return values

    for raw_line in path.read_text(encoding="utf-8-sig").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ('"', "'"):
            value = value[1:-1]
        if key:
            values[key] = value
    return values


def load_config() -> tuple[str, str]:
    """Read RELAY_URL and RELAY_TOKEN from environment or ../.env (relative to this file)."""
    file_env = load_dotenv(ENV_FILE_PATH)
    relay_url = (
        (os.environ.get("RELAY_URL") or file_env.get("RELAY_URL") or "")
        .strip(" \t\r\n")
        .rstrip("/")
    )
    relay_token = (
        (os.environ.get("RELAY_TOKEN") or file_env.get("RELAY_TOKEN") or "")
        .strip(" \t\r\n")
    )

    missing = []
    if not relay_url:
        missing.append("RELAY_URL")
    if not relay_token:
        missing.append("RELAY_TOKEN")
    if missing:
        raise ValueError(
            f"Missing required setting(s): {', '.join(missing)}. "
            f"Set them in the environment or in {ENV_FILE_PATH}."
        )
    return relay_url, relay_token


def _safe_relay_host(relay_url: str) -> str:
    """Return only scheme://host:port (never paths, queries, credentials, or tokens)."""
    try:
        parsed = urllib.parse.urlsplit(relay_url)
        if parsed.hostname:
            port = f":{parsed.port}" if parsed.port else ""
            return f"{parsed.scheme}://{parsed.hostname}{port}"
    except Exception:
        pass
    return "<invalid-url>"


def _safe_rect(el: Any) -> Any | None:
    try:
        return el.rectangle()
    except Exception:
        return None


def _rect_str(el: Any) -> str:
    r = _safe_rect(el)
    if r is None:
        return "(no-rect)"
    return f"({r.left},{r.top},{r.right},{r.bottom})"


def _find_main_document(win: Any) -> Any | None:
    """Find the top-level Hatch RootWebArea Document using shallow BFS (avoids iframe trees)."""
    queue: collections.deque[tuple[Any, int]] = collections.deque([(win, 0)])
    fallback_candidates: list[tuple[int, Any]] = []

    while queue:
        el, depth = queue.popleft()
        if depth > 8:
            continue
        try:
            children = el.children()
        except Exception:
            continue
        for ch in children:
            try:
                ei = ch.element_info
                ct = ei.control_type or ""
                if ct == "Document":
                    aid = ei.automation_id or ""
                    name = (ei.name or "").strip()
                    if aid == "RootWebArea" and name == "Hatch":
                        return ch
                    rect = _safe_rect(ch)
                    area = rect.width() * rect.height() if rect is not None else 0
                    if aid == "RootWebArea" and area > 0:
                        fallback_candidates.append((area, ch))
                    continue
                if ct in ("Pane", "Group", "Custom", "Window"):
                    queue.append((ch, depth + 1))
            except Exception:
                continue

    if fallback_candidates:
        fallback_candidates.sort(key=lambda item: item[0], reverse=True)
        return fallback_candidates[0][1]
    return None


def _get_process_name(pid: int) -> str:
    try:
        import win32api
        import win32con
        import win32process

        h = win32api.OpenProcess(win32con.PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        try:
            return os.path.basename(win32process.GetModuleFileNameEx(h, 0))
        finally:
            win32api.CloseHandle(h)
    except Exception:
        return "?"


def _enum_top_level_windows() -> list[dict[str, Any]]:
    """Enumerate all top-level Win32 windows (including minimized/hidden) with metadata."""
    rows: list[dict[str, Any]] = []
    try:
        import win32gui
        import win32process

        def _cb(hwnd: int, _ctx: Any) -> bool:
            try:
                title = (win32gui.GetWindowText(hwnd) or "").strip()
                cls = win32gui.GetClassName(hwnd) or ""
                visible = bool(win32gui.IsWindowVisible(hwnd))
                minimized = bool(win32gui.IsIconic(hwnd))
                _, pid = win32process.GetWindowThreadProcessId(hwnd)
                rect = win32gui.GetWindowRect(hwnd)
                if not title and cls != MUSE_WINUI_CLASS:
                    return True
                rows.append(
                    {
                        "hwnd": hwnd,
                        "pid": pid,
                        "process": _get_process_name(pid),
                        "class": cls,
                        "title": title,
                        "visible": visible,
                        "minimized": minimized,
                        "rect": rect,
                    }
                )
            except Exception:
                pass
            return True

        win32gui.EnumWindows(_cb, None)
    except Exception as exc:
        log("WARN", f"Win32 EnumWindows failed: {exc}")
    return rows


def _restore_and_foreground_hwnd(hwnd: int) -> bool:
    """Restore if minimized (SW_RESTORE) and bring hwnd to foreground."""
    try:
        import win32con
        import win32gui

        if win32gui.IsIconic(hwnd):
            log("INFO", f"Restoring minimized Muse window (hwnd={hwnd})")
            win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
            time.sleep(0.12)
        elif not win32gui.IsWindowVisible(hwnd):
            log("INFO", f"Showing hidden Muse window (hwnd={hwnd})")
            win32gui.ShowWindow(hwnd, win32con.SW_SHOW)
            time.sleep(0.1)
        try:
            win32gui.BringWindowToTop(hwnd)
        except Exception:
            pass
        try:
            win32gui.SetForegroundWindow(hwnd)
        except Exception:
            try:
                import win32api

                win32api.keybd_event(win32con.VK_MENU, 0, 0, 0)
                win32api.keybd_event(win32con.VK_MENU, 0, win32con.KEYEVENTF_KEYUP, 0)
                win32gui.SetForegroundWindow(hwnd)
            except Exception:
                pass
        time.sleep(FOCUS_SETTLE_SECONDS)
        fg = win32gui.GetForegroundWindow()
        if fg == hwnd:
            return True
        log("WARN", f"SetForegroundWindow did not make Muse active (fg={fg}, target={hwnd})")
    except Exception as exc:
        log("WARN", f"Win32 restore/foreground failed for hwnd={hwnd}: {exc}")
    return False


def _find_muse_hwnd_candidates(rows: list[dict[str, Any]]) -> list[tuple[int, dict[str, Any], str]]:
    """Rank candidate Muse windows (highest priority first), including minimized windows."""
    ranked: list[tuple[int, dict[str, Any], str]] = []
    for row in rows:
        proc_l = row["process"].lower()
        title_l = row["title"].lower()
        cls = row["class"]
        rect = row["rect"]
        area = max(0, (rect[2] - rect[0]) * (rect[3] - rect[1]))

        # Skip IME / NotifyIcon helper windows from Muse.Root.exe.
        if cls in ("IME", "MSCTFIME UI") or cls.startswith("H.NotifyIcon"):
            continue
        # Skip IDEs/editors whose title happens to contain the repo name.
        if "antigravity" in title_l or "visual studio" in title_l or "explorer" in title_l:
            continue

        score = -1
        kind = ""
        if "muse" in proc_l and cls == MUSE_WINUI_CLASS and row["title"] == MUSE_WINDOW_TITLE:
            score = 100
            kind = "muse-windows-app"
        elif cls == MUSE_WINUI_CLASS and row["title"] == MUSE_WINDOW_TITLE:
            score = 90
            kind = "muse-windows-app"
        elif "muse" in proc_l and row["title"]:
            score = 70
            kind = "muse-process-fallback"
        elif "muse" in title_l:
            score = 50
            kind = "muse-title-fallback"

        if score < 0:
            continue

        # Strongly prefer visible windows and larger windows over the small hidden helper WinUI window.
        if row["visible"]:
            score += 20
        if row["minimized"]:
            score += 15  # Minimized real app window should still beat tiny hidden helper.
        if area > 100_000:
            score += 10
        ranked.append((score, row, kind))

    ranked.sort(key=lambda item: item[0], reverse=True)
    return ranked


def _find_muse_surface(desktop: Any, restore_if_needed: bool = True) -> tuple[Any, Any, str]:
    """Return (top_window, main_document, surface_kind).

    Uses Win32 EnumWindows (includes minimized/hidden windows) to match Muse by process,
    class, and title, restores/foregrounds before resolving the WebView2 document, and
    falls back to Chrome tabs mentioning Muse/Hatch.
    """
    rows = _enum_top_level_windows()
    candidates = _find_muse_hwnd_candidates(rows)

    for _score, row, kind in candidates:
        hwnd = row["hwnd"]
        if restore_if_needed and (row["minimized"] or not row["visible"]):
            # Only auto-show hidden windows if no visible/minimized candidate succeeded first.
            if not row["visible"] and not row["minimized"]:
                continue
            _restore_and_foreground_hwnd(hwnd)

        try:
            win = desktop.window(handle=hwnd).wrapper_object()
        except Exception as exc:
            log("WARN", f"Could not wrap hwnd={hwnd} ({row['process']}): {exc}")
            continue

        doc = _find_main_document(win)
        if doc is not None:
            return win, doc, kind

        # If still not resolved and it was minimized/background, restore & retry briefly.
        if restore_if_needed:
            _restore_and_foreground_hwnd(hwnd)
            for attempt in range(2):
                time.sleep(0.3)
                doc = _find_main_document(win)
                if doc is not None:
                    log("INFO", f"Resolved Muse doc after restore retry {attempt + 1} (hwnd={hwnd})")
                    return win, doc, kind

    # Fallback: Chrome window with a Muse/Hatch tab.
    for win in desktop.windows(visible_only=False):
        try:
            ei = win.element_info
            title = (ei.name or "").strip()
            if "chrome" in title.lower():
                for tab in win.descendants(control_type="TabItem"):
                    tab_name = (tab.element_info.name or "").lower()
                    if "muse" in tab_name or "hatch" in tab_name:
                        doc = _find_main_document(win)
                        if doc is not None:
                            return win, doc, "chrome-tab-fallback"
        except Exception:
            continue

    raise MuseWindowNotFoundError(
        "Muse window not found. Open the Muse Windows app (or a Chrome tab showing Muse) "
        "and keep the laptop unlocked."
    )


def _find_composer(doc: Any) -> Any:
    """Locate the Muse message composer Edit control inside the main document."""
    doc_rect = _safe_rect(doc)
    try:
        edits = doc.descendants(control_type="Edit")
    except Exception as exc:
        raise ComposerNotFoundError(f"Failed to scan Edit controls: {exc}") from exc

    # Exact main chat composer ('Message') or side chat composer ('Message in <name>').
    message_edits = []
    for e in edits:
        name = (e.element_info.name or "").strip()
        if (name == MAIN_CHAT_COMPOSER_LABEL or name.lower().startswith("message ")) and getattr(
            e.element_info, "enabled", True
        ):
            message_edits.append(e)
    if message_edits:
        return max(message_edits, key=lambda e: (_safe_rect(e).top if _safe_rect(e) else 0))

    candidates = []
    for e in edits:
        ei = e.element_info
        name = (ei.name or "").strip().lower()
        if "search" in name or not getattr(ei, "enabled", True):
            continue
        r = _safe_rect(e)
        if r is None:
            continue
        if doc_rect is not None and r.top < doc_rect.bottom - 260:
            continue
        candidates.append((r.top, e))

    if candidates:
        candidates.sort(key=lambda item: item[0], reverse=True)
        return candidates[0][1]

    raise ComposerNotFoundError(
        "Muse message composer not found. Open the Muse main chat view and make sure it is visible."
    )


def _get_composer_label(composer: Any) -> str:
    try:
        return (composer.element_info.name or "").strip()
    except Exception:
        return ""


def _get_composer_runtime_id(composer: Any) -> str:
    try:
        rid = composer.element_info.runtime_id
        return str(tuple(rid)) if rid is not None else "none"
    except Exception:
        return "none"


def _log_composer_transition(tag: str, old_comp: Any | None, new_comp: Any) -> None:
    old_info = (
        f"label={_get_composer_label(old_comp)!r} rect={_rect_str(old_comp)} rid={_get_composer_runtime_id(old_comp)}"
        if old_comp is not None
        else "none"
    )
    new_info = (
        f"label={_get_composer_label(new_comp)!r} rect={_rect_str(new_comp)} rid={_get_composer_runtime_id(new_comp)}"
    )
    log("INFO", f"Composer refresh [{tag}]: old=({old_info}) -> new=({new_info})")


def _get_composer_value(composer: Any) -> str:
    """Read composer text via get_value() / ValuePattern (never TextPattern placeholder)."""
    try:
        val = composer.get_value()
        if isinstance(val, str):
            return val
    except Exception:
        pass
    try:
        val_pat = getattr(composer, "iface_value", None)
        if val_pat is not None:
            v = val_pat.CurrentValue
            if isinstance(v, str):
                return v
    except Exception:
        pass
    return ""


def _extract_side_chat_name(label: str) -> str | None:
    if label.startswith(SIDE_CHAT_PREFIX):
        name = label[len(SIDE_CHAT_PREFIX):].strip()
        return name or None
    return None


def _find_sidebar_button(doc: Any, target_name: str) -> Any | None:
    """Locate a sidebar control matching target_name (exact, prefix, or case-insensitive)."""
    target_lower = target_name.strip().lower()
    prefix_match = None
    ci_match = None
    contains_match = None
    try:
        elements = doc.descendants()
    except Exception:
        return None

    for el in elements:
        try:
            ei = el.element_info
            ct = ei.control_type or ""
            if ct not in ("Button", "Hyperlink", "ListItem"):
                continue
            name = (ei.name or "").strip()
            if not name:
                continue
            r = _safe_rect(el)
            if r is not None and r.left >= 450:
                continue
            if name == target_name:
                return el
            nl = name.lower()
            if ci_match is None and nl == target_lower:
                ci_match = el
            elif prefix_match is None and nl.startswith(target_lower + " "):
                prefix_match = el
            elif contains_match is None and target_lower in nl:
                contains_match = el
        except Exception:
            continue
    return ci_match or prefix_match or contains_match


def _try_expand_sidebar(doc: Any) -> bool:
    """Best-effort click to expand a collapsed Muse sidebar."""
    try:
        for el in doc.descendants():
            ei = el.element_info
            ct = ei.control_type or ""
            if ct not in ("Button", "Hyperlink"):
                continue
            name = (ei.name or "").strip()
            nl = name.lower()
            r = _safe_rect(el)
            if r is not None and r.left >= 450:
                continue
            if (ct == "Hyperlink" and nl == "chat") or any(
                k in nl for k in ("expand sidebar", "open sidebar", "show sidebar", "toggle sidebar", "menu")
            ):
                log("INFO", f"Trying to expand sidebar via [{ct}] {name!r}")
                _click_button_fast(el)
                time.sleep(0.25)
                return True
    except Exception as exc:
        log("WARN", f"Sidebar expand attempt failed: {exc}")
    return False


def _click_button_fast(btn: Any) -> None:
    try:
        btn.invoke()
    except Exception:
        btn.click_input()


def _find_chat_messages_group(doc: Any) -> Any | None:
    """Locate the 'Chat messages' Group container inside the main document."""
    try:
        groups = doc.descendants(control_type="Group")
    except Exception:
        return None

    for g in groups:
        try:
            if (g.element_info.name or "").strip() == "Chat messages":
                return g
        except Exception:
            continue
    return None


def _extract_group_text(group: Any) -> str:
    parts: list[str] = []
    try:
        for t in group.descendants(control_type="Text"):
            val = (t.element_info.name or "").strip()
            if val:
                parts.append(val)
    except Exception:
        return ""
    return "\n".join(parts).strip()


def _read_messages(chat_group: Any) -> list[dict[str, str]]:
    messages: list[dict[str, str]] = []
    if chat_group is None:
        return messages

    for ch in chat_group.children():
        try:
            if ch.element_info.control_type != "Group":
                continue
        except Exception:
            continue
        text = _extract_group_text(ch)
        if not text:
            continue
        if text == "You:" or text.startswith("You:\n"):
            messages.append({"role": "user", "text": text[4:].strip()})
        else:
            messages.append({"role": "assistant", "text": text})
    return messages


def _is_composer_generating(composer: Any) -> bool:
    try:
        bar = composer.parent()
        if bar is None:
            return False
        for btn in bar.children():
            ei = btn.element_info
            if (ei.control_type or "") != "Button":
                continue
            name = (ei.name or "").strip().lower()
            if name == "stop" or name.startswith("stop "):
                return True
    except Exception:
        return False
    return False


def _has_active_status_bar(chat_group: Any) -> bool:
    if chat_group is None:
        return False
    try:
        for ch in reversed(chat_group.children()):
            ei = ch.element_info
            if (ei.control_type or "") == "StatusBar":
                if (ei.name or "").strip():
                    return True
                for t in ch.descendants(control_type="Text"):
                    if (t.element_info.name or "").strip():
                        return True
                return False
    except Exception:
        return False
    return False


def _find_send_button(composer: Any) -> Any | None:
    try:
        bar = composer.parent()
        if bar is None:
            return None
        for btn in bar.children():
            ei = btn.element_info
            if (ei.control_type or "") != "Button":
                continue
            name = (ei.name or "").strip().lower()
            if name in ("send", "send message") and getattr(ei, "enabled", True):
                return btn
    except Exception:
        return None
    return None


def _bring_window_to_foreground(win: Any) -> bool:
    """Restore if minimized and bring Muse window to foreground using Win32 APIs."""
    hwnd = None
    try:
        hwnd = win.element_info.handle
    except Exception:
        hwnd = None

    if hwnd and _restore_and_foreground_hwnd(hwnd):
        return True

    try:
        win.set_focus()
        time.sleep(FOCUS_SETTLE_SECONDS)
        return True
    except Exception as exc:
        log("WARN", f"win.set_focus() failed: {exc}")
        return False


class _SurfaceCache:
    """Caches Muse UIA references including sidebar 'Main chat' button."""

    def __init__(self) -> None:
        self.win: Any | None = None
        self.doc: Any | None = None
        self.composer: Any | None = None
        self.chat_group: Any | None = None
        self.main_chat_btn: Any | None = None
        self.surface_kind: str = ""

    def clear(self) -> None:
        self.win = None
        self.doc = None
        self.composer = None
        self.chat_group = None
        self.main_chat_btn = None
        self.surface_kind = ""

    def _is_alive(self, el: Any | None) -> bool:
        if el is None:
            return False
        try:
            _ = el.element_info.name
            rect = el.rectangle()
            return rect.width() > 0 and rect.height() > 0
        except Exception:
            return False

    def resolve(self, desktop: Any, force_refresh: bool = False) -> tuple[Any, Any, Any, Any | None, str]:
        if not force_refresh and self._is_alive(self.win) and self._is_alive(self.doc) and self._is_alive(self.composer):
            if self.chat_group is not None and not self._is_alive(self.chat_group):
                self.chat_group = _find_chat_messages_group(self.doc)
            return self.win, self.doc, self.composer, self.chat_group, self.surface_kind

        self.clear()
        last_exc: BaseException | None = None
        for attempt in range(1, 4):
            try:
                t0 = time.monotonic()
                win, doc, surface_kind = _run_with_timeout(
                    "find-surface",
                    lambda: _find_muse_surface(desktop, restore_if_needed=True),
                    STEP_TIMEOUT_SURFACE,
                )
                t1 = time.monotonic()
                composer = _run_with_timeout(
                    "find-composer",
                    lambda: _find_composer(doc),
                    STEP_TIMEOUT_COMPOSER,
                )
                t2 = time.monotonic()
                chat_group = _run_with_timeout(
                    "find-chat-group",
                    lambda: _find_chat_messages_group(doc),
                    STEP_TIMEOUT_COMPOSER,
                )
                t3 = time.monotonic()

                self.win = win
                self.doc = doc
                self.composer = composer
                self.chat_group = chat_group
                self.surface_kind = surface_kind

                log(
                    "INFO",
                    f"UIA resolved in {(t3 - t0) * 1000:.0f}ms "
                    f"(attempt={attempt}, surface={(t1 - t0) * 1000:.0f}ms, "
                    f"composer={(t2 - t1) * 1000:.0f}ms, chat={(t3 - t2) * 1000:.0f}ms, kind={surface_kind})",
                )
                return win, doc, composer, chat_group, surface_kind
            except Exception as exc:
                last_exc = exc
                self.clear()
                if attempt < 3:
                    log("WARN", f"Resolve attempt {attempt}/3 failed ({type(exc).__name__}: {exc}); retrying in 300ms")
                    time.sleep(0.3)
        assert last_exc is not None
        raise last_exc

    def get_main_chat_button(self, doc: Any) -> Any | None:
        if self._is_alive(self.main_chat_btn):
            return self.main_chat_btn
        btn = _find_sidebar_button(doc, MAIN_CHAT_BUTTON_NAME)
        self.main_chat_btn = btn
        return btn


_SURFACE_CACHE = _SurfaceCache()


def _switch_to_main_chat(
    doc: Any,
    win: Any | None = None,
    desktop: Any | None = None,
) -> tuple[Any, Any | None, str | None, float]:
    """Ensure Muse is on Main chat (composer label == 'Message') with up to 3 fresh retries.

    Returns (composer, chat_group, previous_side_chat_name, switch_ms).
    """
    t0 = time.monotonic()
    cur_win = win
    cur_doc = doc
    previous_chat: str | None = None

    for attempt in range(1, 4):
        t_att = time.monotonic()
        try:
            if desktop is not None:
                _SURFACE_CACHE.clear()
                cur_win, cur_doc, composer, chat_group, _kind = _SURFACE_CACHE.resolve(
                    desktop, force_refresh=True
                )
            else:
                composer = _find_composer(cur_doc)
                chat_group = _find_chat_messages_group(cur_doc)
        except Exception as exc:
            log("WARN", f"Switch attempt {attempt}/3 resolve failed: {exc}")
            time.sleep(0.2)
            continue

        if cur_win is not None:
            _run_with_timeout(
                "foreground",
                lambda: _bring_window_to_foreground(cur_win),
                STEP_TIMEOUT_FOCUS,
            )

        label = _get_composer_label(composer)
        log("INFO", f"Switch attempt {attempt}/3: current composer label={label!r}")

        if label == MAIN_CHAT_COMPOSER_LABEL:
            _SURFACE_CACHE.composer = composer
            _SURFACE_CACHE.chat_group = chat_group
            elapsed_ms = (time.monotonic() - t0) * 1000
            if attempt > 1 or previous_chat is not None:
                log("INFO", f"Switched to main chat verified in {elapsed_ms:.0f}ms (attempt={attempt})")
            return composer, chat_group, previous_chat, elapsed_ms

        if previous_chat is None:
            previous_chat = _extract_side_chat_name(label)

        # Always re-resolve sidebar 'Main chat' button fresh on each attempt.
        _SURFACE_CACHE.main_chat_btn = None
        btn = _find_sidebar_button(cur_doc, MAIN_CHAT_BUTTON_NAME)
        if btn is None:
            if _try_expand_sidebar(cur_doc):
                btn = _find_sidebar_button(cur_doc, MAIN_CHAT_BUTTON_NAME)
        if btn is None:
            att_ms = (time.monotonic() - t_att) * 1000
            log("WARN", f"Switch attempt {attempt}/3 ({att_ms:.0f}ms): '{MAIN_CHAT_BUTTON_NAME}' button not found")
            if attempt < 3:
                time.sleep(0.2)
            continue

        matched_name = ""
        try:
            matched_name = (btn.element_info.name or "").strip()
        except Exception:
            matched_name = MAIN_CHAT_BUTTON_NAME
        log("INFO", f"Switch attempt {attempt}/3: clicking {matched_name!r} (previous={previous_chat!r})")
        try:
            _run_with_timeout("click-main-chat", lambda: _click_button_fast(btn), STEP_TIMEOUT_SWITCH)
        except Exception as exc:
            log("WARN", f"Switch attempt {attempt}/3 click failed: {exc}")
            if attempt < 3:
                time.sleep(0.2)
            continue

        deadline = time.monotonic() + SWITCH_TIMEOUT_SECONDS
        last_seen_label = label
        while time.monotonic() < deadline:
            try:
                comp = _find_composer(cur_doc)
                new_label = _get_composer_label(comp)
                last_seen_label = new_label
                if new_label == MAIN_CHAT_COMPOSER_LABEL:
                    new_chat_group = _find_chat_messages_group(cur_doc)
                    _SURFACE_CACHE.composer = comp
                    _SURFACE_CACHE.chat_group = new_chat_group
                    elapsed_ms = (time.monotonic() - t0) * 1000
                    att_ms = (time.monotonic() - t_att) * 1000
                    log("INFO", f"Switched to main chat verified in {elapsed_ms:.0f}ms (attempt={attempt}, att={att_ms:.0f}ms)")
                    return comp, new_chat_group, previous_chat, elapsed_ms
            except Exception:
                pass
            time.sleep(SWITCH_POLL_SECONDS)

        att_ms = (time.monotonic() - t_att) * 1000
        log("WARN", f"Switch attempt {attempt}/3 timed out ({att_ms:.0f}ms), last label={last_seen_label!r}")

    raise MainChatSwitchError("Could not switch to main chat")


def _switch_back_to_chat(doc: Any, chat_name: str | None) -> float:
    """Best-effort return to the previous side chat after reply is posted."""
    if not chat_name:
        return 0.0
    t0 = time.monotonic()
    try:
        btn = _run_with_timeout(
            "find-prev-chat",
            lambda: _find_sidebar_button(doc, chat_name),
            STEP_TIMEOUT_SWITCH,
        )
        if btn is None:
            log("WARN", f"Switch-back skipped: sidebar button {chat_name!r} not found")
            return (time.monotonic() - t0) * 1000

        _run_with_timeout("click-prev-chat", lambda: _click_button_fast(btn), STEP_TIMEOUT_SWITCH)
        expected = f"{SIDE_CHAT_PREFIX}{chat_name}"
        deadline = time.monotonic() + SWITCH_TIMEOUT_SECONDS
        while time.monotonic() < deadline:
            try:
                comp = _find_composer(doc)
                if _get_composer_label(comp) == expected:
                    _SURFACE_CACHE.composer = comp
                    _SURFACE_CACHE.chat_group = _find_chat_messages_group(doc)
                    elapsed_ms = (time.monotonic() - t0) * 1000
                    log("INFO", f"Switched back to {chat_name!r} in {elapsed_ms:.0f}ms")
                    return elapsed_ms
            except Exception:
                pass
            time.sleep(SWITCH_POLL_SECONDS)
        elapsed_ms = (time.monotonic() - t0) * 1000
        log("WARN", f"Switch-back to {chat_name!r} not verified within {SWITCH_TIMEOUT_SECONDS:.1f}s")
        return elapsed_ms
    except Exception as exc:
        elapsed_ms = (time.monotonic() - t0) * 1000
        log("WARN", f"Switch-back to {chat_name!r} failed: {exc}")
        return elapsed_ms


def _wait_for_composer_clear(composer: Any, timeout_seconds: float = COMPOSER_CLEAR_TIMEOUT_SECONDS) -> None:
    """Wait up to 10s if the composer already holds unsent text."""
    val = _get_composer_value(composer).strip()
    if not val:
        return
    log("WARN", f"Composer has unsent text ({len(val)} chars); waiting up to {timeout_seconds:.0f}s")
    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        time.sleep(COMPOSER_CLEAR_POLL_SECONDS)
        val = _get_composer_value(composer).strip()
        if not val:
            log("INFO", "Composer cleared; proceeding")
            return
    raise ComposerBusyError("Composer busy")


def _wait_for_messages_loaded(
    doc: Any,
    chat_group: Any | None,
    timeout_seconds: float = BASELINE_LOAD_TIMEOUT_SECONDS,
) -> tuple[Any, list[dict[str, str]], str, int, float]:
    """Wait until chat messages are non-empty and stable for 2 consecutive reads.

    Never returns a 0-message baseline. Returns:
    (chat_group, messages, last_assistant_hash, assistant_count, elapsed_ms).
    """
    t0 = time.monotonic()
    deadline = t0 + timeout_seconds
    current_group = chat_group
    last_sig: tuple[int, str] | None = None
    stable_reads = 0

    while time.monotonic() < deadline:
        def _read_once() -> tuple[Any | None, list[dict[str, str]]]:
            grp = current_group if current_group is not None else _find_chat_messages_group(doc)
            msgs = _read_messages(grp) if grp is not None else []
            if not msgs:
                # Re-find container in case chat switch replaced the DOM node.
                grp = _find_chat_messages_group(doc)
                msgs = _read_messages(grp) if grp is not None else []
            return grp, msgs

        try:
            current_group, msgs = _run_with_timeout("wait-baseline", _read_once, STEP_TIMEOUT_POLL_READ)
        except Exception as exc:
            log("WARN", f"Baseline read failed ({exc}); retrying")
            current_group = None
            msgs = []

        if msgs:
            assistant_msgs = [m["text"] for m in msgs if m["role"] == "assistant"]
            last_hash = _text_hash(assistant_msgs[-1]) if assistant_msgs else ""
            sig = (len(msgs), last_hash)
            if sig == last_sig:
                stable_reads += 1
            else:
                last_sig = sig
                stable_reads = 1

            if stable_reads >= 2:
                elapsed_ms = (time.monotonic() - t0) * 1000
                if current_group is not None:
                    _SURFACE_CACHE.chat_group = current_group
                log(
                    "INFO",
                    f"Stage baseline-ready={elapsed_ms:.0f}ms msgs={len(msgs)} "
                    f"assistant={len(assistant_msgs)} last_hash={last_hash or 'none'}",
                )
                return current_group, msgs, last_hash, len(assistant_msgs), elapsed_ms
        else:
            last_sig = None
            stable_reads = 0

        time.sleep(BASELINE_LOAD_POLL_SECONDS)

    raise MuseAutomationError("Main chat messages did not load")


def _composer_contains_prompt(composer_val: str, prompt_text: str) -> bool:
    norm_val = _normalize_ws(composer_val)
    norm_prompt = _normalize_ws(prompt_text)
    if not norm_val or not norm_prompt:
        return False
    probe = norm_prompt[:40]
    return probe in norm_val


def _click_composer_center(composer: Any) -> bool:
    """Click the center of the composer control so WebView2 focuses the editable input."""
    try:
        r = composer.rectangle()
        cx = int((r.left + r.right) / 2)
        cy = int((r.top + r.bottom) / 2)
        from pywinauto import mouse

        mouse.click(coords=(cx, cy))
        return True
    except Exception:
        try:
            composer.click_input()
            return True
        except Exception as exc:
            log("WARN", f"Composer click failed: {exc}")
            return False


def _is_composer_focused(composer: Any) -> bool | None:
    """Return UIA HasKeyboardFocus state if exposed, else None."""
    try:
        raw = composer.element_info.element
        return bool(raw.CurrentHasKeyboardFocus)
    except Exception:
        return None


def _escape_send_keys(text: str) -> str:
    """Escape special pywinauto send_keys characters for safe literal typing."""
    special = set("+^%~(){}[]")
    out: list[str] = []
    for ch in text:
        if ch in special:
            out.append("{" + ch + "}")
        elif ch == "\r":
            continue
        elif ch == "\n":
            out.append(" ")
        else:
            out.append(ch)
    return "".join(out)


def _paste_and_verify(
    win: Any,
    composer: Any,
    send_keys: Any,
    pyperclip: Any,
    text: str,
    desktop: Any | None = None,
) -> tuple[float, str | None, Any, Any, Any]:
    """Focus Muse, click fresh composer, paste (3 retries + send_keys fallback), and verify.

    Returns (paste_ms, previous_clipboard_to_restore, win, doc, composer).
    """
    previous_clipboard: str | None = None
    try:
        previous_clipboard = pyperclip.paste()
    except Exception:
        previous_clipboard = None

    cur_win = win
    cur_doc = _SURFACE_CACHE.doc
    cur_comp = composer

    def _refresh_composer(tag: str) -> None:
        nonlocal cur_win, cur_doc, cur_comp
        if desktop is None:
            return
        old_c = cur_comp
        _SURFACE_CACHE.clear()
        new_win, new_doc, new_comp, _new_chat, _kind = _SURFACE_CACHE.resolve(desktop, force_refresh=True)
        cur_win, cur_doc, cur_comp = new_win, new_doc, new_comp
        _log_composer_transition(tag, old_c, cur_comp)

    t0 = time.monotonic()
    for attempt in range(1, 4):
        t_att = time.monotonic()
        fg_ok = _bring_window_to_foreground(cur_win)
        clicked = _click_composer_center(cur_comp)
        time.sleep(FOCUS_SETTLE_SECONDS)
        focused = _is_composer_focused(cur_comp)
        if focused is False:
            try:
                cur_comp.set_focus()
                time.sleep(FOCUS_SETTLE_SECONDS)
                focused = _is_composer_focused(cur_comp)
            except Exception as exc:
                log("WARN", f"composer.set_focus() failed on attempt {attempt}: {exc}")

        # Only clear existing text if composer is actually non-empty.
        if _get_composer_value(cur_comp).strip():
            send_keys("^a")
            time.sleep(0.04)
            send_keys("{BACKSPACE}")
            time.sleep(0.04)

        pyperclip.copy(text)
        time.sleep(CLIPBOARD_SETTLE_SECONDS)
        send_keys("^v")
        time.sleep(0.1)

        val = _get_composer_value(cur_comp)
        ok = _composer_contains_prompt(val, text)
        att_ms = (time.monotonic() - t_att) * 1000
        log(
            "INFO" if ok else "WARN",
            f"Paste attempt {attempt}/3 ({att_ms:.0f}ms): fg_ok={fg_ok} clicked={clicked} "
            f"focused={focused} rid={_get_composer_runtime_id(cur_comp)} composer_len={len(val)} verified={ok}",
        )
        if ok:
            paste_ms = (time.monotonic() - t0) * 1000
            log("INFO", f"Stage paste={paste_ms:.0f}ms method=ctrl-v verified=True attempt={attempt}")
            return paste_ms, previous_clipboard, cur_win, cur_doc, cur_comp

        if attempt < 3:
            if not val.strip() and desktop is not None:
                try:
                    _refresh_composer(f"paste-retry-{attempt + 1}")
                except Exception as exc:
                    log("WARN", f"Composer re-resolve failed before retry {attempt + 1}: {exc}")
            time.sleep(0.12)

    # Final fallback: literal send_keys typing (only if all 3 Ctrl+V attempts failed).
    t_fb = time.monotonic()
    log("WARN", "All 3 Ctrl+V paste attempts failed; trying send_keys typing fallback")
    try:
        if desktop is not None:
            try:
                _refresh_composer("send-keys-fallback")
            except Exception:
                pass
        fg_ok = _bring_window_to_foreground(cur_win)
        clicked = _click_composer_center(cur_comp)
        try:
            cur_comp.set_focus()
        except Exception:
            pass
        time.sleep(FOCUS_SETTLE_SECONDS)
        focused = _is_composer_focused(cur_comp)
        send_keys("^a{BACKSPACE}")
        time.sleep(0.02)
        send_keys(_escape_send_keys(text), with_spaces=True, pause=0.004)
        time.sleep(PASTE_TO_SEND_SECONDS)

        val = _get_composer_value(cur_comp)
        ok = _composer_contains_prompt(val, text)
        fb_ms = (time.monotonic() - t_fb) * 1000
        log(
            "INFO" if ok else "ERROR",
            f"Fallback send_keys ({fb_ms:.0f}ms): fg_ok={fg_ok} clicked={clicked} "
            f"focused={focused} rid={_get_composer_runtime_id(cur_comp)} composer_len={len(val)} verified={ok}",
        )
        if ok:
            paste_ms = (time.monotonic() - t0) * 1000
            log("INFO", f"Stage paste={paste_ms:.0f}ms method=send_keys verified=True")
            return paste_ms, previous_clipboard, cur_win, cur_doc, cur_comp
    except Exception as exc:
        log("ERROR", f"Fallback send_keys error: {type(exc).__name__}: {exc}")

    paste_ms = (time.monotonic() - t0) * 1000
    log("ERROR", f"Stage paste={paste_ms:.0f}ms verified=False after 3 paste attempts + send_keys fallback")
    if previous_clipboard is not None:
        try:
            pyperclip.copy(previous_clipboard)
        except Exception:
            pass
    raise ComposerNotFoundError("Prompt did not paste into composer")


def _trigger_send_once(composer: Any, send_keys: Any, prefer_enter: bool = False) -> str:
    if not prefer_enter:
        send_btn = _find_send_button(composer)
        if send_btn is not None:
            send_btn.click_input()
            return "send-button"
    composer.set_focus()
    time.sleep(FOCUS_SETTLE_SECONDS)
    send_keys("{ENTER}")
    return "enter"


def _verify_submission_window(
    doc: Any,
    composer: Any,
    chat_group: Any | None,
    before_count: int,
    prompt_text: str,
    timeout_seconds: float,
) -> tuple[bool, str, Any | None]:
    """Poll for composer cleared AND (matching user msg OR busy OR count increased)."""
    norm_probe = _normalize_ws(prompt_text)[:40]
    deadline = time.monotonic() + timeout_seconds
    current_group = chat_group

    while time.monotonic() < deadline:
        def _check() -> tuple[Any | None, str, bool, list[dict[str, str]]]:
            grp = current_group if current_group is not None else _find_chat_messages_group(doc)
            comp_val = _get_composer_value(composer)
            busy = _is_composer_generating(composer) or _has_active_status_bar(grp)
            msgs = _read_messages(grp) if grp is not None else []
            return grp, comp_val, busy, msgs

        try:
            current_group, comp_val, busy, msgs = _run_with_timeout(
                "verify-send",
                _check,
                STEP_TIMEOUT_POLL_READ,
            )
        except Exception:
            time.sleep(SEND_VERIFY_POLL_SECONDS)
            continue

        composer_cleared = not comp_val.strip()
        count_increased = len(msgs) > before_count
        user_matched = False
        for m in reversed(msgs[-6:]):
            if m["role"] == "user" and norm_probe in _normalize_ws(m["text"]):
                user_matched = True
                break

        if composer_cleared and (user_matched or busy or count_increased):
            reasons = []
            if user_matched:
                reasons.append("user-msg")
            if busy:
                reasons.append("busy")
            if count_increased:
                reasons.append("count+")
            return True, "+".join(reasons), current_group

        time.sleep(SEND_VERIFY_POLL_SECONDS)

    return False, "timeout", current_group


def _submit_and_verify(
    doc: Any,
    composer: Any,
    chat_group: Any | None,
    send_keys: Any,
    pyperclip: Any,
    previous_clipboard: str | None,
    before_count: int,
    prompt_text: str,
) -> tuple[float, float, Any | None]:
    """Submit pasted prompt and verify send (1 Enter retry). Raises MessageNotSentError on failure."""
    t_send = time.monotonic()
    method = _run_with_timeout(
        "send-click",
        lambda: _trigger_send_once(composer, send_keys, prefer_enter=False),
        STEP_TIMEOUT_SEND,
    )
    send_ms = (time.monotonic() - t_send) * 1000

    # Schedule clipboard restore after send attempt starts so we don't clobber anything mid-paste.
    if previous_clipboard is not None:
        def _restore() -> None:
            time.sleep(CLIPBOARD_RESTORE_DELAY_SECONDS)
            try:
                pyperclip.copy(previous_clipboard)
            except Exception:
                pass

        threading.Thread(target=_restore, daemon=True).start()

    t_verify = time.monotonic()
    verified, reason, current_group = _verify_submission_window(
        doc=doc,
        composer=composer,
        chat_group=chat_group,
        before_count=before_count,
        prompt_text=prompt_text,
        timeout_seconds=SEND_VERIFY_TIMEOUT_SECONDS,
    )
    if verified:
        verify_ms = (time.monotonic() - t_verify) * 1000
        log("INFO", f"Stage send={send_ms:.0f}ms ({method}) send-verify={verify_ms:.0f}ms verified=True reason={reason}")
        return send_ms, verify_ms, current_group

    # Retry once with Enter only if composer still holds the prompt text.
    comp_val = _get_composer_value(composer)
    if _composer_contains_prompt(comp_val, prompt_text):
        log("WARN", "Send not verified; retrying once via Enter")
        _run_with_timeout(
            "send-retry-enter",
            lambda: _trigger_send_once(composer, send_keys, prefer_enter=True),
            STEP_TIMEOUT_SEND,
        )
        verified, reason, current_group = _verify_submission_window(
            doc=doc,
            composer=composer,
            chat_group=current_group,
            before_count=before_count,
            prompt_text=prompt_text,
            timeout_seconds=SEND_VERIFY_TIMEOUT_SECONDS,
        )
        if verified:
            verify_ms = (time.monotonic() - t_verify) * 1000
            log("INFO", f"Stage send={send_ms:.0f}ms ({method}->enter) send-verify={verify_ms:.0f}ms verified=True reason={reason}")
            return send_ms, verify_ms, current_group

    verify_ms = (time.monotonic() - t_verify) * 1000
    log("ERROR", f"Stage send={send_ms:.0f}ms send-verify={verify_ms:.0f}ms verified=False reason={reason}")
    raise MessageNotSentError("Message did not send")


def _extract_new_assistant_reply(
    before_messages: list[dict[str, str]],
    after_messages: list[dict[str, str]],
) -> str:
    before_assistant = [m["text"] for m in before_messages if m["role"] == "assistant"]
    after_assistant = [m["text"] for m in after_messages if m["role"] == "assistant"]

    if len(after_assistant) > len(before_assistant):
        new_parts = after_assistant[len(before_assistant):]
        return "\n\n".join(p for p in new_parts if p.strip()).strip()

    if after_assistant and before_assistant:
        last_old = before_assistant[-1]
        if last_old in after_assistant:
            idx = len(after_assistant) - 1 - after_assistant[::-1].index(last_old)
            new_parts = after_assistant[idx + 1:]
            if new_parts:
                return "\n\n".join(p for p in new_parts if p.strip()).strip()
        elif after_assistant[-1] != last_old:
            return after_assistant[-1].strip()
    elif after_assistant and not before_assistant:
        return "\n\n".join(p for p in after_assistant if p.strip()).strip()

    return ""


ALLOW_ONCE_PRIORITY = (
    "allow for this task",
    "allow once",
    "approve once",
    "allow",
    "approve",
)
ALLOW_ONCE_LABELS = set(ALLOW_ONCE_PRIORITY)
DENY_LABELS = {"deny", "reject", "decline", "don't allow", "do not allow"}
FORBIDDEN_APPROVAL_WORDS = ("always", "remember", "forever", "session")
_LAST_INCOMPLETE_APPROVAL_LOG = 0.0


def _allow_priority(label: str) -> int:
    norm = _normalize_ws(label).lower()
    if norm in ALLOW_ONCE_PRIORITY:
        return ALLOW_ONCE_PRIORITY.index(norm)
    return len(ALLOW_ONCE_PRIORITY)


def _is_allow_once_label(label: str) -> bool:
    norm = _normalize_ws(label).lower()
    if not norm or any(w in norm for w in FORBIDDEN_APPROVAL_WORDS):
        return False
    return norm in ALLOW_ONCE_LABELS


def _is_deny_label(label: str) -> bool:
    norm = _normalize_ws(label).lower()
    if not norm or any(w in norm for w in FORBIDDEN_APPROVAL_WORDS):
        return False
    return norm in DENY_LABELS


def _extract_card_text(container: Any, skip_labels: set[str]) -> str:
    parts: list[str] = []
    seen: set[str] = set()
    try:
        for t in container.descendants(control_type="Text"):
            val = _normalize_ws(t.element_info.name or "")
            if not val or val.lower() in skip_labels or val in seen:
                continue
            seen.add(val)
            parts.append(val)
    except Exception:
        pass
    joined = " ".join(parts).strip()
    if len(joined) > APPROVAL_CARD_MAX_CHARS:
        return joined[: APPROVAL_CARD_MAX_CHARS - 3].rstrip() + "..."
    return joined


def _scan_approval_card(root: Any, log_incomplete: bool = True) -> dict[str, Any] | None:
    """Scan whole Muse document/window for a safe Allow + Deny approval card.

    Matches 'Allow for this task' (preferred), 'Allow once', 'Approve once', 'Allow', 'Approve'
    paired with Deny/Reject/Decline. NEVER selects 'Always allow' or remember options.
    Does not click anything.
    """
    global _LAST_INCOMPLETE_APPROVAL_LOG
    allow_btns: list[tuple[int, str, Any]] = []
    deny_btns: list[tuple[str, Any]] = []
    try:
        buttons = root.descendants(control_type="Button")
    except Exception:
        return None

    for btn in buttons:
        try:
            ei = btn.element_info
            if not getattr(ei, "enabled", True):
                continue
            label = _normalize_ws(ei.name or "")
            if not label:
                continue
            r = _safe_rect(btn)
            # Only skip the far-left icon rail (left < 100) and top titlebar chrome.
            if r is not None and r.left < 100:
                continue
            if _is_allow_once_label(label):
                allow_btns.append((_allow_priority(label), label, btn))
            elif _is_deny_label(label):
                deny_btns.append((label, btn))
        except Exception:
            continue

    if not deny_btns:
        return None

    # Sort allow buttons so 'Allow for this task' is preferred over generic 'Allow'.
    allow_btns.sort(key=lambda item: item[0])

    # Find an allow + deny pair sharing a nearby ancestor container (within 6 hops).
    for _prio, allow_label, allow_btn in allow_btns:
        anc = allow_btn
        for _ in range(6):
            try:
                anc = anc.parent()
            except Exception:
                anc = None
            if anc is None:
                break
            try:
                anc_btns = anc.descendants(control_type="Button")
                anc_rids = {
                    str(tuple(b.element_info.runtime_id))
                    for b in anc_btns
                    if b.element_info.runtime_id is not None
                }
            except Exception:
                continue
            for deny_label, deny_btn in deny_btns:
                try:
                    deny_rid = str(tuple(deny_btn.element_info.runtime_id))
                except Exception:
                    continue
                if deny_rid in anc_rids:
                    skip = {allow_label.lower(), deny_label.lower()}
                    for b in anc_btns:
                        try:
                            bname = _normalize_ws(b.element_info.name or "").lower()
                            if bname:
                                skip.add(bname)
                        except Exception:
                            pass
                    card_text = _extract_card_text(anc, skip) or "Approval requested in Muse"
                    return {
                        "text": card_text,
                        "card_hash": _text_hash(card_text),
                        "allow_label": allow_label,
                        "deny_label": deny_label,
                        "allow_btn": allow_btn,
                        "deny_btn": deny_btn,
                        "container": anc,
                    }

    # Throttled diagnostic log when Deny is visible without a matching safe Allow pair.
    if log_incomplete and (time.monotonic() - _LAST_INCOMPLETE_APPROVAL_LOG) >= 10.0:
        _LAST_INCOMPLETE_APPROVAL_LOG = time.monotonic()
        nearby_labels: list[str] = []
        for _dlabel, dbtn in deny_btns[:2]:
            anc = dbtn
            for _ in range(3):
                try:
                    anc = anc.parent()
                    if anc is None:
                        break
                    for b in anc.descendants(control_type="Button"):
                        bn = _normalize_ws(b.element_info.name or "")
                        if bn and bn not in nearby_labels:
                            nearby_labels.append(bn)
                except Exception:
                    break
        log(
            "WARN",
            f"Candidate Deny button found ({[d[0] for d in deny_btns]}) without safe Allow pair; "
            f"nearby buttons={nearby_labels[:12]}",
        )
    return None


def _handle_pending_approval(
    doc: Any,
    card: dict[str, Any],
    relay_url: str,
    relay_token: str,
    job_id: str,
) -> str:
    """Post approval card to relay, poll decision every 500ms up to 120s, click fresh match."""
    card_hash = card["card_hash"]
    t0 = time.monotonic()
    try:
        post_approval(relay_url, relay_token, job_id, card["text"], card_hash)
        log("INFO", f"Posted approval request job={job_id} hash={card_hash} ({len(card['text'])} chars)")
    except Exception as exc:
        log_exception(f"Failed to post approval for job {job_id}", exc)
        return "post-failed"

    deadline = t0 + APPROVAL_DECISION_TIMEOUT_SECONDS
    while time.monotonic() < deadline:
        try:
            decision = get_decision(relay_url, relay_token, job_id)
        except Exception as exc:
            log("WARN", f"Decision poll error job={job_id}: {exc}")
            time.sleep(APPROVAL_DECISION_POLL_SECONDS)
            continue

        if decision in ("approve", "deny"):
            log("INFO", f"Decision received job={job_id} decision={decision} after {(time.monotonic() - t0):.2f}s")
            # Re-scan fresh elements right before clicking and verify exact card hash.
            fresh = _run_with_timeout(
                "rescan-approval",
                lambda: _scan_approval_card(doc),
                STEP_TIMEOUT_POLL_READ,
            )
            if fresh is None:
                log("WARN", f"Approval card disappeared before clicking (job={job_id}, hash={card_hash})")
                return "card-gone"
            if fresh["card_hash"] != card_hash:
                log("WARN", f"Approval card hash changed ({card_hash} != {fresh['card_hash']}); refusing to click")
                return "hash-mismatch"

            target_btn = fresh["allow_btn"] if decision == "approve" else fresh["deny_btn"]
            target_label = fresh["allow_label"] if decision == "approve" else fresh["deny_label"]
            if decision == "approve" and not _is_allow_once_label(target_label):
                log("ERROR", f"Refusing unsafe allow button label: {target_label!r}")
                return "unsafe-label"
            if decision == "deny" and not _is_deny_label(target_label):
                log("ERROR", f"Refusing unsafe deny button label: {target_label!r}")
                return "unsafe-label"

            log("INFO", f"Clicking approval button {target_label!r} (decision={decision}, hash={card_hash})")
            _run_with_timeout("click-approval", lambda: _click_button_fast(target_btn), STEP_TIMEOUT_SWITCH)

            # Verify card disappeared (up to 3s).
            gone_deadline = time.monotonic() + 3.0
            while time.monotonic() < gone_deadline:
                check = _scan_approval_card(doc)
                if check is None or check["card_hash"] != card_hash:
                    log("INFO", f"Approval card cleared after {decision} (total={(time.monotonic() - t0):.2f}s)")
                    return f"clicked-{decision}"
                time.sleep(0.2)
            log("WARN", f"Approval button clicked ({decision}) but card still visible after 3s")
            return f"clicked-{decision}-unverified"

        # Stop waiting if user already clicked it directly on laptop/phone.
        still_there = _run_with_timeout(
            "check-approval-gone",
            lambda: _scan_approval_card(doc),
            STEP_TIMEOUT_POLL_READ,
        )
        if still_there is None or still_there["card_hash"] != card_hash:
            log("INFO", f"Approval card resolved externally (job={job_id}, hash={card_hash})")
            return "resolved-externally"

        time.sleep(APPROVAL_DECISION_POLL_SECONDS)

    log("WARN", f"Approval decision timed out after {APPROVAL_DECISION_TIMEOUT_SECONDS:.0f}s (job={job_id}); did NOT click anything")
    return "timeout"


def _wait_for_reply(
    doc: Any,
    composer: Any,
    chat_group: Any | None,
    before_messages: list[dict[str, str]],
    before_assistant_count: int,
    before_last_hash: str,
    submission_verified: bool,
    timeout_seconds: float = REPLY_TIMEOUT_SECONDS,
    relay_url: str | None = None,
    relay_token: str | None = None,
    job_id: str | None = None,
) -> tuple[str, float, float]:
    """Poll every 300ms for a verified NEW reply (count > baseline or hash != baseline)."""
    if not submission_verified:
        raise MessageNotSentError("Message did not send")

    started = time.monotonic()
    deadline = started + timeout_seconds

    last_candidate = ""
    last_candidate_hash = ""
    stable_reads = 0
    first_candidate_ms = -1.0
    current_group = chat_group
    next_progress_log = started + 10.0
    next_approval_scan = started
    handled_approval_hashes: set[str] = set()

    while time.monotonic() < deadline:
        do_approval_scan = bool(relay_url and relay_token and job_id and time.monotonic() >= next_approval_scan)
        if do_approval_scan:
            next_approval_scan = time.monotonic() + 1.0

        def _poll_once() -> tuple[Any | None, list[dict[str, str]], bool, dict[str, Any] | None]:
            grp = current_group if current_group is not None else _find_chat_messages_group(doc)
            msgs = _read_messages(grp) if grp is not None else []
            busy = _is_composer_generating(composer) or _has_active_status_bar(grp)
            card = _scan_approval_card(doc) if do_approval_scan else None
            return grp, msgs, busy, card

        try:
            current_group, current_messages, generating, approval_card = _run_with_timeout(
                "poll-reply",
                _poll_once,
                STEP_TIMEOUT_POLL_READ,
            )
        except Exception as exc:
            log("WARN", f"Poll read failed ({exc}); re-finding chat container")
            current_group = None
            time.sleep(REPLY_POLL_SECONDS)
            continue

        if (
            approval_card is not None
            and relay_url
            and relay_token
            and job_id
            and approval_card["card_hash"] not in handled_approval_hashes
        ):
            handled_approval_hashes.add(approval_card["card_hash"])
            outcome = _handle_pending_approval(doc, approval_card, relay_url, relay_token, job_id)
            log("INFO", f"Approval handling finished: outcome={outcome}")
            # Extend deadline if approval wait took time so reply still gets room.
            deadline = max(deadline, time.monotonic() + 30.0)
            continue

        after_assistant_count = sum(1 for m in current_messages if m["role"] == "assistant")
        candidate = _extract_new_assistant_reply(before_messages, current_messages)
        if candidate:
            cand_hash = _text_hash(candidate)
            # Strict old-reply guard: never return text identical to baseline last assistant reply.
            if cand_hash == before_last_hash:
                candidate = ""
            elif after_assistant_count <= before_assistant_count and cand_hash == before_last_hash:
                candidate = ""

        if candidate:
            cand_hash = _text_hash(candidate)
            if first_candidate_ms < 0:
                first_candidate_ms = (time.monotonic() - started) * 1000
                log(
                    "INFO",
                    f"Stage first-token-candidate={first_candidate_ms:.0f}ms "
                    f"({len(candidate)} chars, hash={cand_hash}, busy={generating}, "
                    f"assistant={after_assistant_count}/{before_assistant_count})",
                )
            if cand_hash == last_candidate_hash:
                stable_reads += 1
            else:
                last_candidate = candidate
                last_candidate_hash = cand_hash
                stable_reads = 1

            needed = REPLY_STABLE_BUSY_READS if generating else REPLY_STABLE_READS
            if stable_reads >= needed:
                stable_ms = (time.monotonic() - started) * 1000
                log(
                    "INFO",
                    f"Stage stable={stable_ms:.0f}ms ({len(candidate)} chars, "
                    f"hash={cand_hash}, busy={generating}, reads={stable_reads})",
                )
                return candidate, first_candidate_ms, stable_ms

        now = time.monotonic()
        if now >= next_progress_log:
            log(
                "INFO",
                f"Still waiting ({now - started:.1f}s elapsed, msgs={len(current_messages)}, "
                f"assistant={after_assistant_count}/{before_assistant_count}, busy={generating}, candidate={bool(last_candidate)})",
            )
            next_progress_log = now + 10.0

        time.sleep(REPLY_POLL_SECONDS)

    if last_candidate and last_candidate_hash != before_last_hash:
        stable_ms = (time.monotonic() - started) * 1000
        log("WARN", f"Reply timeout reached; returning last candidate ({len(last_candidate)} chars, hash={last_candidate_hash})")
        return last_candidate, first_candidate_ms, stable_ms
    raise ReplyTimeoutError(f"Timed out waiting for Muse reply after {timeout_seconds:.0f}s.")


def _format_watch_prompt(text: str) -> str:
    """Prefix watch prompts sent to Muse main chat with 'Smartwatch: '."""
    cleaned = text.strip()
    if not cleaned:
        return ""
    if cleaned.startswith(WATCH_PROMPT_PREFIX):
        return cleaned
    return f"{WATCH_PROMPT_PREFIX}{cleaned}"


def ask_muse_with_context(
    text: str,
    timeout_seconds: float = REPLY_TIMEOUT_SECONDS,
    relay_url: str | None = None,
    relay_token: str | None = None,
    job_id: str | None = None,
) -> tuple[str, Any | None, str | None]:
    """Send prefixed prompt into Muse main chat with full load/paste/send/old-reply verification."""
    raw_prompt = text.strip()
    if not raw_prompt:
        raise EmptyReplyError("Prompt text is empty.")
    prompt_text = _format_watch_prompt(raw_prompt)
    log("INFO", f"Formatted prompt with prefix ({len(prompt_text)} chars)")

    Desktop, send_keys, pyperclip = _import_uia()
    desktop = Desktop(backend="uia")

    try:
        win, doc, composer, _chat_group, _kind = _SURFACE_CACHE.resolve(desktop)
    except Exception as exc:
        log("WARN", f"Cached surface failed ({exc}); refreshing UIA scan")
        _SURFACE_CACHE.clear()
        win, doc, composer, _chat_group, _kind = _SURFACE_CACHE.resolve(desktop, force_refresh=True)

    _run_with_timeout("foreground", lambda: _bring_window_to_foreground(win), STEP_TIMEOUT_FOCUS)

    old_composer = composer
    composer, chat_group, previous_chat, switch_ms = _switch_to_main_chat(doc, win=win, desktop=desktop)
    _wait_for_composer_clear(composer)

    # 1. Wait until main chat messages are loaded and stable (never baseline 0).
    chat_group, before_messages, before_last_hash, before_assistant_count, baseline_ms = (
        _wait_for_messages_loaded(doc, chat_group, timeout_seconds=BASELINE_LOAD_TIMEOUT_SECONDS)
    )

    # 1b. Force fresh re-resolve of surface/composer/chat after switch & baseline load.
    _SURFACE_CACHE.clear()
    win, doc, composer, chat_group, _kind = _SURFACE_CACHE.resolve(desktop, force_refresh=True)
    _log_composer_transition("post-baseline", old_composer, composer)
    if _get_composer_label(composer) != MAIN_CHAT_COMPOSER_LABEL:
        raise MainChatSwitchError("Could not switch to main chat")

    # 2. Paste and verify text actually landed in fresh composer (3 retries + send_keys fallback).
    paste_ms, previous_clipboard, win, doc, composer = _run_with_timeout(
        "paste-verify",
        lambda: _paste_and_verify(win, composer, send_keys, pyperclip, prompt_text, desktop=desktop),
        STEP_TIMEOUT_FOCUS + STEP_TIMEOUT_SEND + 10.0,
    )

    # 3. Submit and verify message left composer & appeared/started generating (1 Enter retry).
    send_ms, send_verify_ms, chat_group = _submit_and_verify(
        doc=doc,
        composer=composer,
        chat_group=chat_group,
        send_keys=send_keys,
        pyperclip=pyperclip,
        previous_clipboard=previous_clipboard,
        before_count=len(before_messages),
        prompt_text=prompt_text,
    )

    log(
        "INFO",
        f"Stage switch={switch_ms:.0f}ms baseline={baseline_ms:.0f}ms "
        f"paste={paste_ms:.0f}ms send={send_ms:.0f}ms send-verify={send_verify_ms:.0f}ms "
        f"(before_msgs={len(before_messages)}, assistant={before_assistant_count}, hash={before_last_hash or 'none'})",
    )

    # 4. Wait only for a genuinely new assistant reply (and relay approval cards if any).
    reply, _first_ms, _stable_ms = _wait_for_reply(
        doc=doc,
        composer=composer,
        chat_group=chat_group,
        before_messages=before_messages,
        before_assistant_count=before_assistant_count,
        before_last_hash=before_last_hash,
        submission_verified=True,
        timeout_seconds=timeout_seconds,
        relay_url=relay_url,
        relay_token=relay_token,
        job_id=job_id,
    )
    if not reply.strip():
        raise EmptyReplyError("Muse finished without returning a new reply.")
    return reply, doc, previous_chat


def ask_muse(text: str, timeout_seconds: float = REPLY_TIMEOUT_SECONDS) -> str:
    """Send prompt to Muse main chat, switch back to previous chat, and return reply text."""
    reply, doc, previous_chat = ask_muse_with_context(text, timeout_seconds=timeout_seconds)
    if doc is not None and previous_chat:
        _switch_back_to_chat(doc, previous_chat)
    return reply


def paste_test_muse() -> int:
    """Switch to Main chat, paste a harmless marker, verify len>0, clear WITHOUT sending, switch back."""
    t0 = time.monotonic()
    marker = "__trex3_paste_test__"
    Desktop, send_keys, pyperclip = _import_uia()
    desktop = Desktop(backend="uia")

    win, doc, old_composer, _chat_group, kind = _SURFACE_CACHE.resolve(desktop, force_refresh=True)
    _run_with_timeout("foreground", lambda: _bring_window_to_foreground(win), STEP_TIMEOUT_FOCUS)

    composer, chat_group, previous_chat, switch_ms = _switch_to_main_chat(doc, win=win, desktop=desktop)
    _wait_for_composer_clear(composer)
    chat_group, before_messages, _last_hash, _asst_count, baseline_ms = (
        _wait_for_messages_loaded(doc, chat_group, timeout_seconds=BASELINE_LOAD_TIMEOUT_SECONDS)
    )

    # Force fresh re-resolve after switch + baseline.
    _SURFACE_CACHE.clear()
    win, doc, composer, chat_group, kind = _SURFACE_CACHE.resolve(desktop, force_refresh=True)
    _log_composer_transition("paste-test-fresh", old_composer, composer)
    if _get_composer_label(composer) != MAIN_CHAT_COMPOSER_LABEL:
        raise MainChatSwitchError("Could not switch to main chat")

    paste_ms, previous_clipboard, win, doc, composer = _run_with_timeout(
        "paste-test",
        lambda: _paste_and_verify(win, composer, send_keys, pyperclip, marker, desktop=desktop),
        STEP_TIMEOUT_FOCUS + STEP_TIMEOUT_SEND + 10.0,
    )
    val_after_paste = _get_composer_value(composer)

    # Clear marker WITHOUT sending.
    try:
        _bring_window_to_foreground(win)
        _click_composer_center(composer)
        time.sleep(0.05)
        send_keys("^a")
        time.sleep(0.05)
        send_keys("{BACKSPACE}")
        time.sleep(0.1)
        cleared_ok = not _get_composer_value(composer).strip()
        if not cleared_ok:
            try:
                composer.iface_value.SetValue("")
                time.sleep(0.08)
                cleared_ok = not _get_composer_value(composer).strip()
            except Exception:
                pass
    finally:
        if previous_clipboard is not None:
            try:
                pyperclip.copy(previous_clipboard)
            except Exception:
                pass

    switch_back_ms = _switch_back_to_chat(doc, previous_chat) if previous_chat else 0.0
    total_ms = (time.monotonic() - t0) * 1000
    log(
        "INFO",
        f"Paste test OK (nothing sent): kind={kind} previous={previous_chat!r} "
        f"pasted_len={len(val_after_paste)} cleared={cleared_ok} "
        f"switch={switch_ms:.0f}ms baseline={baseline_ms:.0f}ms paste={paste_ms:.0f}ms "
        f"switch_back={switch_back_ms:.0f}ms total={total_ms:.0f}ms",
    )
    return 0 if cleared_ok else 1


def approval_test_muse() -> int:
    """Scan Muse UIA for an approval card WITHOUT clicking or sending anything."""
    t0 = time.monotonic()
    Desktop, _send_keys, _pyperclip = _import_uia()
    desktop = Desktop(backend="uia")
    win, doc, _composer, _chat_group, kind = _SURFACE_CACHE.resolve(desktop, force_refresh=True)
    card = _run_with_timeout("scan-approval", lambda: _scan_approval_card(doc), STEP_TIMEOUT_POLL_READ)
    elapsed_ms = (time.monotonic() - t0) * 1000
    log("INFO", f"Approval scan OK (nothing clicked) in {elapsed_ms:.0f}ms (kind={kind}, pid={win.element_info.process_id})")
    if card is None:
        log("INFO", "  No approval card currently visible.")
        return 0
    log("INFO", f"  FOUND card hash={card['card_hash']}")
    log("INFO", f"  Text: {card['text']!r}")
    log("INFO", f"  Allow button: {card['allow_label']!r}")
    log("INFO", f"  Deny button: {card['deny_label']!r}")
    return 0


def switch_test_muse() -> int:
    """Test switching to Main chat, verifying composer == 'Message', and switching back."""
    t0 = time.monotonic()
    Desktop, _send_keys, _pyperclip = _import_uia()
    desktop = Desktop(backend="uia")
    win, doc, _composer, _chat_group, kind = _SURFACE_CACHE.resolve(desktop, force_refresh=True)
    _run_with_timeout("foreground", lambda: _bring_window_to_foreground(win), STEP_TIMEOUT_FOCUS)

    composer, _chat_group, previous_chat, switch_ms = _switch_to_main_chat(doc, win=win, desktop=desktop)
    verified_label = _get_composer_label(composer)
    switch_back_ms = _switch_back_to_chat(doc, previous_chat) if previous_chat else 0.0
    total_ms = (time.monotonic() - t0) * 1000

    log(
        "INFO",
        f"Switch test OK (nothing sent): kind={kind} previous={previous_chat!r} "
        f"verified_label={verified_label!r} switch={switch_ms:.0f}ms "
        f"switch_back={switch_back_ms:.0f}ms total={total_ms:.0f}ms",
    )
    return 0


def inspect_muse(output_path: Path = DEFAULT_INSPECT_OUT) -> int:
    """Dump candidate window titles, Chrome tabs, and Muse UIA controls without sending anything."""
    Desktop, _send_keys, _pyperclip = _import_uia()
    desktop = Desktop(backend="uia")
    lines: list[str] = []
    lines.append("=== TOP-LEVEL WINDOWS (WIN32) ===")
    for row in _enum_top_level_windows():
        lines.append(
            f"hwnd={row['hwnd']} pid={row['pid']} proc={row['process']!r} "
            f"class={row['class']!r} visible={row['visible']} minimized={row['minimized']} "
            f"rect={row['rect']} title={row['title']!r}"
        )

    lines.append("")
    lines.append("=== CHROME TABS ===")
    chrome_tab_count = 0
    for win in desktop.windows():
        try:
            if "chrome" in (win.element_info.name or "").lower():
                for tab in win.descendants(control_type="TabItem"):
                    lines.append(f"  TAB: {tab.element_info.name!r}")
                    chrome_tab_count += 1
        except Exception:
            continue
    if chrome_tab_count == 0:
        lines.append("  (none)")

    lines.append("")
    surface_summary = "NOT FOUND"
    composer_summary = "NOT FOUND"
    chat_count = 0
    generating = False

    try:
        win, doc, surface_kind = _run_with_timeout(
            "find-surface",
            lambda: _find_muse_surface(desktop),
            STEP_TIMEOUT_SURFACE,
        )
        surface_summary = (
            f"{surface_kind}: title={win.element_info.name!r} "
            f"class={win.element_info.class_name!r} pid={win.element_info.process_id} "
            f"doc={doc.element_info.name!r} rect={_rect_str(doc)}"
        )
        lines.append(f"=== MUSE SURFACE ({surface_kind}) ===")
        lines.append(surface_summary)

        lines.append("")
        lines.append("=== EDIT CONTROLS IN MAIN DOC ===")
        for edit in doc.descendants(control_type="Edit"):
            ei = edit.element_info
            lines.append(
                f"  [Edit] name={ei.name!r} aid={ei.automation_id!r} "
                f"enabled={ei.enabled} rect={_rect_str(edit)}"
            )

        try:
            composer = _find_composer(doc)
            label = _get_composer_label(composer)
            composer_summary = (
                f"name={label!r} enabled={composer.element_info.enabled} "
                f"rect={_rect_str(composer)}"
            )
            generating = _is_composer_generating(composer)
            lines.append("")
            lines.append("=== SELECTED COMPOSER & ACTION BAR ===")
            lines.append(f"  COMPOSER: {composer_summary}")
            bar = composer.parent()
            if bar is not None:
                for ch in bar.children():
                    cei = ch.element_info
                    lines.append(
                        f"  [{cei.control_type}] name={cei.name!r} "
                        f"enabled={cei.enabled} rect={_rect_str(ch)}"
                    )
        except ComposerNotFoundError as exc:
            composer_summary = f"ERROR: {exc}"
            lines.append(f"  COMPOSER ERROR: {exc}")

        chat_group = _find_chat_messages_group(doc)
        lines.append("")
        lines.append("=== CHAT MESSAGES SUMMARY ===")
        if chat_group is None:
            lines.append("  'Chat messages' group not found.")
        else:
            messages = _read_messages(chat_group)
            chat_count = len(messages)
            lines.append(f"  Total parsed messages: {chat_count}")
            lines.append(f"  StatusBar active: {_has_active_status_bar(chat_group)}")
            lines.append("  Last 5 messages:")
            for msg in messages[-5:]:
                preview = msg["text"].replace("\n", " ")[:140]
                lines.append(f"    [{msg['role']}] {preview!r}")
    except MuseAutomationError as exc:
        surface_summary = f"ERROR: {exc}"
        lines.append(f"=== MUSE SURFACE ===\n{exc}")

    output_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    log("INFO", f"Inspect dump written to: {output_path}")
    log("INFO", f"Surface: {surface_summary}")
    log("INFO", f"Composer: {composer_summary}")
    log("INFO", f"Parsed chat messages: {chat_count} | Stop active: {generating}")
    return 0 if surface_summary != "NOT FOUND" and not surface_summary.startswith("ERROR") else 1


def dry_run_muse() -> int:
    """Locate the Muse window, composer, main-chat button, and chat container without sending."""
    t0 = time.monotonic()
    Desktop, _send_keys, _pyperclip = _import_uia()
    desktop = Desktop(backend="uia")
    win, doc, composer, chat_group, surface_kind = _SURFACE_CACHE.resolve(desktop, force_refresh=True)
    composer_label = _get_composer_label(composer)
    main_btn = _SURFACE_CACHE.get_main_chat_button(doc)
    messages = _run_with_timeout(
        "read-messages",
        lambda: _read_messages(chat_group),
        STEP_TIMEOUT_POLL_READ,
    )
    last_assistant = next(
        (m["text"] for m in reversed(messages) if m["role"] == "assistant"),
        "",
    )
    generating = _is_composer_generating(composer)
    elapsed_ms = (time.monotonic() - t0) * 1000

    log("INFO", f"Dry run OK (nothing sent) in {elapsed_ms:.0f}ms")
    log("INFO", f"  Surface: {surface_kind} (pid={win.element_info.process_id}, title={win.element_info.name!r})")
    log("INFO", f"  Main doc: {doc.element_info.name!r} {_rect_str(doc)}")
    log("INFO", f"  Composer: {composer_label!r} is_main={composer_label == MAIN_CHAT_COMPOSER_LABEL} {_rect_str(composer)}")
    log("INFO", f"  Main chat button: {'found' if main_btn is not None else 'NOT FOUND'}")
    log("INFO", f"  Generating ('Stop' visible): {generating}")
    log("INFO", f"  Chat messages found: {len(messages)}")
    if last_assistant:
        log("INFO", f"  Last assistant preview: {last_assistant.replace(chr(10), ' ')[:120]!r}")
    return 0


def _relay_headers(relay_token: str, content_type: str | None = None) -> dict[str, str]:
    """Build standard relay headers (explicit User-Agent avoids Cloudflare Python-urllib 403)."""
    headers = {
        "Authorization": f"Bearer {relay_token}",
        "Accept": "application/json",
        "User-Agent": USER_AGENT,
    }
    if content_type:
        headers["Content-Type"] = content_type
    return headers


def fetch_next_prompt(relay_url: str, relay_token: str) -> dict[str, str] | None:
    """Long-poll GET /prompt/next?wait=25 and return job dict or None on 204."""
    req = urllib.request.Request(
        url=f"{relay_url}/prompt/next?wait={LONG_POLL_WAIT_SECONDS}",
        headers=_relay_headers(relay_token),
        method="GET",
    )
    with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT_SECONDS) as resp:
        if resp.status == 204:
            return None
        body = resp.read().decode("utf-8")
        data = json.loads(body)
        if not isinstance(data, dict) or "id" not in data or "text" not in data:
            raise ValueError(f"Unexpected /prompt/next payload: {body!r}")
        return {"id": str(data["id"]), "text": str(data["text"])}


def post_approval(relay_url: str, relay_token: str, job_id: str, text: str, card_hash: str) -> None:
    """Send POST /approval for a detected Muse approval card."""
    payload = json.dumps(
        {"id": job_id, "text": text, "options": ["approve", "deny"], "cardHash": card_hash}
    ).encode("utf-8")
    req = urllib.request.Request(
        url=f"{relay_url}/approval",
        data=payload,
        headers=_relay_headers(relay_token, content_type="application/json"),
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=REPLY_POST_TIMEOUT_SECONDS) as resp:
        resp.read()


def get_decision(relay_url: str, relay_token: str, job_id: str) -> str | None:
    """Poll GET /decision?id=... and return 'approve', 'deny', or None."""
    req = urllib.request.Request(
        url=f"{relay_url}/decision?id={urllib.parse.quote(job_id)}",
        headers=_relay_headers(relay_token),
        method="GET",
    )
    with urllib.request.urlopen(req, timeout=REPLY_POST_TIMEOUT_SECONDS) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        decision = data.get("decision")
        if decision in ("approve", "deny"):
            return decision
        return None


def post_reply(relay_url: str, relay_token: str, job_id: str, text: str) -> None:
    """Send POST /reply with the job ID and reply text."""
    payload = json.dumps({"id": job_id, "text": text}).encode("utf-8")
    req = urllib.request.Request(
        url=f"{relay_url}/reply",
        data=payload,
        headers=_relay_headers(relay_token, content_type="application/json"),
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=REPLY_POST_TIMEOUT_SECONDS) as resp:
        resp.read()


def handle_prompt(text: str, echo: bool) -> str:
    """Dispatch a prompt to echo mode or ask_muse(), returning errors as text."""
    if echo:
        return f"echo: {text}"
    try:
        return ask_muse(text)
    except Exception as exc:  # noqa: BLE001 - report connector errors back through relay
        log_exception("handle_prompt failed", exc)
        return f"error: {type(exc).__name__}: {exc}"


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Long-poll the cloud relay and forward prompts to Muse main chat via UIA."
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--echo",
        action="store_true",
        help="Reply with 'echo: <text>' instead of calling ask_muse().",
    )
    mode.add_argument(
        "--inspect",
        action="store_true",
        help="Dump candidate windows and Muse UIA controls to a local file without sending anything.",
    )
    mode.add_argument(
        "--dry-run",
        action="store_true",
        help="Locate the Muse window, composer, and main-chat button without sending anything.",
    )
    mode.add_argument(
        "--switch-test",
        action="store_true",
        help="Switch to Main chat, verify composer label == 'Message', switch back, send nothing.",
    )
    mode.add_argument(
        "--paste-test",
        action="store_true",
        help="Switch to Main chat, paste harmless marker, verify, clear WITHOUT sending, switch back.",
    )
    mode.add_argument(
        "--approval-test",
        action="store_true",
        help="Scan Muse UIA for an approval card without clicking or sending anything.",
    )
    mode.add_argument(
        "--ask",
        metavar="TEXT",
        help="Send a single prompt directly to Muse and print the reply.",
    )
    parser.add_argument(
        "--inspect-out",
        type=Path,
        default=DEFAULT_INSPECT_OUT,
        help=f"Output file path for --inspect (default: {DEFAULT_INSPECT_OUT.name}).",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    _configure_unbuffered_stdout()
    args = parse_args(argv)

    if args.inspect:
        try:
            return inspect_muse(output_path=args.inspect_out)
        except MuseAutomationError as exc:
            log_exception("--inspect failed", exc)
            return 1

    if args.dry_run:
        try:
            return dry_run_muse()
        except MuseAutomationError as exc:
            log_exception("--dry-run failed", exc)
            return 1

    if args.switch_test:
        try:
            return switch_test_muse()
        except MuseAutomationError as exc:
            log_exception("--switch-test failed", exc)
            return 1

    if args.paste_test:
        try:
            return paste_test_muse()
        except MuseAutomationError as exc:
            log_exception("--paste-test failed", exc)
            return 1

    if args.approval_test:
        try:
            return approval_test_muse()
        except MuseAutomationError as exc:
            log_exception("--approval-test failed", exc)
            return 1

    if args.ask is not None:
        try:
            reply = ask_muse(args.ask)
            print(reply, flush=True)
            return 0
        except MuseAutomationError as exc:
            log_exception("--ask failed", exc)
            return 1

    try:
        relay_url, relay_token = load_config()
    except ValueError as exc:
        log("ERROR", str(exc))
        return 1

    mode_label = "echo" if args.echo else "muse-uia"
    log(
        "INFO",
        f"Connector started: host={_safe_relay_host(relay_url)} "
        f"mode={mode_label} long_poll_wait={LONG_POLL_WAIT_SECONDS}s "
        f"http_timeout={REQUEST_TIMEOUT_SECONDS:.0f}s backoff={RECONNECT_BACKOFF_SECONDS}s",
    )

    try:
        while True:
            t_poll = time.monotonic()
            try:
                job = fetch_next_prompt(relay_url, relay_token)
            except urllib.error.HTTPError as exc:
                log("ERROR", f"Poll HTTP error {exc.code}: {exc.reason}")
                time.sleep(RECONNECT_BACKOFF_SECONDS)
                continue
            except (urllib.error.URLError, TimeoutError, ValueError, json.JSONDecodeError) as exc:
                log("ERROR", f"Poll error: {type(exc).__name__}: {exc}")
                time.sleep(RECONNECT_BACKOFF_SECONDS)
                continue

            if job is None:
                continue

            pickup_ms = (time.monotonic() - t_poll) * 1000
            job_id = job["id"]
            prompt_text = job["text"]
            log("INFO", f"Stage pickup={pickup_ms:.0f}ms job={job_id} ({len(prompt_text)} chars)")

            prev_doc = None
            prev_chat = None
            if args.echo:
                reply_text = f"echo: {prompt_text}"
            else:
                try:
                    reply_text, prev_doc, prev_chat = ask_muse_with_context(
                        prompt_text,
                        relay_url=relay_url,
                        relay_token=relay_token,
                        job_id=job_id,
                    )
                except Exception as exc:  # noqa: BLE001 - report connector errors back through relay
                    log_exception("ask_muse failed", exc)
                    reply_text = f"error: {type(exc).__name__}: {exc}"

            t_post = time.monotonic()
            try:
                post_reply(relay_url, relay_token, job_id, reply_text)
                log("INFO", f"Stage post={(time.monotonic() - t_post) * 1000:.0f}ms job={job_id} ({len(reply_text)} chars)")
            except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError) as exc:
                log_exception(f"Failed to post reply for job {job_id}", exc)

            if prev_doc is not None and prev_chat:
                _switch_back_to_chat(prev_doc, prev_chat)
    except KeyboardInterrupt:
        log("INFO", "Connector stopped by keyboard interrupt.")
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
