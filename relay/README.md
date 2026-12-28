# relay

Tiny cloud relay between the phone Side Service and the laptop connector.

Both sides connect outbound, so the laptop exposes no inbound ports and the phone works on mobile data. Every request carries the shared secret token from the environment (`RELAY_TOKEN`); the token is never committed.

First test: authenticated echo endpoint - submit a prompt, fetch it back unchanged.
