import { BaseSideService } from '@zeppos/zml/base-side'
import { METHODS, TIMING } from '../utils/constants.js'
import { createRelayClient } from './relay-client.js'

AppSideService(
  BaseSideService({
    state: {
      client: null,
    },

    onInit() {
      this.state.client = createRelayClient({
        fetchFn: (opts) => this.fetch(opts),
        settingsLib: this.settings,
        fetchTimeoutMs: TIMING.FETCH_TIMEOUT_MS,
        pollIntervalMs: TIMING.POLL_INTERVAL_MS,
        pollTimeoutMs: TIMING.POLL_TIMEOUT_MS,
      })
    },

    getClient() {
      if (!this.state.client) {
        this.state.client = createRelayClient({
          fetchFn: (opts) => this.fetch(opts),
          settingsLib: this.settings,
          fetchTimeoutMs: TIMING.FETCH_TIMEOUT_MS,
          pollIntervalMs: TIMING.POLL_INTERVAL_MS,
          pollTimeoutMs: TIMING.POLL_TIMEOUT_MS,
        })
      }
      return this.state.client
    },

    onSettingsChange({ key }) {
      // Never log setting values because relayToken is a secret.
      this.log('setting updated:', key === null ? 'all' : key)
    },

    async onRequest(req, res) {
      if (!req || typeof req.method !== 'string') {
        return
      }

      const params = req.params && typeof req.params === 'object' ? req.params : {}
      const client = this.getClient()

      try {
        switch (req.method) {
          case METHODS.PING:
            res(null, await client.ping())
            return

          case METHODS.PROMPT:
            res(null, await client.askPrompt(params.text))
            return

          default:
            // Leave unknown methods unanswered so built-in ZML plugins can handle them.
            return
        }
      } catch (err) {
        const message = err && typeof err.message === 'string' ? err.message : 'Side service error'
        this.error('request handler failed:', req.method, message)
        res(null, { ok: false, error: message })
      }
    },

    onDestroy() {
      this.state.client = null
    },
  }),
)
