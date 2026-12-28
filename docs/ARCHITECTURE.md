# Architecture

```text
T-Rex 3 voice -> Bluetooth -> Zepp Side Service (locked phone)
  -> cloud relay (secret token) -> laptop connector
  -> Muse main chat -> reply back the same way -> text on watch
```

## Components

1. Watch mini program (`watch/`)
   - Device App: mic button, voice input, reply screen, vibration on reply.
   - Side Service: runs inside the existing Zepp phone app; Bluetooth to the watch, HTTPS fetch to the relay.
   - Settings App: relay URL and token, stored in Zepp settings, never in code.
   - No separate mobile app. The phone stays locked and only bridges.

2. Cloud relay (`relay/`)
   - One small endpoint pair: submit prompt, fetch reply (or a persistent outbound connection from the laptop).
   - Every request must carry the shared secret token.
   - Holds a prompt only until the laptop picks it up; replies only until the watch fetches them.

3. Laptop connector (`laptop/`)
   - Background/tray program on Windows.
   - Receives the prompt, pastes it into the Muse main chat in Chrome, waits for the reply to finish, extracts only the new reply, returns it to the relay.
   - Laptop must be awake/unlocked with Muse open. Approval prompts still need a tap on phone/laptop; voice cannot approve them.

## Open decisions

- Relay provider and protocol (polling vs persistent connection).
- Watch voice input: Zepp system voice keyboard (simple, English-focused) vs Opus recording plus external transcription (better Hinglish, more moving parts).
- How the laptop connector finds the right Chrome tab/composer and detects a finished reply.
- Error, timeout, duplicate and offline states on the watch.
- Autostart for the laptop connector (off unless explicitly enabled).
