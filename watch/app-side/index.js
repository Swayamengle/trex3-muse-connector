import { BaseSideService } from '@zeppos/zml/base-side'
import { METHODS, TIMING } from '../utils/constants.js'
import { createRelayClient } from './relay-client.js'

AppSideService(
  BaseSideService({
    state: {
      client: null,
    },

    onInit() {
      this.state.client = this.buildClient()
    },

    buildClient() {
      return createRelayClient({
        fetchFn: (opts) => this.fetch(opts),
        settingsLib: this.settings,
        fetchTimeoutMs: TIMING.FETCH_TIMEOUT_MS,
        pollTimeoutMs: TIMING.POLL_TIMEOUT_MS,
        onStatus: (payload) => {
          const params = payload && typeof payload === 'object' ? payload : { state: payload }
          this.call({ method: METHODS.STATUS, params }).catch(() => {
            // Best-effort live ack status; ignore transient send errors.
          })
        },
      })
    },

    getClient() {
      if (!this.state.client) {
        this.state.client = this.buildClient()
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

          case METHODS.DECISION:
            res(null, await client.sendDecision(params.id, params.decision))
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
