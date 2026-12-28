import { SETTINGS_KEYS } from '../utils/constants.js'

AppSettingsPage({
  build(props) {
    const relayUrl = props.settingsStorage.getItem(SETTINGS_KEYS.RELAY_URL) || ''
    const relayToken = props.settingsStorage.getItem(SETTINGS_KEYS.RELAY_TOKEN) || ''
    const hasUrl = relayUrl.trim().length > 0
    const hasToken = relayToken.trim().length > 0
    const configured = hasUrl && hasToken

    return Section(
      {},
      [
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
              'Your phone can stay locked while bridging. Keep Bluetooth connected between your watch and phone.',
            ),
          ],
        ),
      ],
    )
  },
})
