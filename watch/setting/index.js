import { SETTINGS_KEYS } from '../utils/constants.js'

AppSettingsPage({
  build(props) {
    const relayUrl = props.settingsStorage.getItem(SETTINGS_KEYS.RELAY_URL) || ''
    const relayToken = props.settingsStorage.getItem(SETTINGS_KEYS.RELAY_TOKEN) || ''
    const hasUrl = relayUrl.trim().length > 0
    const hasToken = relayToken.trim().length > 0
    const ready = hasUrl && hasToken

    return Section(
      {
        title: 'Muse Connector Relay',
      },
      [
        View(
          {
            style: {
              padding: '12px 16px',
              marginBottom: '8px',
              borderRadius: '10px',
              backgroundColor: ready ? '#e6f4f1' : '#fff4e5',
            },
          },
          [
            Text(
              {
                style: {
                  fontSize: '14px',
                  fontWeight: 'bold',
                  color: ready ? '#0f766e' : '#b45309',
                },
              },
              ready
                ? 'Configured. Tap Ping on your watch to test.'
                : 'Set relay URL and token in Zepp app settings.',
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
              padding: '12px 16px',
            },
          },
          [
            Text(
              {
                style: {
                  fontSize: '12px',
                  color: '#64748b',
                  lineHeight: '18px',
                },
              },
              'Your relay token stays on your phone in Zepp app storage and is never embedded in the watch app code. Keep Bluetooth connected; the phone can stay locked.',
            ),
          ],
        ),
      ],
    )
  },
})
