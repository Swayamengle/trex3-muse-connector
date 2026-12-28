# relay

Tiny cloud relay between the phone Side Service and the laptop connector.

Both sides connect outbound, so the laptop exposes no inbound ports and the phone works on mobile data. Uses Node.js built-ins only (no dependencies, Node >= 18). Every request except `GET /health` requires `Authorization: Bearer <RELAY_TOKEN>`, verified with timing-safe comparison. The token is never committed.

## Environment

- `RELAY_TOKEN` (required): shared secret token.
- `PORT` (optional): listening port (default `8787`).

## Endpoints

- `GET /health` (public) -> `200 { "ok": true }`
- `POST /prompt` `{ "text": "..." }` -> `201 { "id": "...", "status": "pending" }`
- `GET /prompt/next` -> `200 { "id": "...", "text": "..." }` (marks job `working`), or `204` if none pending
- `POST /reply` `{ "id": "...", "text": "..." }` -> `200 { "id": "...", "status": "done" }`
- `GET /reply?id=...` -> `200 { "id": "...", "status": "...", "reply": ... }`

Jobs are stored in memory with a 10-minute expiry and a 64KB JSON request body limit. Errors return JSON `{ "error": "..." }`.

## Run and test

```powershell
cd relay
npm test
```

Start the server locally:

```powershell
cd relay
$env:RELAY_TOKEN = "replace-with-a-long-random-secret"
$env:PORT = "8787"
npm start
```
