// Claude Code's own limit menu cannot be extended, so this adds a row above the prompt instead:
// when the Claude limit is reached it offers "Switch to Instinct"; /instinct does the same at any time.
// It only talks to the local bridge. The session must run through it (claude-auto.ps1 sets that up).
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Mode } from '../types'

const mode = atom({ plugin: 'instinct-switch', key: 'mode' } as const, 'claude' as Mode)
const BRIDGE = 'http://127.0.0.1:8787'
const NOT_ROUTED = 'This session does not go through the Instinct bridge. Exit and run: claude-auto.ps1 -Continue'

async function setInstinct($: EngineInterface, on: boolean): Promise<string> {
  const base = await $.env.get('ANTHROPIC_BASE_URL')
  const key = await $.env.get('WA_BRIDGE_KEY')
  if (!base?.startsWith(BRIDGE + '/fallback') || !key) return NOT_ROUTED
  try {
    const res = await $.http.fetch(BRIDGE + '/fallback-switch', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wa-key': key },
      body: JSON.stringify({ on }),
    })
    if (!res.ok) return `The bridge refused the switch (${res.status}).`
    await update($, mode, () => (on ? 'instinct' : 'claude') as Mode)
    return on
      ? 'Switched to Instinct. Send your message again to continue. Everything in this conversation now goes to Instinct.'
      : 'Back to Claude.'
  } catch {
    return 'The Instinct bridge is not running. Start it with: npm start'
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'instinct',
      description: 'Switch this session to Instinct (on), back to Claude (off)',
    })

    return next(e)
  })

  on('command.run', { command: 'instinct' }, async ($, e) => ({
    text: await setInstinct($, e.args.trim() !== 'off'),
  }))

  on('classic.StopFailure', async ($, e, next) => {
    if (e.error === 'rate_limit' || e.error === 'billing_error') {
      await update($, mode, m => (m === 'instinct' ? m : 'limit'))
    }

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const now = await read($, mode)
    if (e.props.hasSurvey || now === 'claude') return next(e)

    const { Box, Button, Text } = $.ui.resolve(e)
    const press = (to: boolean) => async () => $.ui.toast(await setInstinct($, to))

    return now === 'limit' ? (
      <Box>
        <Text>Claude limit reached. </Text>
        <Button key="switch" label="Switch to Instinct" onPress={press(true)} />
        <Text> </Text>
        <Button key="hide" label="Not now" onPress={() => update($, mode, () => 'claude' as Mode)} />
      </Box>
    ) : (
      <Box>
        <Text>Running on Instinct. </Text>
        <Button key="back" label="Back to Claude" onPress={press(false)} />
      </Box>
    )
  })
}
