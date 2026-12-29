import { DEFAULT_RELAY_URL, MISSING_SETTINGS_ERROR, SETTINGS_KEYS, TIMING } from '../utils/constants.js'

const URL_PATTERN = /^(https?):\/\/([^/?#@\s]+)(\/[^?#\s]*)?$/i

export function normalizeRelayUrl(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Invalid relay URL' }
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    return { ok: false, error: MISSING_SETTINGS_ERROR }
  }
  if (trimmed.indexOf('?') !== -1 || trimmed.indexOf('#') !== -1) {
    return { ok: false, error: 'Relay URL cannot have query or #' }
  }
  if (trimmed.indexOf('@') !== -1) {
    return { ok: false, error: 'Relay URL cannot have credentials' }
  }
  const match = URL_PATTERN.exec(trimmed)
  if (!match) {
    return { ok: false, error: 'Relay URL must start with http:// or https://' }
  }
  const scheme = match[1].toLowerCase()
  const host = match[2]
  const rawPath = match[3] || ''
  const path = rawPath.replace(/\/+$/, '')
  return {
    ok: true,
    url: `${scheme}://${host}${path}`,
    host,
  }
}

export function getAdaptivePollDelayMs(elapsedMs) {
  if (elapsedMs < TIMING.POLL_FAST_UNTIL_MS) {
    return TIMING.POLL_FAST_MS
  }
  if (elapsedMs < TIMING.POLL_MEDIUM_UNTIL_MS) {
    return TIMING.POLL_MEDIUM_MS
  }
  return TIMING.POLL_SLOW_MS
}

export function parsePairInput(rawInput, fallbackRelayUrl = '') {
  const trimmed = typeof rawInput === 'string' ? rawInput.trim() : ''
  if (!trimmed) {
    return { ok: false, error: 'Paste pairing link or code first' }
  }

  // Full link form: https://relay.example.com/pair?code=XXXX-XXXX
  const linkMatch = /^(https?:\/\/[^/?#@\s]+)(\/[^?#\s]*)?\?(?:.*&)?code=([A-Za-z0-9-]+)(?:&.*)?$/i.exec(trimmed)
  if (linkMatch) {
    const urlCheck = normalizeRelayUrl(`${linkMatch[1]}${linkMatch[2] || ''}`.replace(/\/pair$/i, ''))
    if (!urlCheck.ok) return urlCheck
    const code = linkMatch[3].trim().toUpperCase()
    return { ok: true, relayUrl: urlCheck.url, code }
  }

  // Short code form: XXXX-XXXX (uses existing relayUrl setting)
  const cleanCode = trimmed.toUpperCase().replace(/[^A-Z0-9-]/g, '')
  if (!cleanCode) {
    return { ok: false, error: 'Invalid pairing code' }
  }
  const urlCheck = normalizeRelayUrl(fallbackRelayUrl)
  if (!urlCheck.ok) {
    return { ok: false, error: 'Paste full pairing link (https://.../pair?code=...) or set Relay URL first' }
  }
  return { ok: true, relayUrl: urlCheck.url, code: cleanCode }
}

export function readRelayConfig(settingsLib) {
  const rawUrl = settingsLib && typeof settingsLib.getItem === 'function'
    ? settingsLib.getItem(SETTINGS_KEYS.RELAY_URL)
    : null
  const rawToken = settingsLib && typeof settingsLib.getItem === 'function'
    ? settingsLib.getItem(SETTINGS_KEYS.RELAY_TOKEN)
    : null

  const urlText = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  const tokenText = typeof rawToken === 'string' ? rawToken.trim() : ''
  const urlCheck = urlText ? normalizeRelayUrl(urlText) : null

  return {
    hasUrl: Boolean(urlText),
    hasToken: Boolean(tokenText),
    urlError: urlCheck && !urlCheck.ok ? urlCheck.error : null,
    relayUrl: urlCheck && urlCheck.ok ? urlCheck.url : '',
    relayHost: urlCheck && urlCheck.ok ? urlCheck.host : '',
    relayToken: tokenText,
  }
}

export function parseResponseBody(body) {
  if (body === null || body === undefined || body === '') {
    return null
  }
  if (typeof body === 'object') {
    return body
  }
  if (typeof body === 'string') {
    const trimmed = body.trim()
    if (!trimmed) return null
    try {
      return JSON.parse(trimmed)
    } catch {
      return null
    }
  }
  return null
}

function getHttpError(status, data) {
  if (status === 401 || status === 403) {
    return `HTTP ${status}: Unauthorized`
  }
  if (status === 404) {
    return data && typeof data.error === 'string' && data.error.trim()
      ? data.error.trim()
      : 'HTTP 404: Not found'
  }
  if (data && typeof data.error === 'string' && data.error.trim()) {
    return `HTTP ${status}: ${data.error.trim()}`
  }
  return `HTTP ${status}`
}

function getFetchError(err) {
  const raw = err && typeof err.message === 'string' ? err.message : String(err || 'Network error')
  if (/timeout|timed out|abort/i.test(raw)) {
    return 'Request timed out'
  }
  return raw || 'Network error'
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function createRelayClient({
  fetchFn,
  settingsLib,
  sleepFn = defaultSleep,
  nowFn = () => Date.now(),
  fetchTimeoutMs = TIMING.FETCH_TIMEOUT_MS,
  pollIntervalMs = null,
  pollTimeoutMs = TIMING.POLL_TIMEOUT_MS,
  onStatus = null,
}) {
  if (typeof fetchFn !== 'function') {
    throw new Error('fetchFn must be a function')
  }

  function emitStatus(state, approval = null) {
    if (typeof onStatus === 'function') {
      try {
        if (approval) {
          onStatus({ state, approval })
        } else {
          onStatus(state)
        }
      } catch {
        // Ignore status callback errors.
      }
    }
  }

  async function doFetch(options) {
    try {
      const response = await fetchFn({
        timeout: fetchTimeoutMs,
        ...options,
      })
      const status = typeof response.status === 'number' ? response.status : 0
      const data = parseResponseBody(response.body)
      return { status, data }
    } catch (err) {
      return { fetchError: getFetchError(err) }
    }
  }

  function validateConfig({ requireToken }) {
    const cfg = readRelayConfig(settingsLib)
    if (!cfg.hasUrl || (requireToken && !cfg.hasToken)) {
      return { error: MISSING_SETTINGS_ERROR }
    }
    if (cfg.urlError) {
      return { error: cfg.urlError }
    }
    return { cfg }
  }

  async function ping() {
    const { cfg, error } = validateConfig({ requireToken: false })
    if (error) return { ok: false, error }

    const res = await doFetch({
      url: `${cfg.relayUrl}/health`,
      method: 'GET',
      headers: { Accept: 'application/json' },
    })
    if (res.fetchError) return { ok: false, error: res.fetchError }
    if (res.status < 200 || res.status >= 300) {
      return { ok: false, error: getHttpError(res.status, res.data) }
    }
    if (!res.data || res.data.ok !== true) {
      return { ok: false, error: 'Bad /health response' }
    }
    return {
      ok: true,
      relayHost: cfg.relayHost,
      configured: cfg.hasToken,
    }
  }

  async function askPrompt(text) {
    const promptText = typeof text === 'string' ? text.trim() : ''
    if (!promptText) {
      return { ok: false, error: 'Prompt text is empty' }
    }

    const { cfg, error } = validateConfig({ requireToken: true })
    if (error) return { ok: false, error }

    const submitRes = await doFetch({
      url: `${cfg.relayUrl}/prompt`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${cfg.relayToken}`,
      },
      body: JSON.stringify({ text: promptText }),
    })
    if (submitRes.fetchError) {
      return { ok: false, error: submitRes.fetchError }
    }
    if (submitRes.status < 200 || submitRes.status >= 300) {
      return { ok: false, error: getHttpError(submitRes.status, submitRes.data) }
    }
    const jobId = submitRes.data && typeof submitRes.data.id === 'string'
      ? submitRes.data.id.trim()
      : ''
    if (!jobId) {
      return { ok: false, error: 'Relay did not return job id' }
    }

    let lastStatus = typeof submitRes.data.status === 'string' ? submitRes.data.status : 'received'
    let lastApprovalKey = ''
    if (lastStatus === 'received' || lastStatus === 'pending') {
      emitStatus('Received')
    } else if (lastStatus === 'working') {
      emitStatus('Working...')
    }

    const startedAt = nowFn()
    let deadline = startedAt + pollTimeoutMs

    while (true) {
      const now = nowFn()
      const remaining = deadline - now
      if (remaining <= 0) {
        return { ok: false, error: 'Timed out waiting for reply' }
      }

      const elapsed = now - startedAt
      let desiredDelay
      if (lastStatus === 'approval_pending') {
        desiredDelay = TIMING.APPROVAL_POLL_MS
      } else if (typeof pollIntervalMs === 'number' && pollIntervalMs > 0) {
        desiredDelay = pollIntervalMs
      } else {
        desiredDelay = getAdaptivePollDelayMs(elapsed)
      }
      const waitMs = Math.min(desiredDelay, remaining)
      await sleepFn(waitMs)

      if (nowFn() >= deadline) {
        return { ok: false, error: 'Timed out waiting for reply' }
      }

      const pollRes = await doFetch({
        url: `${cfg.relayUrl}/reply?id=${encodeURIComponent(jobId)}`,
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${cfg.relayToken}`,
        },
      })
      if (pollRes.fetchError) {
        return { ok: false, error: pollRes.fetchError }
      }
      if (pollRes.status < 200 || pollRes.status >= 300) {
        return { ok: false, error: getHttpError(pollRes.status, pollRes.data) }
      }
      if (!pollRes.data || typeof pollRes.data.status !== 'string') {
        return { ok: false, error: 'Bad /reply response' }
      }

      const nextStatus = pollRes.data.status
      if (nextStatus === 'done') {
        const reply = typeof pollRes.data.reply === 'string' ? pollRes.data.reply : ''
        return { ok: true, reply }
      }

      if (nextStatus === 'approval_pending') {
        const ap = pollRes.data.approval && typeof pollRes.data.approval === 'object'
          ? pollRes.data.approval
          : {}
        const apText = typeof ap.text === 'string' && ap.text.trim()
          ? ap.text.trim()
          : 'Approval requested in Muse'
        const apKey = `${jobId}:${ap.cardHash || apText}`
        if (apKey !== lastApprovalKey) {
          lastApprovalKey = apKey
          lastStatus = 'approval_pending'
          // Give room for user decision + Muse finishing reply.
          deadline = Math.max(deadline, nowFn() + pollTimeoutMs)
          emitStatus('Approval needed', { id: jobId, text: apText })
        }
        continue
      }

      if (nextStatus !== lastStatus) {
        lastStatus = nextStatus
        if (nextStatus === 'received' || nextStatus === 'pending') {
          emitStatus('Received')
        } else if (nextStatus === 'working') {
          emitStatus('Working...')
        }
      }
    }
  }

  async function sendDecision(id, decision) {
    const jobId = typeof id === 'string' ? id.trim() : ''
    if (!jobId) {
      return { ok: false, error: 'Job id is required' }
    }
    if (decision !== 'approve' && decision !== 'deny') {
      return { ok: false, error: 'Decision must be approve or deny' }
    }

    const { cfg, error } = validateConfig({ requireToken: true })
    if (error) return { ok: false, error }

    const res = await doFetch({
      url: `${cfg.relayUrl}/decision`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${cfg.relayToken}`,
      },
      body: JSON.stringify({ id: jobId, decision }),
    })
    if (res.fetchError) {
      return { ok: false, error: res.fetchError }
    }
    if (res.status < 200 || res.status >= 300) {
      return { ok: false, error: getHttpError(res.status, res.data) }
    }
    return {
      ok: true,
      id: jobId,
      decision,
    }
  }

  async function claimPairing(rawInput) {
    const cfg = readRelayConfig(settingsLib)
    const parsed = parsePairInput(rawInput, cfg.relayUrl)
    if (!parsed.ok) {
      return { ok: false, error: parsed.error }
    }

    const res = await doFetch({
      url: `${parsed.relayUrl}/pair/claim`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ code: parsed.code }),
    })
    if (res.fetchError) {
      return { ok: false, error: res.fetchError }
    }
    if (res.status < 200 || res.status >= 300) {
      return { ok: false, error: getHttpError(res.status, res.data) }
    }
    const relayUrl = res.data && typeof res.data.relayUrl === 'string' ? res.data.relayUrl.trim() : parsed.relayUrl
    const token = res.data && typeof res.data.token === 'string' ? res.data.token.trim() : ''
    if (!token) {
      return { ok: false, error: 'Pairing response missing token' }
    }
    const normalized = normalizeRelayUrl(relayUrl)
    if (!normalized.ok) {
      return { ok: false, error: normalized.error }
    }
    return { ok: true, relayUrl: normalized.url, token }
  }

  async function claimAutofillPairing(overrideRelayUrl = '') {
    const cfg = readRelayConfig(settingsLib)
    const candidateUrl = (typeof overrideRelayUrl === 'string' && overrideRelayUrl.trim())
      ? overrideRelayUrl.trim()
      : (cfg.relayUrl || DEFAULT_RELAY_URL)
    const urlCheck = normalizeRelayUrl(candidateUrl)
    if (!urlCheck.ok) {
      return { ok: false, error: urlCheck.error }
    }

    const res = await doFetch({
      url: `${urlCheck.url}/pair/autofill`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: '{}',
    })
    if (res.fetchError) {
      return { ok: false, error: res.fetchError }
    }
    if (res.status < 200 || res.status >= 300) {
      return { ok: false, error: getHttpError(res.status, res.data) }
    }
    const relayUrl = res.data && typeof res.data.relayUrl === 'string' ? res.data.relayUrl.trim() : urlCheck.url
    const token = res.data && typeof res.data.token === 'string' ? res.data.token.trim() : ''
    if (!token) {
      return { ok: false, error: 'Auto-fill response missing token' }
    }
    const normalized = normalizeRelayUrl(relayUrl)
    if (!normalized.ok) {
      return { ok: false, error: normalized.error }
    }
    return { ok: true, relayUrl: normalized.url, token }
  }

  return {
    ping,
    askPrompt,
    sendDecision,
    claimPairing,
    claimAutofillPairing,
  }
}
