// 用真实 Chrome（headless）+ CDP 打开 DSH Web UI，强制浅色偏好，截动作行与设置面板。
// 只依赖 Node 24 自带的 fetch / WebSocket。
const fs = require('fs')
const path = require('path')

const CDP_PORT = 9555
const TOKEN_URL = process.env.SHOT_URL || ''
const OUT_DIR = process.env.OUT_DIR || 'D:/dsh/tmp/20261130-dsh-button-slim'
const SCHEME = process.env.SCHEME || 'light'

async function wsUrl() {
  const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)
  const list = await res.json()
  const page = list.find((t) => t.type === 'page')
  if (!page) throw new Error('no page target')
  return page.webSocketDebuggerUrl
}

function connect(url) {
  const ws = new WebSocket(url)
  let seq = 0
  const pending = new Map()
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data))
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(JSON.stringify(msg.error)))
      else resolve(msg.result)
    }
  })
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve)
    ws.addEventListener('error', reject)
  })
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
  return { ready, send, close: () => ws.close() }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function evalJs(send, expression) {
  const { result } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  return result?.value
}

async function waitFor(send, expression, timeoutMs = 20000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const ok = await evalJs(send, expression)
    if (ok) return true
    await sleep(100)
  }
  return false
}

async function main() {
  const { ready, send, close } = connect(await wsUrl())
  await ready
  await send('Page.enable')
  await send('Runtime.enable')
  // 强制浅色偏好
  await send('Emulation.setEmulatedMedia', { media: '', features: [{ name: 'prefers-color-scheme', value: SCHEME }] })
  await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 2, mobile: false })
  await send('Page.navigate', { url: TOKEN_URL })
  await sleep(1500)

  // 等 dsh-button 动作行出现
  const gotBar = await waitFor(send, `document.querySelectorAll('.dsh-custom-action').length >= 3`)
  const scheme = await evalJs(send, `({ light: matchMedia('(prefers-color-scheme: light)').matches, html: document.documentElement.getAttribute('style') || '' })`)

  const shot = async (name) => {
    const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true })
    fs.writeFileSync(path.join(OUT_DIR, name), Buffer.from(data, 'base64'))
    return name
  }

  await shot(`cdp-full-${SCHEME}.png`)

  // 动作行元素截图（.dsh-custom-action 的公共父节点）
  // 整个输入框（输入区 + 动作行），不是只截按钮那一行
  const barRect = await evalJs(send, `(() => {
    const manage = document.querySelector('.dsh-custom-manage')
    const acts = [...document.querySelectorAll('.dsh-custom-action')]
    if (!manage || !acts.length) return null
    let el = manage.parentElement
    while (el && el !== document.body) {
      const hasInput = el.querySelector('textarea, [contenteditable="true"], .cm-content, [contenteditable]')
      const r = el.getBoundingClientRect()
      if (hasInput && r.width > 600) break
      el = el.parentElement
    }
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.max(0, Math.floor(r.x - 6)), y: Math.max(0, Math.floor(r.y - 6)), width: Math.ceil(r.width + 12), height: Math.ceil(r.height + 12) }
  })()`)
  if (barRect) {
    const { data } = await send('Page.captureScreenshot', { format: 'png', clip: { ...barRect, scale: 1 } })
    fs.writeFileSync(path.join(OUT_DIR, `cdp-bar-${SCHEME}.png`), Buffer.from(data, 'base64'))
  }

  // 打开设置面板
  await evalJs(send, `(() => { const b = document.querySelector('.dsh-custom-manage'); if (b) b.click(); return !!b })()`)
  const gotPanel = await waitFor(send, `!!document.querySelector('.dsh-custom-editor-panel')`, 5000)
  await sleep(400)
  const panelRect = await evalJs(send, `(() => {
    const el = document.querySelector('.dsh-custom-editor-panel')
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.floor(r.x), y: Math.floor(r.y), width: Math.ceil(r.width), height: Math.ceil(r.height) }
  })()`)
  if (panelRect) {
    const { data } = await send('Page.captureScreenshot', { format: 'png', clip: { ...panelRect, scale: 1 } })
    fs.writeFileSync(path.join(OUT_DIR, `cdp-panel-${SCHEME}.png`), Buffer.from(data, 'base64'))
  }

  console.log(JSON.stringify({ gotBar, scheme, barRect, gotPanel, panelRect, dpr: 2 }))
  close()
}

main().catch((error) => { console.error('FAIL', error); process.exit(1) })
