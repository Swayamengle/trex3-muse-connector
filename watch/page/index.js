import { BasePage } from '@zeppos/zml/base-page'
import {
  pauseDropWristScreenOff,
  resetDropWristScreenOff,
  resetPageBrightTime,
  setPageBrightTime,
} from '@zos/display'
import { KEY_BACK, KEY_EVENT_CLICK, KEY_SELECT, offKey, onKey } from '@zos/interaction'
import { setScrollLock } from '@zos/page'
import {
  VIBRATOR_SCENE_NOTIFICATION,
  VIBRATOR_SCENE_SHORT_LIGHT,
  VIBRATOR_SCENE_SHORT_MIDDLE,
  Vibrator,
} from '@zos/sensor'
import {
  align,
  createKeyboard,
  createWidget,
  deleteKeyboard,
  deleteWidget,
  getTextLayout,
  inputType,
  prop,
  text_style,
  widget,
} from '@zos/ui'
import { LIMITS, METHODS, SCREEN, TIMING } from '../utils/constants.js'

const COLORS = {
  BG: 0x000000,
  USER_CARD: 0x111827,
  MUSE_CARD: 0x0f172a,
  ACCENT: 0x4fd1c5,
  TEAL: 0x0f766e,
  TEAL_PRESSED: 0x14b8a6,
  SURFACE: 0x1e293b,
  SURFACE_PRESSED: 0x334155,
  APPROVE: 0x059669,
  APPROVE_PRESSED: 0x10b981,
  DENY: 0xb91c1c,
  DENY_PRESSED: 0xdc2626,
  WHITE: 0xffffff,
  USER_TEXT: 0xe2e8f0,
  MUTED: 0x94a3b8,
  IDLE: 0xcbd5e1,
  SENDING: 0xf59e0b,
  RECEIVED: 0x38bdf8,
  DONE: 0x34d399,
  ERROR: 0xf87171,
}

const DEFAULT_MUSE_TEXT = 'Tap Speak to ask Muse, Type as fallback, or Ping to check relay.'

Page(
  BasePage({
    state: {
      busy: false,
      statusText: 'Ready',
      statusColor: COLORS.IDLE,
      userText: '',
      bodyText: DEFAULT_MUSE_TEXT,
      bodyColor: COLORS.MUTED,
      lastReplyTime: '',
      pendingApproval: null,
      decisionInFlight: false,
      keyboardOpen: false,
      destroyed: false,
      requestToken: 0,
      statusWidget: null,
      vibrator: null,
      widgets: [],
    },

    onInit() {
      this.state.busy = false
      this.state.statusText = 'Ready'
      this.state.statusColor = COLORS.IDLE
      this.state.userText = ''
      this.state.bodyText = DEFAULT_MUSE_TEXT
      this.state.bodyColor = COLORS.MUTED
      this.state.lastReplyTime = ''
      this.state.pendingApproval = null
      this.state.decisionInFlight = false
      this.state.keyboardOpen = false
      this.state.destroyed = false
      this.state.requestToken += 1
      this.state.statusWidget = null
      this.state.widgets = []
      try {
        this.state.vibrator = new Vibrator()
      } catch {
        this.state.vibrator = null
      }
    },

    build() {
      try {
        setScrollLock({ lock: true })
      } catch {
        // Ignore on unsupported runtime.
      }
      try {
        onKey({
          callback: (key, keyEvent) => {
            if (!this.state.pendingApproval || this.state.decisionInFlight) {
              return false
            }
            if (keyEvent === KEY_EVENT_CLICK) {
              if (key === KEY_SELECT) {
                this.submitDecision('approve')
                return true
              }
              if (key === KEY_BACK) {
                this.submitDecision('deny')
                return true
              }
            }
            return false
          },
        })
      } catch {
        // Ignore if @zos/interaction is unavailable.
      }
      this.render()
    },

    onDestroy() {
      this.state.destroyed = true
      this.state.requestToken += 1
      this.state.pendingApproval = null
      try {
        offKey()
      } catch {
        // Ignore.
      }
      this.closeKeyboard()
      this.restoreDisplay()
      this.stopVibration()
      this.clearWidgets()
    },

    vibrate(scene) {
      if (!this.state.vibrator) return
      try {
        this.state.vibrator.stop()
        this.state.vibrator.start({ mode: scene })
      } catch {
        // Ignore when vibrator is unavailable.
      }
    },

    stopVibration() {
      if (!this.state.vibrator) return
      try {
        this.state.vibrator.stop()
      } catch {
        // Ignore.
      }
    },

    keepScreenAwake() {
      try {
        setPageBrightTime({ brightTime: TIMING.POLL_TIMEOUT_MS + 30000 })
        pauseDropWristScreenOff({ duration: TIMING.POLL_TIMEOUT_MS + 30000 })
      } catch {
        // Ignore on unsupported runtime.
      }
    },

    restoreDisplay() {
      try {
        resetDropWristScreenOff()
        resetPageBrightTime()
      } catch {
        // Ignore.
      }
    },

    closeKeyboard() {
      if (!this.state.keyboardOpen) return
      this.state.keyboardOpen = false
      try {
        deleteKeyboard()
      } catch {
        // Ignore.
      }
    },

    clearWidgets() {
      const existing = this.state.widgets
      this.state.widgets = []
      this.state.statusWidget = null
      for (let i = 0; i < existing.length; i += 1) {
        try {
          deleteWidget(existing[i])
        } catch {
          // Ignore.
        }
      }
    },

    addWidget(type, props) {
      const w = createWidget(type, props)
      this.state.widgets.push(w)
      return w
    },

    onCall(data) {
      if (this.state.destroyed || !this.state.busy) return
      if (!data || data.method !== METHODS.STATUS || !data.params) return

      const next = typeof data.params.state === 'string' ? data.params.state : ''
      const approval = data.params.approval
      if (approval && typeof approval.id === 'string' && typeof approval.text === 'string') {
        this.state.pendingApproval = { id: approval.id, text: approval.text }
        this.state.decisionInFlight = false
        this.vibrate(VIBRATOR_SCENE_NOTIFICATION)
        this.updateView('Approval needed', COLORS.SENDING, approval.text, COLORS.WHITE)
        return
      }

      if (next) {
        const color = next === 'Sending...' ? COLORS.SENDING : COLORS.RECEIVED
        this.setStatusOnly(next, color)
      }
    },

    async submitDecision(decision) {
      const pending = this.state.pendingApproval
      if (!pending || this.state.decisionInFlight) return
      if (decision !== 'approve' && decision !== 'deny') return

      // One-time guard: clear immediately so double-tap / key bounce cannot re-send.
      this.state.decisionInFlight = true
      this.state.pendingApproval = null
      this.updateView(
        decision === 'approve' ? 'Approving...' : 'Denying...',
        COLORS.RECEIVED,
        'Waiting for Muse reply...',
        COLORS.MUTED,
      )

      try {
        const res = await this.request(
          { method: METHODS.DECISION, params: { id: pending.id, decision } },
          { timeout: TIMING.PING_TIMEOUT_MS },
        )
        if (this.state.destroyed) return
        this.state.decisionInFlight = false
        if (res && res.ok) {
          this.setStatusOnly('Working...', COLORS.RECEIVED)
          this.vibrate(VIBRATOR_SCENE_SHORT_LIGHT)
        } else {
          const errMsg = res && res.error ? res.error : 'Decision failed'
          this.setStatusOnly(errMsg, COLORS.ERROR)
          this.vibrate(VIBRATOR_SCENE_NOTIFICATION)
        }
      } catch {
        if (this.state.destroyed) return
        this.state.decisionInFlight = false
        this.setStatusOnly('Decision error', COLORS.ERROR)
        this.vibrate(VIBRATOR_SCENE_NOTIFICATION)
      }
    },

    formatTimeNow() {
      try {
        const d = new Date()
        const hh = String(d.getHours()).padStart(2, '0')
        const mm = String(d.getMinutes()).padStart(2, '0')
        return `${hh}:${mm}`
      } catch {
        return ''
      }
    },

    measureTextHeight(text, textSize, width, minHeight) {
      try {
        const layout = getTextLayout(text, {
          text_size: textSize,
          text_width: width,
          wrapped: 1,
        })
        if (layout && typeof layout.height === 'number' && layout.height > 0) {
          return Math.max(minHeight, Math.ceil(layout.height) + 8)
        }
      } catch {
        // Fallback below if getTextLayout is unavailable.
      }
      const charsPerLine = Math.max(12, Math.floor(width / (textSize * 0.56)))
      const lines = text.split('\n').reduce((sum, line) => {
        return sum + Math.max(1, Math.ceil(line.length / charsPerLine))
      }, 0)
      return Math.max(minHeight, Math.ceil(lines * textSize * 1.32) + 10)
    },

    render() {
      if (this.state.destroyed) return
      this.clearWidgets()

      const chatX = 56
      const chatY = 122
      const chatW = 368
      const chatH = 210
      const innerX = 14
      const innerW = chatW - 28

      const titleY = 60
      const statusY = 90
      const btnY = 344
      const btnH = 52

      // Pure black fixed AMOLED background
      this.addWidget(widget.FILL_RECT, {
        x: 0,
        y: 0,
        w: SCREEN.SIZE,
        h: SCREEN.SIZE,
        color: COLORS.BG,
      })

      // Fixed compact header (inside safe chord at y=60)
      this.addWidget(widget.TEXT, {
        x: 112,
        y: titleY,
        w: 256,
        h: 28,
        color: COLORS.ACCENT,
        text_size: 22,
        align_h: align.CENTER_H,
        align_v: align.CENTER_V,
        text: 'Muse Connector',
      })

      // Fixed color-coded status line (inside safe chord at y=90)
      this.state.statusWidget = this.addWidget(widget.TEXT, {
        x: 96,
        y: statusY,
        w: 288,
        h: 26,
        color: this.state.statusColor,
        text_size: 20,
        align_h: align.CENTER_H,
        align_v: align.CENTER_V,
        text_style: text_style.ELLIPSIS,
        text: this.state.statusText,
      })

      // Scrollable conversation-only container (You + Muse cards scroll inside here)
      const hasUser = Boolean(this.state.userText)
      let localY = 0
      let userTextH = 0
      let userCardH = 0
      const userCardY = localY
      if (hasUser) {
        userTextH = this.measureTextHeight(this.state.userText, 20, innerW, 28)
        userCardH = userTextH + 34
        localY += userCardH + 10
      }

      const isApproval = Boolean(this.state.pendingApproval)
      const museCardY = localY
      const showMuseText = this.state.bodyText || (this.state.busy ? 'Waiting for reply...' : DEFAULT_MUSE_TEXT)
      const hasTime = Boolean(this.state.lastReplyTime) && !isApproval
      const museMinTextH = hasUser ? 68 : (chatH - 44)
      const museTextH = this.measureTextHeight(showMuseText, 22, innerW, museMinTextH)
      const museCardH = museTextH + 36 + (hasTime ? 20 : 0)

      const chatContainer = this.addWidget(widget.VIEW_CONTAINER, {
        x: chatX,
        y: chatY,
        w: chatW,
        h: chatH,
        z_index: 1,
        scroll_enable: 1,
      })

      // User message card (local coords inside chatContainer)
      if (hasUser) {
        chatContainer.createWidget(widget.FILL_RECT, {
          x: 0,
          y: userCardY,
          w: chatW,
          h: userCardH,
          radius: 16,
          color: COLORS.USER_CARD,
        })
        chatContainer.createWidget(widget.TEXT, {
          x: innerX,
          y: userCardY + 6,
          w: innerW,
          h: 20,
          color: COLORS.MUTED,
          text_size: 16,
          align_h: align.LEFT,
          align_v: align.CENTER_V,
          text: 'You',
        })
        chatContainer.createWidget(widget.TEXT, {
          x: innerX,
          y: userCardY + 26,
          w: innerW,
          h: userTextH,
          color: COLORS.USER_TEXT,
          text_size: 20,
          align_h: align.LEFT,
          align_v: align.TOP,
          text_style: text_style.WRAP,
          text: this.state.userText,
        })
      }

      // Muse reply card (local coords inside chatContainer)
      chatContainer.createWidget(widget.FILL_RECT, {
        x: 0,
        y: museCardY,
        w: chatW,
        h: museCardH,
        radius: 16,
        color: COLORS.MUSE_CARD,
      })
      chatContainer.createWidget(widget.TEXT, {
        x: innerX,
        y: museCardY + 6,
        w: innerW,
        h: 20,
        color: isApproval ? COLORS.SENDING : COLORS.ACCENT,
        text_size: 16,
        align_h: align.LEFT,
        align_v: align.CENTER_V,
        text: isApproval ? 'Approval' : 'Muse',
      })
      chatContainer.createWidget(widget.TEXT, {
        x: innerX,
        y: museCardY + 28,
        w: innerW,
        h: museTextH,
        color: this.state.bodyColor,
        text_size: 22,
        align_h: align.LEFT,
        align_v: align.TOP,
        text_style: text_style.WRAP,
        text: showMuseText,
      })
      if (hasTime) {
        chatContainer.createWidget(widget.TEXT, {
          x: innerX,
          y: museCardY + museCardH - 22,
          w: innerW,
          h: 18,
          color: COLORS.MUTED,
          text_size: 15,
          align_h: align.LEFT,
          align_v: align.CENTER_V,
          text: `Last reply: ${this.state.lastReplyTime}`,
        })
      }

      // Optional native scrollbar bound to chatContainer
      try {
        this.addWidget(widget.PAGE_SCROLLBAR, {
          target: chatContainer,
        })
      } catch {
        // Ignore if PAGE_SCROLLBAR is unavailable.
      }

      // Fixed compact action row at bottom (328px total, inside safe chord at y=396)
      if (isApproval) {
        this.addWidget(widget.BUTTON, {
          x: 76,
          y: btnY,
          w: 158,
          h: btnH,
          radius: 26,
          normal_color: COLORS.APPROVE,
          press_color: COLORS.APPROVE_PRESSED,
          color: COLORS.WHITE,
          text_size: 22,
          text: 'Approve',
          click_func: () => {
            this.submitDecision('approve')
          },
        })

        this.addWidget(widget.BUTTON, {
          x: 246,
          y: btnY,
          w: 158,
          h: btnH,
          radius: 26,
          normal_color: COLORS.DENY,
          press_color: COLORS.DENY_PRESSED,
          color: COLORS.WHITE,
          text_size: 22,
          text: 'Deny',
          click_func: () => {
            this.submitDecision('deny')
          },
        })
      } else {
        this.addWidget(widget.BUTTON, {
          x: 76,
          y: btnY,
          w: 128,
          h: btnH,
          radius: 26,
          normal_color: COLORS.TEAL,
          press_color: COLORS.TEAL_PRESSED,
          color: COLORS.WHITE,
          text_size: 22,
          text: 'Speak',
          click_func: () => {
            this.openInput(inputType.VOICE)
          },
        })

        this.addWidget(widget.BUTTON, {
          x: 214,
          y: btnY,
          w: 94,
          h: btnH,
          radius: 26,
          normal_color: COLORS.SURFACE,
          press_color: COLORS.SURFACE_PRESSED,
          color: COLORS.WHITE,
          text_size: 21,
          text: 'Type',
          click_func: () => {
            this.openInput(inputType.CHAR)
          },
        })

        this.addWidget(widget.BUTTON, {
          x: 318,
          y: btnY,
          w: 86,
          h: btnH,
          radius: 26,
          normal_color: COLORS.SURFACE,
          press_color: COLORS.SURFACE_PRESSED,
          color: COLORS.WHITE,
          text_size: 21,
          text: 'Ping',
          click_func: () => {
            this.sendPing()
          },
        })
      }
    },

    updateView(statusText, statusColor, bodyText, bodyColor) {
      this.state.statusText = statusText
      this.state.statusColor = statusColor
      if (bodyText !== undefined) {
        this.state.bodyText = bodyText
      }
      if (bodyColor !== undefined) {
        this.state.bodyColor = bodyColor
      }
      this.render()
    },

    setStatusOnly(statusText, statusColor) {
      this.state.statusText = statusText
      this.state.statusColor = statusColor
      if (this.state.statusWidget) {
        this.state.statusWidget.setProperty(prop.MORE, {
          text: statusText,
          color: statusColor,
        })
      }
    },

    openInput(mode) {
      if (this.state.busy || this.state.keyboardOpen) return
      this.state.keyboardOpen = true
      try {
        createKeyboard({
          inputType: mode,
          text: '',
          onComplete: (_kb, result) => {
            this.closeKeyboard()
            const raw = result && typeof result.data === 'string' ? result.data : ''
            const text = raw.trim()
            if (!text) {
              this.updateView('Ready', COLORS.IDLE, 'Empty text. Tap Speak or Type to try again.', COLORS.MUTED)
              return
            }
            const clipped = text.length > LIMITS.MAX_PROMPT_CHARS
              ? text.slice(0, LIMITS.MAX_PROMPT_CHARS)
              : text
            this.sendPrompt(clipped)
          },
          onCancel: () => {
            this.closeKeyboard()
            this.setStatusOnly('Ready', COLORS.IDLE)
          },
        })
      } catch {
        this.state.keyboardOpen = false
        const msg = mode === inputType.VOICE
          ? 'Voice input unavailable. Tap Type.'
          : 'Keyboard unavailable.'
        this.updateView('Error', COLORS.ERROR, msg, COLORS.ERROR)
        this.vibrate(VIBRATOR_SCENE_SHORT_MIDDLE)
      }
    },

    async sendPing() {
      if (this.state.busy) return
      const token = this.state.requestToken + 1
      this.state.requestToken = token
      this.state.busy = true
      this.setStatusOnly('Sending...', COLORS.SENDING)

      try {
        const res = await this.request(
          { method: METHODS.PING },
          { timeout: TIMING.PING_TIMEOUT_MS },
        )
        if (this.state.destroyed || this.state.requestToken !== token) return

        this.state.busy = false
        if (res && res.ok) {
          const note = res.configured
            ? `Relay OK (${res.relayHost || 'connected'})`
            : 'Relay OK, but add relayToken in Zepp app settings.'
          this.updateView(
            res.configured ? 'Relay OK' : 'Ready',
            res.configured ? COLORS.DONE : COLORS.SENDING,
            note,
            res.configured ? COLORS.DONE : COLORS.SENDING,
          )
          this.vibrate(VIBRATOR_SCENE_SHORT_LIGHT)
        } else {
          const errMsg = res && res.error ? res.error : 'Ping failed'
          this.updateView('Error', COLORS.ERROR, `Error: ${errMsg}`, COLORS.ERROR)
          this.vibrate(VIBRATOR_SCENE_SHORT_MIDDLE)
        }
      } catch (err) {
        if (this.state.destroyed || this.state.requestToken !== token) return
        this.state.busy = false
        const errMsg = err && err.message ? err.message : 'Phone unreachable'
        this.updateView('Error', COLORS.ERROR, `Error: ${errMsg}`, COLORS.ERROR)
        this.vibrate(VIBRATOR_SCENE_SHORT_MIDDLE)
      }
    },

    async sendPrompt(text) {
      if (this.state.busy) return
      const token = this.state.requestToken + 1
      this.state.requestToken = token
      this.state.busy = true
      this.state.userText = text
      this.state.lastReplyTime = ''
      this.state.pendingApproval = null
      this.state.decisionInFlight = false
      this.keepScreenAwake()
      this.updateView('Sending...', COLORS.SENDING, '', COLORS.MUTED)

      try {
        const res = await this.request(
          { method: METHODS.PROMPT, params: { text } },
          { timeout: TIMING.REQUEST_TIMEOUT_MS },
        )
        if (this.state.destroyed || this.state.requestToken !== token) return

        this.state.busy = false
        this.state.pendingApproval = null
        this.state.decisionInFlight = false
        this.restoreDisplay()

        if (res && res.ok) {
          const reply = typeof res.reply === 'string' && res.reply.trim()
            ? res.reply
            : '(Empty reply)'
          this.state.lastReplyTime = this.formatTimeNow()
          this.updateView('Done', COLORS.DONE, reply, COLORS.WHITE)
          this.vibrate(VIBRATOR_SCENE_SHORT_LIGHT)
        } else {
          const errMsg = res && res.error ? res.error : 'Request failed'
          this.updateView('Error', COLORS.ERROR, `Error: ${errMsg}`, COLORS.ERROR)
          this.vibrate(VIBRATOR_SCENE_NOTIFICATION)
        }
      } catch (err) {
        if (this.state.destroyed || this.state.requestToken !== token) return
        this.state.busy = false
        this.restoreDisplay()
        const errMsg = err && err.message ? err.message : 'Phone unreachable'
        this.updateView('Error', COLORS.ERROR, `Error: ${errMsg}`, COLORS.ERROR)
        this.vibrate(VIBRATOR_SCENE_NOTIFICATION)
      }
    },
  }),
)
