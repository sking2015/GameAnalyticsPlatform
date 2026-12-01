import type { DeviceInfo, PlatformAdapter, Request } from '../src/types'

export function createBrowserAdapter(deviceInfo?: () => DeviceInfo): PlatformAdapter {
  return {
    storage: {
      get: key => window.localStorage.getItem(key),
      set: (key, value) => window.localStorage.setItem(key, value),
    },
    createId() {
      const bytes = new Uint8Array(16)
      window.crypto.getRandomValues(bytes)
      bytes[6] = (bytes[6] & 15) | 64
      bytes[8] = (bytes[8] & 63) | 128
      let id = ''
      for (let i = 0; i < bytes.length; i++) {
        if (i === 4 || i === 6 || i === 8 || i === 10) id += '-'
        id += ('0' + bytes[i].toString(16)).slice(-2)
      }
      return id
    },
    now: () => Date.now(),
    monotonicNow: () => window.performance.now(),
    random: () => Math.random(),
    isOnline: () => window.navigator.onLine !== false,
    schedule(callback, delayMs) {
      const timer = window.setTimeout(callback, delayMs)
      return () => window.clearTimeout(timer)
    },
    async request(request: Request) {
      const controller = new AbortController()
      const timer = window.setTimeout(() => controller.abort(), request.timeoutMs)
      try {
        const response = await window.fetch(request.url, {
          method: request.method, body: request.body, headers: request.headers,
          signal: controller.signal, credentials: 'omit', redirect: 'error',
        })
        return {
          status: response.status, body: await response.text(),
          headers: { 'Retry-After': response.headers.get('Retry-After') || undefined },
        }
      } finally {
        window.clearTimeout(timer)
      }
    },
    deviceInfo,
    log: code => window.console.debug('[GameAnalytics]', code),
  }
}
