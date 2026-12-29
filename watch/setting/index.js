import { SETTINGS_KEYS } from '../utils/constants.js'

AppSettingsPage({
  build(props) {
    const relayUrl = props.settingsStorage.getItem(SETTINGS_KEYS.RELAY_URL) || ''
    const relayToken = props.settingsStorage.getItem(SETTINGS_KEYS.RELAY_TOKEN) || ''
    const pairCode = props.settingsStorage.getItem(SETTINGS_KEYS.PAIR_CODE) || ''
    const pairStatus = props.settingsStorage.getItem(SETTINGS_KEYS.PAIR_STATUS) || ''
    const hasUrl = relayUrl.trim().length > 0
    const hasToken = relayToken.trim().length > 0
    const configured = hasUrl && hasToken

    const children = [
      View(
        {
          style: {
            padding: '14px 16px 10px',
          },
        },
        [
          Text(
            {
              style: {
                fontSize: '20px',
                fontWeight: 'bold',
                color: '#0f172a',
                marginBottom: '4px',
              },
            },
            'Muse Connector',
          ),
          Text(
            {
              style: {
                fontSize: '13px',
                color: '#64748b',
              },
            },
            'Voice bridge from Amazfit T-Rex 3 to Muse',
          ),
        ],
      ),

      View(
        {
          style: {
            padding: '10px 14px',
            margin: '0 16px 12px',
            borderRadius: '10px',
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
            configured ? 'Configured' : 'Not configured',
          ),
        ],
      ),

      View(
        {
          style: {
            padding: '6px 16px 4px',
          },
        },
        [
          Text(
            {
              style: {
                fontSize: '14px',
                fontWeight: 'bold',
                color: '#0f172a',
                marginBottom: '6px',
              },
            },
            'Quick Pair (scan with phone Camera app)',
          ),
          Text(
            {
              style: {
                fontSize: '12px',
                color: '#475569',
                lineHeight: '18px',
              },
            },
            'Zepp OS settings cannot open the camera directly:\n1. Open your phone Camera app and scan the QR shown in MuseConnector.exe.\n2. Tap the link that opens, then tap Copy Pairing Link.\n3. Paste it below and tap Pair.',
          ),
        ],
      ),

      TextInput({
        label: 'Pairing Link or Code',
        placeholder: 'Paste link from QR or XXXX-XXXX',
        value: pairCode,
        settingsKey: SETTINGS_KEYS.PAIR_CODE,
        subStyle: {
          color: '#64748b',
          fontSize: '12px',
        },
        onChange: (value) => {
          props.settingsStorage.setItem(
            SETTINGS_KEYS.PAIR_CODE,
            typeof value === 'string' ? value.trim() : '',
          )
        },
      }),

      View(
        {
          style: {
            padding: '4px 16px 10px',
          },
        },
        [
          Button({
            label: 'Pair',
            style: {
              fontSize: '15px',
              fontWeight: 'bold',
              borderRadius: '10px',
              backgroundColor: '#0f766e',
              color: '#ffffff',
            },
            onClick: () => {
              const raw = props.settingsStorage.getItem(SETTINGS_KEYS.PAIR_CODE) || ''
              if (!raw.trim()) {
                props.settingsStorage.setItem(SETTINGS_KEYS.PAIR_STATUS, 'Paste pairing link or code first.')
                return
              }
              props.settingsStorage.setItem(
                SETTINGS_KEYS.PAIR_STATUS,
                'Pairing...',
              )
              props.settingsStorage.setItem(
                SETTINGS_KEYS.PAIR_REQUEST,
                JSON.stringify({ input: raw.trim(), ts: Date.now() }),
              )
            },
          }),
        ],
      ),
    ]

    if (pairStatus) {
      const isOk = pairStatus.startsWith('Paired!')
      const isErr = pairStatus.startsWith('Pair failed') || pairStatus.startsWith('Paste ')
      children.push(
        View(
          {
            style: {
              padding: '0 16px 12px',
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

    children.push(
      View(
        {
          style: {
            padding: '8px 16px 2px',
            borderTop: '1px solid #e2e8f0',
          },
        },
        [
          Text(
            {
              style: {
                fontSize: '14px',
                fontWeight: 'bold',
                color: '#0f172a',
              },
            },
            'Manual setup (fallback)',
          ),
        ],
      ),

      TextInput({
        label: 'Relay URL',
        placeholder: 'https://your-relay.example.com',
        value: relayUrl,
        settingsKey: SETTINGS_KEYS.RELAY_URL,
        subStyle: {
          color: '#64748b',
          fontSize: '12px',
        },
        onChange: (value) => {
          props.settingsStorage.setItem(
            SETTINGS_KEYS.RELAY_URL,
            typeof value === 'string' ? value.trim() : '',
          )
        },
      }),

      View(
        {
          style: {
            padding: '0 16px 12px',
          },
        },
        [
          Text(
            {
              style: {
                fontSize: '12px',
                color: '#64748b',
              },
            },
            'Cloud relay address (https://...).',
          ),
        ],
      ),

      TextInput({
        label: 'Relay Token',
        placeholder: 'Paste RELAY_TOKEN',
        value: relayToken,
        settingsKey: SETTINGS_KEYS.RELAY_TOKEN,
        subStyle: {
          color: '#64748b',
          fontSize: '12px',
        },
        onChange: (value) => {
          props.settingsStorage.setItem(
            SETTINGS_KEYS.RELAY_TOKEN,
            typeof value === 'string' ? value.trim() : '',
          )
        },
      }),

      View(
        {
          style: {
            padding: '0 16px 14px',
          },
        },
        [
          Text(
            {
              style: {
                fontSize: '12px',
                color: '#64748b',
                marginBottom: '10px',
              },
            },
            'Secret bearer token — stays on your phone.',
          ),
          Text(
            {
              style: {
                fontSize: '12px',
                color: '#475569',
                lineHeight: '18px',
              },
            },
            'Your phone can stay locked while bridging. Keep Bluetooth connected between your watch and phone. Zepp OS requires this small settings step because mobile browsers cannot write directly into Zepp storage.',
          ),
        ],
      ),
    )

    return Section({}, children)
  },
})
