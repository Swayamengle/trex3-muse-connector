import { BasePage } from '@zeppos/zml/base-page'
import {
  pauseDropWristScreenOff,
  resetDropWristScreenOff,
  resetPageBrightTime,
  setPageBrightTime,
} from '@zos/display'
import { SCROLL_MODE_FREE, setScrollMode } from '@zos/page'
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
  CARD: 0x0f172a,
  ACCENT: 0x4fd1c5,
  TEAL: 0x0f766e,
  TEAL_PRESSED: 0x14b8a6,
  SURFACE: 0x1e293b,
  SURFACE_PRESSED: 0x334155,
  WHITE: 0xffffff,
  MUTED: 0xcbd5e1,
  OK: 0x34d399,
  WARN: 0xf59e0b,
  ERROR: 0xf87171,
}

const DEFAULT_BODY_TEXT = 'Tap Speak to ask Muse, Type to enter text, or Ping to check relay.'

Page(
  BasePage({
    state: {
      busy: false,
      statusText: 'Ready',
      statusColor: COLORS.OK,
      bodyText: DEFAULT_BODY_TEXT,
      bodyColor: COLORS.MUTED,
      lastReplyTime: '',
      keyboardOpen: false,
      destroyed: false,
      requestToken: 0,
      statusWidget: null,
      bodyWidget: null,
      bodyCardWidget: null,
      vibrator: null,
      widgets: [],
    },

    onInit() {
      this.state.busy = false
      this.state.statusText = 'Ready'
      this.state.statusColor = COLORS.OK
      this.state.bodyText = DEFAULT_BODY_TEXT
      this.state.bodyColor = COLORS.MUTED
      this.state.lastReplyTime = ''
      this.state.keyboardOpen = false
      this.state.destroyed = false
      this.state.requestToken += 1
      this.state.statusWidget = null
      this.state.bodyWidget = null
      this.state.bodyCardWidget = null
      this.state.widgets = []
      try {
        this.state.vibrator = new Vibrator()
      } catch {
        this.state.vibrator = null
      }
    },

    build() {
      setScrollMode({ mode: SCROLL_MODE_FREE })
      this.render()
    },

    onDestroy() {
      this.state.destroyed = true
      this.state.requestToken += 1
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
      this.state.bodyWidget = null
      this.state.bodyCardWidget = null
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

    measureBodyHeight(text, width) {
      try {
        const layout = getTextLayout(text, {
          text_size: 22,
          text_width: width,
          wrapped: 1,
        })
        if (layout && typeof layout.height === 'number' && layout.height > 0) {
          return Math.max(106, Math.ceil(layout.height) + 20)
        }
      } catch {
        // Fallback below if getTextLayout is unavailable.
      }
      const charsPerLine = Math.max(12, Math.floor(width / 12))
      const lines = text.split('\n').reduce((sum, line) => {
        return sum + Math.max(1, Math.ceil(line.length / charsPerLine))
      }, 0)
      return Math.max(106, lines * 30 + 20)
    },

    onCall(data) {
      if (this.state.destroyed || !this.state.busy) return
      if (data && data.method === METHODS.STATUS && data.params && typeof data.params.state === 'string') {
        this.setStatusOnly(data.params.state, COLORS.ACCENT)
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

    render() {
      if (this.state.destroyed) return
      this.clearWidgets()

      const cardX = 48
      const cardY = 108
      const cardW = 384
      const textX = cardX + 14
      const textW = cardW - 28
      const bodyH = this.measureBodyHeight(this.state.bodyText, textW)
      const speakY = cardY + bodyH + 16
      const rowY = speakY + 90
      const timeY = rowY + 66
      const pageH = Math.max(SCREEN.SIZE, timeY + 46)

      this.addWidget(widget.FILL_RECT, {
        x: 0,
        y: 0,
        w: SCREEN.SIZE,
        h: pageH,
        color: COLORS.BG,
      })

      this.addWidget(widget.TEXT, {
        x: 80,
        y: 34,
        w: 320,
        h: 34,
        color: COLORS.ACCENT,
        text_size: 26,
        align_h: align.CENTER_H,
        align_v: align.CENTER_V,
        text: 'Muse Connector',
      })

      this.state.statusWidget = this.addWidget(widget.TEXT, {
        x: 90,
        y: 68,
        w: 300,
        h: 32,
        color: this.state.statusColor,
        text_size: 22,
        align_h: align.CENTER_H,
        align_v: align.CENTER_V,
        text_style: text_style.ELLIPSIS,
        text: this.state.statusText,
      })

      this.state.bodyCardWidget = this.addWidget(widget.FILL_RECT, {
        x: cardX,
        y: cardY,
        w: cardW,
        h: bodyH,
        radius: 18,
        color: COLORS.CARD,
      })

      this.state.bodyWidget = this.addWidget(widget.TEXT, {
        x: textX,
        y: cardY + 10,
        w: textW,
        h: bodyH - 20,
        color: this.state.bodyColor,
        text_size: 22,
        align_h: align.LEFT,
        align_v: align.TOP,
        text_style: text_style.WRAP,
        text: this.state.bodyText,
      })

      this.addWidget(widget.BUTTON, {
        x: 90,
        y: speakY,
        w: 300,
        h: 76,
        radius: 38,
        normal_color: COLORS.TEAL,
        press_color: COLORS.TEAL_PRESSED,
        color: COLORS.WHITE,
        text_size: 32,
        text: 'Speak',
        click_func: () => {
          this.openInput(inputType.VOICE)
        },
      })

      this.addWidget(widget.BUTTON, {
        x: 80,
        y: rowY,
        w: 152,
        h: 56,
        radius: 28,
        normal_color: COLORS.SURFACE,
        press_color: COLORS.SURFACE_PRESSED,
        color: COLORS.WHITE,
        text_size: 24,
        text: 'Type',
        click_func: () => {
          this.openInput(inputType.CHAR)
        },
      })

      this.addWidget(widget.BUTTON, {
        x: 248,
        y: rowY,
        w: 152,
        h: 56,
        radius: 28,
        normal_color: COLORS.SURFACE,
        press_color: COLORS.SURFACE_PRESSED,
        color: COLORS.WHITE,
        text_size: 24,
        text: 'Ping',
        click_func: () => {
          this.sendPing()
        },
      })

      if (this.state.lastReplyTime) {
        this.addWidget(widget.TEXT, {
          x: 120,
          y: timeY,
          w: 240,
          h: 26,
          color: COLORS.MUTED,
          text_size: 18,
          align_h: align.CENTER_H,
          align_v: align.CENTER_V,
          text: `Last reply: ${this.state.lastReplyTime}`,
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
              this.updateView('Ready', COLORS.WARN, 'Empty text. Tap Speak or Type to try again.', COLORS.WARN)
              return
            }
            const clipped = text.length > LIMITS.MAX_PROMPT_CHARS
              ? text.slice(0, LIMITS.MAX_PROMPT_CHARS)
              : text
            this.sendPrompt(clipped)
          },
          onCancel: () => {
            this.closeKeyboard()
            this.setStatusOnly('Ready', COLORS.OK)
          },
        })
      } catch {
        this.state.keyboardOpen = false
        const msg = mode === inputType.VOICE
          ? 'Voice input unavailable. Tap Type.'
          : 'Keyboard unavailable.'
        this.updateView('Ready', COLORS.ERROR, msg, COLORS.ERROR)
        this.vibrate(VIBRATOR_SCENE_SHORT_MIDDLE)
      }
    },

    async sendPing() {
      if (this.state.busy) return
      const token = this.state.requestToken + 1
      this.state.requestToken = token
      this.state.busy = true
      this.setStatusOnly('Pinging...', COLORS.ACCENT)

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
          this.updateView('Ready', COLORS.OK, note, res.configured ? COLORS.OK : COLORS.WARN)
          this.vibrate(VIBRATOR_SCENE_SHORT_LIGHT)
        } else {
          const errMsg = res && res.error ? res.error : 'Ping failed'
          this.updateView('Ready', COLORS.ERROR, `Error: ${errMsg}`, COLORS.ERROR)
          this.vibrate(VIBRATOR_SCENE_SHORT_MIDDLE)
        }
      } catch (err) {
        if (this.state.destroyed || this.state.requestToken !== token) return
        this.state.busy = false
        const errMsg = err && err.message ? err.message : 'Phone unreachable'
        this.updateView('Ready', COLORS.ERROR, `Error: ${errMsg}`, COLORS.ERROR)
        this.vibrate(VIBRATOR_SCENE_SHORT_MIDDLE)
      }
    },

    async sendPrompt(text) {
      if (this.state.busy) return
      const token = this.state.requestToken + 1
      this.state.requestToken = token
      this.state.busy = true
      this.state.lastReplyTime = ''
      this.keepScreenAwake()
      this.updateView('Sending...', COLORS.ACCENT, `You: ${text}`, COLORS.MUTED)

      try {
        const res = await this.request(
          { method: METHODS.PROMPT, params: { text } },
          { timeout: TIMING.REQUEST_TIMEOUT_MS },
        )
        if (this.state.destroyed || this.state.requestToken !== token) return

        this.state.busy = false
        this.restoreDisplay()

        if (res && res.ok) {
          const reply = typeof res.reply === 'string' && res.reply.trim()
            ? res.reply
            : '(Empty reply)'
          this.state.lastReplyTime = this.formatTimeNow()
          this.updateView('Ready', COLORS.OK, reply, COLORS.WHITE)
          this.vibrate(VIBRATOR_SCENE_SHORT_LIGHT)
        } else {
          const errMsg = res && res.error ? res.error : 'Request failed'
          this.updateView('Ready', COLORS.ERROR, `Error: ${errMsg}`, COLORS.ERROR)
          this.vibrate(VIBRATOR_SCENE_NOTIFICATION)
        }
      } catch (err) {
        if (this.state.destroyed || this.state.requestToken !== token) return
        this.state.busy = false
        this.restoreDisplay()
        const errMsg = err && err.message ? err.message : 'Phone unreachable'
        this.updateView('Ready', COLORS.ERROR, `Error: ${errMsg}`, COLORS.ERROR)
        this.vibrate(VIBRATOR_SCENE_NOTIFICATION)
      }
    },
  }),
)
