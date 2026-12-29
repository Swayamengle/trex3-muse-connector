export const SETTINGS_KEYS = {
  RELAY_URL: 'relayUrl',
  RELAY_TOKEN: 'relayToken',
  PAIR_CODE: 'pairCode',
  PAIR_REQUEST: 'pairRequest',
  PAIR_AUTOFILL_REQUEST: 'pairAutofillRequest',
  PAIR_STATUS: 'pairStatus',
  CLEAR_TOKEN_ARMED_AT: 'clearTokenArmedAt',
}

export const DEFAULT_RELAY_URL = 'https://trex3-muse-relay.swayam-mengle.workers.dev'

export const METHODS = {
  PING: 'ping',
  PROMPT: 'prompt',
  STATUS: 'status',
  DECISION: 'decision',
}

export const MISSING_SETTINGS_ERROR = 'Set relay URL and token in Zepp app settings'

export const TIMING = {
  REQUEST_TIMEOUT_MS: 300000,
  PING_TIMEOUT_MS: 15000,
  FETCH_TIMEOUT_MS: 15000,
  POLL_FAST_MS: 500,
  POLL_MEDIUM_MS: 1000,
  POLL_SLOW_MS: 2000,
  POLL_FAST_UNTIL_MS: 10000,
  POLL_MEDIUM_UNTIL_MS: 30000,
  APPROVAL_POLL_MS: 500,
  POLL_TIMEOUT_MS: 150000,
}

export const LIMITS = {
  MAX_PROMPT_CHARS: 2000,
}

export const SCREEN = {
  SIZE: 480,
}
