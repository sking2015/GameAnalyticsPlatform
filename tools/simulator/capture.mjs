import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

async function poll(check, failure) {
  for (let i = 0; i < 80; i++) {
    if (await check()) return
    await delay(150)
  }
  throw new Error(failure)
}

async function withBrowser({ base, credentials, run, port }, profile, check) {
  const browser = spawn(process.env.M1_BROWSER, [
    '--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--remote-debugging-port=${port}`, `--user-data-dir=${path.join(run, 'chrome-' + profile)}`, 'about:blank',
  ], { windowsHide: true, stdio: 'ignore' })
  let browserError
  browser.on('error', error => { browserError = error })
  let socket
  try {
    let target
    await poll(async () => {
      if (browserError) throw browserError
      const response = await fetch(`http://127.0.0.1:${port}/json/list`).catch(() => undefined)
      if (response?.ok) target = (await response.json()).find(tab => tab.type === 'page')
      return target
    }, 'Chrome DevTools endpoint did not start')
    socket = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true })
      socket.addEventListener('error', reject, { once: true })
    })
    let nextId = 0
    const pending = new Map()
    socket.addEventListener('message', event => {
      const { id, result, error } = JSON.parse(event.data)
      if (id && pending.has(id)) {
        const { resolve, reject } = pending.get(id)
        pending.delete(id)
        if (error) reject(new Error(error.message))
        else resolve(result)
      }
    })
    function rpc(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++nextId
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`Chrome DevTools timeout: ${method}`))
        }, 10_000)
        pending.set(id, {
          resolve: result => { clearTimeout(timer); resolve(result) },
          reject: error => { clearTimeout(timer); reject(error) },
        })
        socket.send(JSON.stringify({ id, method, params }))
      })
    }
    async function evaluate(expression) {
      const result = await rpc('Runtime.evaluate', { expression, returnByValue: true })
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'browser evaluation failed')
      return result.result.value
    }
    await rpc('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1160, deviceScaleFactor: 1, mobile: false })
    await rpc('Page.navigate', { url: base })
    await poll(() => evaluate('location.pathname === "/login" && !!document.querySelector(".login-panel")'), 'login page did not render')
    await evaluate(`(() => {
      for (const [name, value] of Object.entries(${JSON.stringify(credentials)})) {
        const input = document.querySelector('.login-panel input[name="' + name + '"]');
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      document.querySelector(".login-panel button").click();
    })()`)
    await poll(() => evaluate('!!document.querySelector(".indicator.up") && !document.querySelector(".overview .is-loading")'), 'dashboard failed to load')
    await check({ evaluate, rpc })
  } finally {
    socket?.close()
    if (browser.pid && browser.exitCode === null && browser.signalCode === null) {
      const closed = once(browser, 'close')
      browser.kill()
      await closed
    }
  }
}

export async function captureDashboard(options) {
  const { counts, range, run } = options
  await withBrowser(options, counts[0], async ({ evaluate, rpc }) => {
    await evaluate('window.__beforeReload = true')
    await rpc('Page.reload')
    await poll(() => evaluate('!window.__beforeReload && location.pathname === "/" && !!document.querySelector(".indicator.up") && !document.querySelector(".overview .is-loading")'), 'browser session did not survive reload')
    const cards = () => evaluate('[...document.querySelectorAll(".card strong")].map(node => Number(node.textContent))')
    const setRange = (from, to) => evaluate(`(() => {
      const dates = document.querySelectorAll('.date input[type="datetime-local"]');
      for (const [index, value] of ${JSON.stringify([from, to])}.entries()) {
        dates[index].value = value;
        dates[index].dispatchEvent(new Event("input", { bubbles: true }));
      }
      document.querySelector(".filters button").click();
    })()`)
    // The integration fixture uses Asia/Manila (UTC+8).
    const local = utc => new Date(Date.parse(utc) + 8 * 3600000).toISOString().slice(0, 19)
    if ((await cards())[0] !== counts[0]) {
      const roundedEnd = new Date(Math.ceil(Date.parse(range.get('to')) / 1000) * 1000).toISOString()
      await setRange(local(range.get('from')), local(roundedEnd))
      await poll(async () => (await cards())[0] === counts[0], 'expected dashboard counts were not rendered')
    }
    assert.deepEqual(await cards(), counts)
    assert.equal(await evaluate('document.querySelectorAll(".el-table__body tbody tr").length'), counts[0])
    assert.ok(await evaluate(`[...document.querySelectorAll('.el-table__header th')].some(cell => cell.textContent.trim() === '平台')
      && [...document.querySelectorAll('.el-table__body tbody tr')].every(row => row.cells[2].textContent.trim() === 'tiktok')`))
    const screenshot = await rpc('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
    await writeFile(path.join(run, `dashboard-${counts[0]}.png`), Buffer.from(screenshot.data, 'base64'))
    assert.deepEqual(await evaluate(`(() => {
      const option = document.querySelector('.filters select option:first-child')
      return [option.textContent, option.value]
    })()`), ['全部', ''])
    await evaluate(`(() => {
      const game = document.querySelector(".filters select");
      game.value = "";
      game.dispatchEvent(new Event("change", { bubbles: true }));
      document.querySelector(".filters button").click();
    })()`)
    await poll(() => evaluate('!document.querySelector(".filters button:disabled")'), 'all-games request did not finish')
    assert.deepEqual(await cards(), counts)
    await evaluate('document.querySelector(".el-table__body tbody tr td:last-child button").click()')
    await poll(() => evaluate('!!document.querySelector(".el-dialog pre")'), 'property dialog failed to render')
    assert.match(await evaluate('document.querySelector(".el-dialog pre").textContent'), /^\{/)
    await evaluate('document.querySelector(".el-dialog__headerbtn").click()')
    await poll(() => evaluate('!document.querySelector(".el-overlay")?.getClientRects().length'), 'property dialog failed to close')
    await evaluate('document.querySelector(".el-table__body tbody tr td:nth-child(6) button").click()')
    await poll(() => evaluate('document.querySelector(".events h2").textContent === "会话时间线"'), 'session timeline failed to render')
    const sequence = await evaluate('[...document.querySelectorAll(".el-table__body tbody tr td:nth-child(7)")].map(node => Number(node.textContent))')
    assert.deepEqual(sequence, counts[0] === 10 ? [1, 2, 3] : [1, 2, 3, 4])
    const option = value => `[...document.querySelectorAll('[role="option"]')].find(
        node => node.getClientRects().length && node.textContent.trim() === ${JSON.stringify(value)})`
    async function clickArrow(index) {
      const point = await evaluate(`(() => {
        const { x, y, width, height } = document.querySelectorAll('.filter-choice .el-select__caret')[${index}].getBoundingClientRect();
        return { x: x + width / 2, y: y + height / 2 };
      })()`)
      await poll(() => evaluate(
        `document.querySelectorAll('.filter-choice .el-select__caret')[${index}].contains(document.elementFromPoint(${point.x}, ${point.y}))`,
      ), `dropdown arrow ${index} is covered`)
      await rpc('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point })
      await rpc('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point })
      try {
        await poll(() => evaluate(`!!(${option('全部')})`), 'the dropdown did not open with an All option')
      } catch {
        const details = await evaluate(`(() => ({
          target: document.elementFromPoint(${point.x}, ${point.y})?.outerHTML.slice(0, 200),
          expanded: [...document.querySelectorAll('.filter-choice [role="combobox"]')].map(node => node.getAttribute('aria-expanded')),
          options: [...document.querySelectorAll('[role="option"]')].filter(node => node.getClientRects().length).map(node => node.textContent.trim())
        }))()`)
        throw new Error(`Dropdown ${index} failed to open with an All option: ${JSON.stringify(details)}`)
      }
    }
    for (const [index, value] of [[1, 'player-002'], [2, 'session-003'], [3, 'tiktok'], [0, 'app_boot']]) {
      await clickArrow(index)
      const matching = option(value)
      await poll(() => evaluate(`!!(${matching})`), `dropdown option ${value} did not load`)
      if (index === 0 || index === 3) await evaluate(`(${matching}).click()`)
      else await evaluate('document.querySelector(".panel-heading").click()')
    }
    await evaluate('document.querySelector(".filters button").click()')
    await poll(async () => (await cards())[0] === 3, 'event filter failed to update the dashboard')
    assert.deepEqual(await cards(), [3, 2, 3])
    const names = await evaluate('[...document.querySelectorAll(".el-table__body tbody tr td:nth-child(4)")].map(node => node.textContent)')
    assert.deepEqual(names, ['app_boot', 'app_boot', 'app_boot'])
    await setRange(local(range.get('from')), local(new Date(Date.parse(range.get('from')) + 6000).toISOString()))
    await poll(async () => (await cards())[0] === 1, 'datetime selection failed to narrow the dashboard')
    assert.deepEqual(await cards(), [1, 1, 1])
    await clickArrow(0)
    await evaluate(`(${option('全部')}).click(); document.querySelector(".filters button").click()`)
    await poll(async () => (await cards())[0] === 4, 'clearing the filter failed to restore all matching events')
    await evaluate('document.querySelector(".status button").click()')
    await poll(() => evaluate('location.pathname === "/login" && !!document.querySelector(".login-panel")'), 'logout did not return to login')
  })
}

export async function captureAnalytics(options) {
  const { date, game, run } = options
  await withBrowser(options, 'm2', async ({ evaluate, rpc }) => {
    await evaluate('document.querySelector(".dashboard-nav button:nth-child(2)").click()')
    await poll(() => evaluate('!!document.querySelector(".analytics-tabs")'), 'analytics did not load')
    await evaluate(`(() => {
      for (const input of document.querySelectorAll('.analytics input[type="date"]')) {
        input.value = ${JSON.stringify(date)};
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      const game = document.querySelector('.analytics select');
      game.value = ${JSON.stringify(game)};
      game.dispatchEvent(new Event("change", { bubbles: true }));
      document.querySelector(".analytics-filters button").click();
    })()`)
    const eventCount = () => evaluate(`(() => {
      const row = [...document.querySelectorAll('.analytics tbody tr')].find(row => row.cells[0]?.textContent === '事件数量');
      return Number(row?.cells[1].textContent.replaceAll(',', '') ?? 0);
    })()`)
    await poll(async () => (await eventCount()) > 0, 'random analytics data did not render')
    const unfiltered = await eventCount()
    for (const [index, value] of [[0, '1.0.0'], [1, 'tiktok']]) {
      await evaluate(`document.querySelectorAll('.analytics .el-select__caret')[${index}].click()`)
      const options = '[...document.querySelectorAll(\'[role="option"]\')].filter(node => node.getClientRects().length)'
      await poll(() => evaluate(`(${options}).some(node => node.textContent.trim() === '全部')
        && (${options}).some(node => node.textContent.trim() === ${JSON.stringify(value)})`), 'analytics dropdown did not show report-scoped options')
      await evaluate(`(${options}).find(node => node.textContent.trim() === ${JSON.stringify(value)}).click()`)
    }
    await evaluate('document.querySelector(".analytics-filters button").click()')
    await poll(async () => {
      const count = await eventCount()
      return count > 0 && count < unfiltered
    }, 'the version and platform selections did not narrow the report')
    assert.equal(await evaluate('document.querySelector(".analytics .error")?.textContent ?? ""'), '')
    const names = ['数据总览', '启动分析', '新用户转化漏斗', '关卡分析', '异常分析', '广告分析', '用户留存']
    const ids = ['overview', 'startup', 'funnel', 'levels', 'exceptions', 'ads', 'retention']
    for (let i = 0; i < names.length; i++) {
      await evaluate(`document.querySelectorAll(".analytics-tabs button")[${i}].click()`)
      await poll(() => evaluate(`document.querySelector(".analytics-tabs .active")?.textContent === ${JSON.stringify(names[i])}
        && !!document.querySelector(".analytics tbody tr:not(:has(.report-empty))")`), `${names[i]} did not render`)
      const screenshot = await rpc('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
      await writeFile(path.join(run, `m2-${ids[i]}.png`), Buffer.from(screenshot.data, 'base64'))
    }
    await evaluate('document.querySelectorAll(".analytics-tabs button")[4].click()')
    await poll(() => evaluate('!!document.querySelector(".analytics-table .link")'), 'anomaly trace did not render')
    await evaluate('document.querySelectorAll(".analytics-table .link")[1].click()')
    await poll(() => evaluate('document.querySelector(".events h2").textContent === "会话时间线"'), 'analytics session trace did not open')
  })
}
