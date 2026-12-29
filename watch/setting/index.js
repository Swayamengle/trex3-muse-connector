import { SETTINGS_KEYS } from '../utils/constants.js'

function maskToken(token) {
  const clean = typeof token === 'string' ? token.trim() : ''
  if (!clean) return 'Not set'
  if (clean.length <= 4) return '••••'
  return `••••${clean.slice(-4)}`
}

function rowText(text, style = {}) {
  return View(
    {
      style: {
        marginBottom: '4px',
      },
    },
    [
      Text(
        {
          style: {
            fontSize: '12px',
            color: '#475569',
            lineHeight: '18px',
            ...style,
          },
        },
        text,
      ),
    ],
  )
}

const CLEAR_CONFIRM_WINDOW_MS = 5000

AppSettingsPage({
  build(props) {
    const relayUrl = props.settingsStorage.getItem(SETTINGS_KEYS.RELAY_URL) || ''
    const relayToken = props.settingsStorage.getItem(SETTINGS_KEYS.RELAY_TOKEN) || ''
    const pairCode = props.settingsStorage.getItem(SETTINGS_KEYS.PAIR_CODE) || ''
    const pairStatus = props.settingsStorage.getItem(SETTINGS_KEYS.PAIR_STATUS) || ''
    const clearArmedRaw = props.settingsStorage.getItem(SETTINGS_KEYS.CLEAR_TOKEN_ARMED_AT) || ''
    const clearArmedAt = Number(clearArmedRaw) || 0
    const isClearArmed = clearArmedAt > 0 && (Date.now() - clearArmedAt) < CLEAR_CONFIRM_WINDOW_MS
    const hasUrl = relayUrl.trim().length > 0
    const hasToken = relayToken.trim().length > 0
    const configured = hasUrl && hasToken

    const pairCardChildren = [
      rowText('Quick Pair (recommended)', {
        fontSize: '14px',
        fontWeight: 'bold',
        color: '#0f172a',
        marginBottom: '6px',
      }),
      rowText('1. Open MuseConnector.exe → Pair Phone (QR)'),
      rowText('2. Scan with phone Camera & tap Confirm This Phone'),
      rowText('3. Tap Send config in exe, then tap Auto-fill below', { marginBottom: '10px' }),

      Button({
        label: 'Auto-fill',
        style: {
          width: '100%',
          height: '42px',
          fontSize: '15px',
          fontWeight: 'bold',
          borderRadius: '10px',
          backgroundColor: '#0f766e',
          color: '#ffffff',
          marginBottom: '10px',
        },
        onClick: () => {
          props.settingsStorage.setItem(SETTINGS_KEYS.PAIR_STATUS, 'Fetching config...')
          props.settingsStorage.setItem(
            SETTINGS_KEYS.PAIR_AUTOFILL_REQUEST,
            JSON.stringify({ relayUrl: relayUrl.trim(), ts: Date.now() }),
          )
        },
      }),

      rowText('Or paste pairing link / code (fallback)', {
        fontSize: '11px',
        color: '#64748b',
        marginBottom: '6px',
      }),

      View(
        {
          style: {
            backgroundColor: '#ffffff',
            borderRadius: '8px',
            border: '1px solid #cbd5e1',
            padding: '2px 8px',
            marginBottom: '8px',
          },
        },
        [
          TextInput({
            label: 'Pairing Link or Code',
            placeholder: 'Paste link from QR or XXXX-XXXX',
            value: pairCode,
            settingsKey: SETTINGS_KEYS.PAIR_CODE,
            labelStyle: {
              fontSize: '12px',
              color: '#334155',
              fontWeight: 'bold',
            },
            subStyle: {
              color: '#0f172a',
              fontSize: '13px',
            },
            onChange: (value) => {
              props.settingsStorage.setItem(
                SETTINGS_KEYS.PAIR_CODE,
                typeof value === 'string' ? value.trim() : '',
              )
            },
          }),
        ],
      ),

      Button({
        label: 'Pair with Code',
        style: {
          width: '100%',
          height: '36px',
          fontSize: '13px',
          fontWeight: 'bold',
          borderRadius: '8px',
          backgroundColor: '#e2e8f0',
          color: '#0f172a',
        },
        onClick: () => {
          const raw = props.settingsStorage.getItem(SETTINGS_KEYS.PAIR_CODE) || ''
          if (!raw.trim()) {
            props.settingsStorage.setItem(SETTINGS_KEYS.PAIR_STATUS, 'Paste pairing link or code first.')
            return
          }
          props.settingsStorage.setItem(SETTINGS_KEYS.PAIR_STATUS, 'Pairing...')
          props.settingsStorage.setItem(
            SETTINGS_KEYS.PAIR_REQUEST,
            JSON.stringify({ input: raw.trim(), ts: Date.now() }),
          )
        },
      }),
    ]

    if (pairStatus) {
      const isOk = pairStatus.startsWith('Paired!')
      const isErr = pairStatus.startsWith('Pair failed')
        || pairStatus.startsWith('Auto-fill failed')
        || pairStatus.startsWith('Paste ')
      pairCardChildren.push(
        View(
          {
            style: {
              marginTop: '8px',
            },
          },
          [
            Text(
              {
                style: {
                  fontSize: '12px',
                  fontWeight: 'bold',
                  color: isOk ? '#0f766e' : isErr ? '#b91c1c' : '#0284c7',
                },
              },
              pairStatus,
            ),
          ],
        ),
      )
    }

    const manualChildren = [
      rowText('Manual setup (fallback)', {
        fontSize: '13px',
        fontWeight: 'bold',
        color: '#475569',
        marginBottom: '8px',
      }),

      View(
        {
          style: {
            backgroundColor: '#ffffff',
            borderRadius: '8px',
            border: '1px solid #e2e8f0',
            padding: '2px 8px',
            marginBottom: '8px',
          },
        },
        [
          TextInput({
            label: 'Relay URL',
            placeholder: 'https://your-relay.example.com',
            value: relayUrl,
            settingsKey: SETTINGS_KEYS.RELAY_URL,
            labelStyle: {
              fontSize: '12px',
              color: '#475569',
              fontWeight: 'bold',
            },
            subStyle: {
              color: '#0f172a',
              fontSize: '13px',
            },
            onChange: (value) => {
              props.settingsStorage.setItem(
                SETTINGS_KEYS.RELAY_URL,
                typeof value === 'string' ? value.trim() : '',
              )
            },
          }),
        ],
      ),

      View(
        {
          style: {
            backgroundColor: '#ffffff',
            borderRadius: '8px',
            border: '1px solid #e2e8f0',
            padding: '2px 8px',
            marginBottom: '4px',
          },
        },
        [
          TextInput({
            label: hasToken ? `Relay Token (${maskToken(relayToken)})` : 'Relay Token',
            placeholder: hasToken ? 'Saved — enter new token to replace' : 'Paste RELAY_TOKEN',
            value: '',
            labelStyle: {
              fontSize: '12px',
              color: '#475569',
              fontWeight: 'bold',
            },
            subStyle: {
              color: '#0f172a',
              fontSize: '13px',
            },
            onChange: (value) => {
              const trimmed = typeof value === 'string' ? value.trim() : ''
              if (trimmed.length > 0) {
                props.settingsStorage.setItem(SETTINGS_KEYS.RELAY_TOKEN, trimmed)
              }
            },
          }),
        ],
      ),

      rowText('Secret bearer token — stays encrypted on your phone.', {
        fontSize: '11px',
        color: '#64748b',
        marginBottom: hasToken ? '8px' : '0px',
      }),
    ]

    if (hasToken) {
      manualChildren.push(
        View(
          {
            style: {
              display: 'flex',
              flexDirection: 'row',
              justifyContent: 'flex-end',
              marginTop: '4px',
            },
          },
          [
            Button({
              label: isClearArmed ? 'Tap again to confirm clear' : 'Clear Saved Token',
              style: {
                height: '28px',
                padding: '0 10px',
                fontSize: '11px',
                fontWeight: isClearArmed ? 'bold' : 'normal',
                borderRadius: '6px',
                backgroundColor: isClearArmed ? '#dc2626' : '#fee2e2',
                color: isClearArmed ? '#ffffff' : '#991b1b',
              },
              onClick: () => {
                const armed = Number(props.settingsStorage.getItem(SETTINGS_KEYS.CLEAR_TOKEN_ARMED_AT) || '0')
                const now = Date.now()
                if (armed > 0 && (now - armed) < CLEAR_CONFIRM_WINDOW_MS) {
                  props.settingsStorage.removeItem(SETTINGS_KEYS.RELAY_TOKEN)
                  props.settingsStorage.removeItem(SETTINGS_KEYS.CLEAR_TOKEN_ARMED_AT)
                } else {
                  props.settingsStorage.setItem(SETTINGS_KEYS.CLEAR_TOKEN_ARMED_AT, String(now))
                  // Auto-reset confirmation state after timeout if user does not tap again.
                  setTimeout(() => {
                    const current = Number(props.settingsStorage.getItem(SETTINGS_KEYS.CLEAR_TOKEN_ARMED_AT) || '0')
                    if (current === now) {
                      props.settingsStorage.removeItem(SETTINGS_KEYS.CLEAR_TOKEN_ARMED_AT)
                    }
                  }, CLEAR_CONFIRM_WINDOW_MS)
                }
              },
            }),
          ],
        ),
      )
    }

    return Section(
      {},
      [
        // Header block (separate Views so title and subtitle never collide)
        View(
          {
            style: {
              display: 'flex',
              flexDirection: 'column',
              padding: '16px 16px 10px',
            },
          },
          [
            View(
              { style: { marginBottom: '4px' } },
              [
                Text(
                  {
                    style: {
                      fontSize: '21px',
                      fontWeight: 'bold',
                      color: '#0f172a',
                    },
                  },
                  'Muse Connector',
                ),
              ],
            ),
            View(
              {},
              [
                Text(
                  {
                    style: {
                      fontSize: '13px',
                      color: '#64748b',
                    },
                  },
                  'Amazfit T-Rex 3 voice bridge to Muse',
                ),
              ],
            ),
          ],
        ),

        // Status pill
        View(
          {
            style: {
              padding: '8px 14px',
              margin: '0 16px 12px',
              borderRadius: '999px',
              backgroundColor: configured ? '#e6f4f1' : '#fef2f2',
            },
          },
          [
            Text(
              {
                style: {
                  fontSize: '13px',
                  fontWeight: 'bold',
                  color: configured ? '#0f766e' : '#b91c1c',
                },
              },
              configured
                ? `Configured  •  Token ${maskToken(relayToken)}`
                : 'Not configured',
            ),
          ],
        ),

        // Primary Quick Pair card
        View(
          {
            style: {
              margin: '0 16px 12px',
              padding: '12px 14px',
              borderRadius: '12px',
              backgroundColor: '#f8fafc',
              border: '1px solid #cbd5e1',
            },
          },
          pairCardChildren,
        ),

        // Secondary Manual Setup card
        View(
          {
            style: {
              margin: '0 16px 12px',
              padding: '12px 14px',
              borderRadius: '12px',
              backgroundColor: '#f1f5f9',
              border: '1px solid #e2e8f0',
            },
          },
          manualChildren,
        ),

        // Footer notes
        View(
          {
            style: {
              padding: '0 16px 16px',
            },
          },
          [
            rowText('Phone can stay locked while bridging.', {
              fontSize: '11px',
              color: '#64748b',
            }),
            rowText('Keep Bluetooth connected between watch and phone.', {
              fontSize: '11px',
              color: '#64748b',
            }),
            rowText('Zepp OS settings cannot open the camera directly, so scan in your phone Camera app.', {
              fontSize: '11px',
              color: '#94a3b8',
              marginBottom: '0px',
            }),
          ],
        ),
      ],
    )
  },
})
