# laptop

Windows connector program.

Receives prompts from the relay, pastes them into the Muse main chat in Chrome (Swayam Mengle profile), waits for Muse to finish, extracts only the new reply and returns it to the relay.

Requirements: laptop awake/unlocked, Muse open. Approval prompts cannot be approved by voice; they still need a tap on the phone or laptop.

`connector.py` uses Python stdlib only for now. It reads `RELAY_URL` and `RELAY_TOKEN` from environment variables, falling back to `../.env` (copy `.env.example` to `.env` locally; never commit `.env`). Any future dependencies go into `laptop/.venv` (already created and gitignored).

## Run and check

Syntax check using the repo venv:

```powershell
laptop\.venv\Scripts\python.exe -m py_compile laptop\connector.py
```

Run in echo mode (replies `echo: <text>` to test the relay pipe):

```powershell
$env:RELAY_URL = "http://127.0.0.1:8787"
$env:RELAY_TOKEN = "replace-with-a-long-random-secret"
laptop\.venv\Scripts\python.exe laptop\connector.py --echo
```

Run in default mode (calls the `ask_muse()` TODO stub and posts the error back as the reply so the pipe remains testable until Stage 1 paste-and-read is implemented):

```powershell
laptop\.venv\Scripts\python.exe laptop\connector.py
```
