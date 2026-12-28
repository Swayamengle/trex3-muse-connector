# Build plan

1. Laptop paste-and-read proof: paste into Muse main chat, detect finished reply, extract it.
2. Relay echo test: authenticated submit/fetch round trip.
3. Watch voice-input test: real T-Rex 3 mic to text, shown on the watch.
4. Connect all three end to end: watch -> relay -> laptop -> Muse -> reply on watch.
5. Polish: transcript display, vibration, history, preset commands, short replies, error/timeout states.

Commit each verified stage. Never commit tokens, `.env`, or personal data.
