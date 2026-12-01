import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { createAnalytics } from '../build/src/index.js'

const send = process.argv.includes('--send')
const baseUrl = process.env.SDK_SMOKE_URL
const gameId = process.env.SDK_SMOKE_GAME
const ingestToken = process.env.SDK_SMOKE_TOKEN

async function main() {
  const target = new URL(baseUrl || '')
  if (target.protocol !== 'https:' || target.username || target.password || target.search || target.hash ||
      !gameId || !ingestToken || /[^\x21-\x7E]/.test(ingestToken)) {
    throw new Error('Set SDK_SMOKE_URL (HTTPS base URL), SDK_SMOKE_GAME and SDK_SMOKE_TOKEN.')
  }
  const endpoint = target.href.replace(/\/+$/, '') + '/api/v1/events/batch'

  async function request(url, headers, body, timeoutMs) {
    const response = await fetch(url, {
      method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
    })
    const payload = await response.json().catch(() => null)
    const message = payload?.error
    const known = message === 'invalid ingest credentials' || message === 'game_id or environment is not allowed' ||
      message === 'invalid JSON batch' || /^batch must contain 1 to \d+ events$/.test(message ?? '')
    console.log('HTTP ' + response.status + (known ? ' ' + message : ''))
    return { status: response.status, body: payload }
  }

  if (!send) {
    // The server validates the token and game/environment before rejecting an empty batch.
    const result = await request(endpoint, {
      'Content-Type': 'application/json', Authorization: 'Bearer ' + ingestToken,
    }, JSON.stringify({ game_id: gameId, environment: 'production', events: [] }), 5000)
    if (result.status !== 400 || !/^batch must contain 1 to \d+ events$/.test(result.body?.error ?? '')) {
      process.exitCode = 1
      return
    }
    console.log('Production token, game and environment accepted. No event written.')
    return
  }

  const sdk = createAnalytics({
    baseUrl: target.href, gameId, environment: 'production', ingestToken,
    gameVersion: 'smoke-test', platform: 'sdk-smoke', debug: true,
  }, {
    request: ({ url, headers, body, timeoutMs }) => request(url, headers, body, timeoutMs),
    createId: randomUUID,
    now: Date.now,
    monotonicNow: () => performance.now(),
    schedule(callback, delay) {
      const timer = setTimeout(callback, delay)
      return () => clearTimeout(timer)
    },
    log: code => console.log('SDK ' + code),
  })
  try {
    if (!sdk.track('sdk_smoke_test')) throw new Error('SDK rejected the smoke event locally.')
    const result = await sdk.flush()
    console.log(result)
    if (result.accepted !== 1 || result.pending !== 0) {
      console.log('If the HTTP receipt was lost, check sdk_smoke_test in the event list before retrying.')
      process.exitCode = 1
    }
  } finally {
    sdk.setEnabled(false)
  }
}

main().catch(error => {
  console.error(error.code === 'ERR_INVALID_URL' ? 'Set SDK_SMOKE_URL to an HTTPS base URL.' :
    error.cause?.code || error.message)
  process.exitCode = 1
})
