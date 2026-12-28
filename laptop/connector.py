"""Laptop connector that polls the cloud relay and replies with Muse output."""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

POLL_INTERVAL_SECONDS = 2.0
REQUEST_TIMEOUT_SECONDS = 15.0
ENV_FILE_PATH = Path(__file__).resolve().parent.parent / ".env"


def load_dotenv(path: Path) -> dict[str, str]:
    """Parse simple KEY=VALUE lines from a .env file without external packages."""
    values: dict[str, str] = {}
    if not path.is_file():
        return values

    for raw_line in path.read_text(encoding="utf-8").splitlines():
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
    """Read RELAY_URL and RELAY_TOKEN from environment or ../.env."""
    file_env = load_dotenv(ENV_FILE_PATH)
    relay_url = (os.environ.get("RELAY_URL") or file_env.get("RELAY_URL") or "").strip().rstrip("/")
    relay_token = (os.environ.get("RELAY_TOKEN") or file_env.get("RELAY_TOKEN") or "").strip()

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


def ask_muse(text: str) -> str:
    """Send a prompt to the Muse main chat and return the new reply text.

    TODO (Stage 1 proof still to implement):
    1. Locate the Muse main chat tab in Chrome (Swayam Mengle profile) and focus its composer.
    2. Paste ``text`` into the composer and submit it.
    3. Wait until Muse finishes generating the reply.
    4. Extract and return only the newly generated reply text.
    """
    raise NotImplementedError(
        "TODO: ask_muse() is not implemented yet. "
        "Paste-into-Muse-main-chat and read-reply proof (Stage 1) is still pending."
    )


def fetch_next_prompt(relay_url: str, relay_token: str) -> dict[str, str] | None:
    """Poll GET /prompt/next and return the job dict or None on 204."""
    req = urllib.request.Request(
        url=f"{relay_url}/prompt/next",
        headers={"Authorization": f"Bearer {relay_token}"},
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


def post_reply(relay_url: str, relay_token: str, job_id: str, text: str) -> None:
    """Send POST /reply with the job ID and reply text."""
    payload = json.dumps({"id": job_id, "text": text}).encode("utf-8")
    req = urllib.request.Request(
        url=f"{relay_url}/reply",
        data=payload,
        headers={
            "Authorization": f"Bearer {relay_token}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT_SECONDS) as resp:
        resp.read()


def handle_prompt(text: str, echo: bool) -> str:
    """Dispatch a prompt to echo mode or ask_muse(), returning errors as text."""
    if echo:
        return f"echo: {text}"
    try:
        return ask_muse(text)
    except Exception as exc:  # noqa: BLE001 - report connector errors back through relay
        return f"error: {type(exc).__name__}: {exc}"


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Poll the cloud relay and forward prompts to Muse (or echo them)."
    )
    parser.add_argument(
        "--echo",
        action="store_true",
        help="Reply with 'echo: <text>' instead of calling ask_muse().",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        relay_url, relay_token = load_config()
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 1

    mode = "echo" if args.echo else "muse (TODO stub)"
    print(f"Connector started: polling {relay_url}/prompt/next every {POLL_INTERVAL_SECONDS:.0f}s [{mode}]")

    try:
        while True:
            try:
                job = fetch_next_prompt(relay_url, relay_token)
            except urllib.error.HTTPError as exc:
                print(f"Poll HTTP error {exc.code}: {exc.reason}", file=sys.stderr)
                time.sleep(POLL_INTERVAL_SECONDS)
                continue
            except (urllib.error.URLError, TimeoutError, ValueError, json.JSONDecodeError) as exc:
                print(f"Poll error: {exc}", file=sys.stderr)
                time.sleep(POLL_INTERVAL_SECONDS)
                continue

            if job is None:
                time.sleep(POLL_INTERVAL_SECONDS)
                continue

            job_id = job["id"]
            prompt_text = job["text"]
            print(f"Picked up job {job_id}")

            reply_text = handle_prompt(prompt_text, echo=args.echo)
            try:
                post_reply(relay_url, relay_token, job_id, reply_text)
                print(f"Posted reply for job {job_id}")
            except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError) as exc:
                print(f"Failed to post reply for job {job_id}: {exc}", file=sys.stderr)

            time.sleep(POLL_INTERVAL_SECONDS)
    except KeyboardInterrupt:
        print("\nConnector stopped.")
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
