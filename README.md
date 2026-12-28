# trex3-muse-connector

Amazfit T-Rex 3 watch to Muse connector for Windows control commands via cloud relay.

Speak into the watch, the locked phone bridges it through the Zepp app, a small cloud relay passes the prompt to a laptop connector, and the laptop connector puts it into Muse and returns the reply as text on the watch.

## Pieces

- `watch/` - Zepp OS mini program: Device App on the T-Rex 3, Side Service inside the Zepp phone app, Settings App for relay URL + token.
- `relay/` - Tiny cloud relay. Phone and laptop both connect outbound with a shared secret token; no inbound ports on the laptop.
- `laptop/` - Windows connector: receives prompts from the relay, pastes them into the Muse main chat, reads the reply, sends it back.
- `docs/` - Architecture, security notes and build/test plan.

## Status

Scaffold only. Build order: laptop paste-and-read proof, relay echo test, watch voice-input test, then connect all three end to end.

Secrets never go in this repo. Copy `.env.example` to `.env` locally and fill in real values there.
