export const SETTINGS_KEYS = {
  RELAY_URL: 'relayUrl',
  RELAY_TOKEN: 'relayToken',
}

export const METHODS = {
  PING: 'ping',
  PROMPT: 'prompt',
}

export const MISSING_SETTINGS_ERROR = 'Set relay URL and token in Zepp app settings'

export const TIMING = {
  REQUEST_TIMEOUT_MS: 300000,
  PING_TIMEOUT_MS: 15000,
  FETCH_TIMEOUT_MS: 15000,
  POLL_INTERVAL_MS: 3000,
  POLL_TIMEOUT_MS: 150000,
}

export const LIMITS = {
  MAX_PROMPT_CHARS: 2000,
}

export const SCREEN = {
  SIZE: 480,
}
