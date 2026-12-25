/**
 * 自定义按钮 + 预设隐藏：配置读写 + 路由的测试。
 *
 * 覆盖两层：
 *   1. `lib/buttons.js` 的纯函数（校验、hidden、读、原子写）—— 不碰 DSH；
 *   2. `lib/index.js` 注册的 `GET/POST /api/dsh-button/buttons` —— 用假 req/res 直接调 handler。
 * 配置文件全部落在 `mkdtemp` 里，跑完即删；不改用户真实的 `~/.dsh`。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { apply } from '../lib/index.js'
import { apply as applyTools } from '../lib/tools.js'
import { configPath, loadConfig, saveConfig, validateConfig, validateHidden, validatePresets, runButtonsAction, normalizeWorkspacePath, MAX_BUTTONS, MAX_LABEL, MAX_MENU_ITEMS, PRESET_IDS, DEFAULT_BUTTONS, DEFAULT_PRESETS } from '../lib/buttons.js'

const ROUTE = '/api/dsh-button/buttons'

/** 临时目录 + 指向其中 buttons.json 的环境变量，finally 里恢复。 */
async function withConfigFile(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-button-cfg-'))
  const file = join(dir, 'buttons.json')
  const prev = process.env.DSH_BUTTON_CONFIG
  const prevSession = process.env.DSH_SESSION_ID
  process.env.DSH_BUTTON_CONFIG = file
  // 不继承宿主进程的 DSH_SESSION_ID：否则「没传 session」的用例会按真实会话盖章，
  // 测试结果随跑它的环境变（2026-11-23 改按会话存选项后暴露）。
  delete process.env.DSH_SESSION_ID
  try {
    return await fn({ dir, file })
  } finally {
    if (prev === undefined) delete process.env.DSH_BUTTON_CONFIG
    else process.env.DSH_BUTTON_CONFIG = prev
    if (prevSession === undefined) delete process.env.DSH_SESSION_ID
    else process.env.DSH_SESSION_ID = prevSession
    rmSync(dir, { recursive: true, force: true })
  }
}

function fakeReq({ method = 'GET', body = undefined, addr = '127.0.0.1', host = '127.0.0.1:53579', origin } = {}) {
  const text = body === undefined ? '' : JSON.stringify(body)
  return {
    method,
    socket: { remoteAddress: addr },
    headers: { host, ...(origin === undefined ? {} : { origin }) },
    async *[Symbol.asyncIterator]() {
      if (text !== '') yield Buffer.from(text)
    },
  }
}

function fakeRes() {
  const out = { status: 0, headers: null, payload: null }
  return {
    out,
    writeHead(status, headers) {
      out.status = status
      out.headers = headers
    },
    end(buf) {
      out.payload = buf === undefined ? null : JSON.parse(String(buf))
    },
  }
}

/** 一个新宿主交进来的已认证会话（0.2.2-rc.2 起 handler 的第三个参数）。 */
const AUTHENTICATED = Object.freeze({ principal: Object.freeze({ kind: 'owner' }) })

/**
 * 起插件，返回自定义按钮那条路由的 handler。
 *
 * `legacy: true` 模拟老宿主（< 0.2.2-rc.2）：`connection.requestRejection` 还在，由它判准入，
 * `reject` 就是它的结论。默认模拟新宿主：这个**方法已被删除**，准入靠注册时声明的
 * `auth: 'required'`，handler 只会拿到已经通过的 `peer`。
 */
function buttonsHandler({ reject = undefined, legacy = false, peer = AUTHENTICATED } = {}) {
  const routes = new Map()
  const seen = []
  const ctx = {
    effect: (fn) => {
      fn()
      return () => {}
    },
    webServer: {
      register: (opts) => {
        routes.set(opts.path, opts)
        return () => {}
      },
    },
    // 老宿主：准入由 `connection` 服务提供（Host/Origin 栅栏 + 浏览器登录凭证）。
    // 新宿主：`requestRejection` 已删除，`connection` 上不再有这个入口。
    connection: legacy
      ? {
          requestRejection: (req) => {
            seen.push(req)
            return reject
          },
        }
      : {},
  }
  apply(ctx)
  const captured = routes.get(ROUTE)
  assert.ok(captured, `应当注册 ${ROUTE}`)
  assert.equal(captured.kind, 'exact')
  const handler = captured.handler
  // 真宿主会按 `auth` 判完再调 handler，并把它准入的 Peer 传进来；这里默认就按「已准入」调。
  const invoke = (req, res, admitted = peer) => handler(req, res, admitted)
  invoke.seen = seen
  invoke.route = captured
  /* 真宿主没准入时根本不会调 handler；要模拟「没有 Peer」得绕过默认值。 */
  invoke.raw = handler
  return invoke
}

test('validateConfig：接受数组与 {buttons}，去掉首尾空白，hidden 默认空、presets 用默认值', () => {
  assert.deepEqual(validateConfig([{ label: ' 收尾 ', text: ' 收尾 ' }]), {
    ok: true,
    buttons: [{ label: '收尾', text: '收尾', mode: 'send', source: 'static', style: 'secondary', side: 'right' }],
    hidden: [],
    presets: DEFAULT_PRESETS,
    proposals: {},
  })
  assert.deepEqual(validateConfig({ buttons: [{ label: '知识库', text: '用 knowledge-base 查一下' }] }), {
    ok: true,
    buttons: [{ label: '知识库', text: '用 knowledge-base 查一下', mode: 'send', source: 'static', style: 'secondary', side: 'right' }],
    hidden: [],
    presets: DEFAULT_PRESETS,
    proposals: {},
  })
  assert.deepEqual(validateConfig({ buttons: [], hidden: ['continue', 'resend'] }), {
    ok: true,
    buttons: [],
    hidden: ['continue', 'resend'],
    presets: DEFAULT_PRESETS,
    proposals: {},
  })
  // 1.2.x 写的配置没有 mode 字段 = 直接发送（向后兼容）；没有 style 也按 mode 派生
  assert.deepEqual(validateConfig([{ label: '旧', text: '旧' }]).buttons, [{ label: '旧', text: '旧', mode: 'send', source: 'static', style: 'secondary', side: 'right' }])
})

test('validateConfig：外观可选；未知外观明确报错；已删除的 icon 并入标签', () => {
  // 显式写外观：主色 / 警示 / 虚线 都原样保留
  assert.deepEqual(
    validateConfig([{ label: '主', text: 'x', style: 'primary' }, { label: '危', text: 'x', style: 'danger' }, { label: '线', text: 'x', style: 'ghost' }]).buttons,
    [
      { label: '主', text: 'x', mode: 'send', source: 'static', style: 'primary', side: 'right' },
      { label: '危', text: 'x', mode: 'send', source: 'static', style: 'danger', side: 'right' },
      { label: '线', text: 'x', mode: 'send', source: 'static', style: 'ghost', side: 'right' },
    ],
  )
  // 旧配置的 icon（早期开发分支独有）：读入时并进标签，输出不再有 icon 字段
  assert.deepEqual(validateConfig([{ label: '收', text: 'x', icon: ' 🏁 ' }]).buttons, [{ label: '🏁 收', text: 'x', mode: 'send', source: 'static', style: 'secondary', side: 'right' }])
  // 只有图标、没标签时，图标本身就是标签（不留尾随空格）
  assert.deepEqual(validateConfig([{ label: '', text: 'x', icon: '⚡' }]).buttons, [{ label: '⚡', text: 'x', mode: 'send', source: 'static', style: 'secondary', side: 'right' }])
  // 非法 icon 直接忽略（不再因为图标报错）；并入后超长也放弃图标，配置仍合法
  assert.deepEqual(validateConfig([{ label: 'a', text: 'b', icon: '🏁🏁🏁' }]).buttons, [{ label: 'a', text: 'b', mode: 'send', source: 'static', style: 'secondary', side: 'right' }])
  assert.deepEqual(validateConfig([{ label: 'a'.repeat(12), text: 'b', icon: '🏁' }]).buttons, [{ label: 'a'.repeat(12), text: 'b', mode: 'send', source: 'static', style: 'secondary', side: 'right' }])
  // 外观写错
  const badStyle = validateConfig([{ label: 'a', text: 'b', style: 'neon' }])
  assert.equal(badStyle.ok, false)
  assert.match(badStyle.message, /外观/)
  assert.match(badStyle.message, /primary/)
})

test('validateConfig：拒绝超限、空字段与换行标签；允许 "=" 与多行文字', () => {
  assert.equal(validateConfig(null).ok, false)
  assert.equal(validateConfig({ buttons: 'nope' }).ok, false)
  assert.equal(validateConfig(Array.from({ length: MAX_BUTTONS + 1 }, () => ({ label: 'a', text: 'b' }))).ok, false)
  assert.equal(validateConfig([{ label: '', text: 'x' }]).ok, false)
  assert.equal(validateConfig([{ label: 'x', text: '' }]).ok, false)
  assert.equal(validateConfig([{ label: 'a\nb', text: 'x' }]).ok, false)
  assert.equal(validateConfig([{ label: 'a'.repeat(30), text: 'x' }]).ok, false)
  // 编辑器不再用「标签 = 文字」的行格式，标签里的 "=" 就是普通字符；文字可以是多行
  assert.deepEqual(validateConfig([{ label: 'a=b', text: '第一行\n第二行' }]), {
    ok: true,
    buttons: [{ label: 'a=b', text: '第一行\n第二行', mode: 'send', source: 'static', style: 'secondary', side: 'right' }],
    hidden: [],
    presets: DEFAULT_PRESETS,
    proposals: {},
  })
})

test('MAX_BUTTONS：放宽到 40（溢出交给动作条「⋯」面板）', () => {
  assert.equal(MAX_BUTTONS, 40)
  const rows = (n) => Array.from({ length: n }, (_, i) => ({ label: `b${i}`, text: 'x' }))
  assert.equal(validateConfig(rows(40)).ok, true, '40 条应当合法')
  assert.equal(validateConfig(rows(41)).ok, false, '41 条应当被拒')
})

test('validateConfig：mode 只接受 send / insert（旧 quote 折成 insert + quote），未知值明确报错', () => {
  assert.deepEqual(validateConfig([{ label: '模板', text: 'x', mode: 'insert' }]).buttons, [{ label: '模板', text: 'x', mode: 'insert', source: 'static', style: 'ghost', side: 'left' }])
  const bad = validateConfig([{ label: '模板', text: 'x', mode: 'paste' }])
  assert.equal(bad.ok, false)
  assert.match(bad.message, /mode/)
  assert.match(bad.message, /send/)
  assert.match(bad.message, /insert/)
  const badPreset = validateConfig({ buttons: [], presets: { continue: { mode: 'steer' } } })
  assert.equal(badPreset.ok, false)
  assert.match(badPreset.message, /continue/)
})

test('validateConfig：quote（引用，与 mode 正交）—— 动态来源 + 空文字合法；静态来源与 {{value}} 被拒；旧 mode=quote 折算', () => {
  const quote = validateConfig([{ label: '引用', text: '', mode: 'insert', quote: true, source: 'selection' }])
  assert.equal(quote.ok, true)
  assert.deepEqual(quote.buttons[0], { label: '引用', text: '', mode: 'insert', quote: true, source: 'selection', style: 'ghost', side: 'left' })

  // 引用 + 发送：合法，外观 / 位置按发送派生
  const send = validateConfig([{ label: '引用发', text: '解释：', mode: 'send', quote: true, source: 'last-assistant' }])
  assert.equal(send.ok, true)
  assert.deepEqual(send.buttons[0], { label: '引用发', text: '解释：', mode: 'send', quote: true, source: 'last-assistant', style: 'secondary', side: 'right' })

  // 旧写法 mode: 'quote' → insert + quote
  const legacy = validateConfig([{ label: '旧', text: '', mode: 'quote', source: 'selection' }])
  assert.equal(legacy.ok, true)
  assert.deepEqual(legacy.buttons[0], { label: '旧', text: '', mode: 'insert', quote: true, source: 'selection', style: 'ghost', side: 'left' })

  // 非引用按钮不带 quote 字段（存盘形状不变）
  assert.equal('quote' in validateConfig([{ label: 'a', text: 'x' }]).buttons[0], false)

  const staticBad = validateConfig([{ label: '引用', text: '固定字', quote: true, source: 'static' }])
  assert.equal(staticBad.ok, false)
  assert.match(staticBad.message, /静态文字/)

  const valueBad = validateConfig([{ label: '引用', text: '解释：{{value}}', quote: true, source: 'selection' }])
  assert.equal(valueBad.ok, false)
  assert.match(valueBad.message, /\{\{value\}\}/)
})

test('saveConfig / loadConfig：quote 往返不丢；旧 mode=quote 读入即折算', async () => {
  await withConfigFile(async ({ file }) => {
    saveConfig([
      { label: '引用', text: '', mode: 'quote', source: 'selection', style: 'ghost', side: 'left' },
      { label: '引用发', text: '解释：', mode: 'send', quote: true, source: 'last-assistant' },
    ], [], DEFAULT_PRESETS, file)
    assert.deepEqual(loadConfig(file).buttons, [
      { label: '引用', text: '', mode: 'insert', quote: true, source: 'selection', style: 'ghost', side: 'left' },
      { label: '引用发', text: '解释：', mode: 'send', quote: true, source: 'last-assistant', style: 'secondary', side: 'right' },
    ])
  })
})

test('validatePresets：缺省补默认值；自定义标签/文字有效；超长或换行报错', () => {
  assert.deepEqual(validatePresets(undefined), { ok: true, presets: DEFAULT_PRESETS })
  assert.deepEqual(validatePresets({ continue: { label: ' 继续吧 ', text: ' 继续吧 ' }, resend: { label: ' 再来一次 ' } }), {
    ok: true,
    presets: {
      continue: { label: '继续吧', text: '继续吧', mode: 'send' },
      resend: { label: '再来一次', mode: 'send' },
    },
  })
  assert.deepEqual(validatePresets({ continue: { mode: 'insert' }, resend: { mode: 'insert' } }).presets, {
    continue: { label: '继续', text: '继续', mode: 'insert' },
    resend: { label: '重发上一条', mode: 'insert' },
  })
  assert.equal(validatePresets({ continue: { label: 'a'.repeat(30) } }).ok, false)
  assert.equal(validatePresets({ resend: { label: 'a\nb' } }).ok, false)
  assert.equal(validatePresets({ continue: { text: 'a\nb' } }).ok, false)
})

test('validateHidden：只允许已知预设、去重；未知值报错', () => {
  assert.deepEqual(validateHidden(undefined), { ok: true, hidden: [] })
  assert.deepEqual(validateHidden(['continue', 'continue', 'resend']), { ok: true, hidden: ['continue', 'resend'] })
  const bad = validateHidden(['continue', 'closeout'])
  assert.equal(bad.ok, false)
  assert.match(bad.message, /closeout/)
  assert.deepEqual(PRESET_IDS, ['continue', 'resend'])
})

test('loadConfig：文件不存在 → 自带默认按钮；坏 JSON → 明确报错而不是当空配置', async () => {
  await withConfigFile(({ file }) => {
    const fresh = loadConfig(file)
    assert.equal(fresh.ok, true)
    assert.equal(fresh.exists, false)
    assert.equal(fresh.buttons.length, DEFAULT_BUTTONS.length)
    assert.deepEqual(fresh.buttons.map((b) => b.label), ['重发', '继续', '讨论', '解释', '总结'])
    writeFileSync(file, '{ not json', 'utf8')
    const bad = loadConfig(file)
    assert.equal(bad.ok, false)
    assert.match(bad.message, /JSON/)
  })
})

test('loadConfig：文件存在但按钮为空 → 不回退到默认按钮（用户清空是明确意图）', async () => {
  await withConfigFile(({ file }) => {
    saveConfig([], [], DEFAULT_PRESETS, file)
    const loaded = loadConfig(file)
    assert.equal(loaded.exists, true)
    assert.deepEqual(loaded.buttons, [])
  })
})

test('saveConfig：自动建目录、原子写，读回来是同一份（含 hidden）', async () => {
  await withConfigFile(({ dir, file }) => {
    const nested = join(dir, 'nested', 'buttons.json')
    const saved = saveConfig([{ label: '收尾', text: '收尾', mode: 'send' }], ['resend'], DEFAULT_PRESETS, nested)
    assert.equal(saved.ok, true, saved.message)
    const loaded = loadConfig(nested)
    assert.equal(loaded.ok, true)
    assert.deepEqual(loaded.buttons, [{ label: '收尾', text: '收尾', mode: 'send', source: 'static', style: 'secondary', side: 'right' }])
    assert.deepEqual(loaded.hidden, ['resend'])
    assert.match(readFileSync(nested, 'utf8'), /"hidden"/)
    assert.match(readFileSync(nested, 'utf8'), /"mode"/)
  })
})

test('GET 路由：返回当前配置、hidden、presets 与路径', async () => {
  await withConfigFile(async ({ file }) => {
    saveConfig([{ label: '知识库', text: '用 knowledge-base 查', mode: 'insert' }], ['continue'], DEFAULT_PRESETS, file)
    const handler = buttonsHandler()
    const res = fakeRes()
    await handler(fakeReq({ method: 'GET' }), res)
    assert.equal(res.out.status, 200)
    assert.equal(res.out.payload.ok, true)
    assert.deepEqual(res.out.payload.buttons, [{ label: '知识库', text: '用 knowledge-base 查', mode: 'insert', source: 'static', style: 'ghost', side: 'left' }])
    assert.deepEqual(res.out.payload.hidden, ['continue'])
    assert.deepEqual(res.out.payload.presets, DEFAULT_PRESETS)
    assert.equal(res.out.payload.defaults, false, '已有配置文件时不应再标记为默认')
    assert.equal(res.out.payload.path, file)
  })
})

test('GET 路由：首次安装（无配置文件）返回默认按钮并标记 defaults', async () => {
  await withConfigFile(async ({ file }) => {
    const handler = buttonsHandler()
    const res = fakeRes()
    await handler(fakeReq({ method: 'GET' }), res)
    assert.equal(res.out.status, 200)
    assert.equal(res.out.payload.defaults, true)
    assert.equal(res.out.payload.buttons.length, DEFAULT_BUTTONS.length)
    assert.equal(existsSync(file), false, 'GET 不应顺手建文件')
  })
})

test('POST 路由：保存合法配置（含 hidden、presets 与 mode）并落盘', async () => {
  await withConfigFile(async ({ file }) => {
    const handler = buttonsHandler()
    const res = fakeRes()
    await handler(
      fakeReq({
        method: 'POST',
        body: {
          buttons: [
            { label: '收尾', text: '收尾' },
            { label: '模板', text: '插入用', mode: 'insert' },
          ],
          hidden: ['resend'],
          presets: { continue: { label: '继续吧', text: '继续吧' }, resend: { label: '再来一次', mode: 'insert' } },
        },
      }),
      res,
    )
    assert.equal(res.out.status, 200)
    assert.deepEqual(res.out.payload.buttons, [
      { label: '收尾', text: '收尾', mode: 'send', source: 'static', style: 'secondary', side: 'right' },
      { label: '模板', text: '插入用', mode: 'insert', source: 'static', style: 'ghost', side: 'left' },
    ])
    assert.deepEqual(res.out.payload.hidden, ['resend'])
    assert.deepEqual(res.out.payload.presets, {
      continue: { label: '继续吧', text: '继续吧', mode: 'send' },
      resend: { label: '再来一次', mode: 'insert' },
    })
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    assert.deepEqual(saved.buttons, [
      { label: '收尾', text: '收尾', mode: 'send', source: 'static', style: 'secondary', side: 'right' },
      { label: '模板', text: '插入用', mode: 'insert', source: 'static', style: 'ghost', side: 'left' },
    ])
    assert.deepEqual(saved.hidden, ['resend'])
    assert.deepEqual(saved.presets.continue, { label: '继续吧', text: '继续吧', mode: 'send' })
    assert.deepEqual(saved.presets.resend, { label: '再来一次', mode: 'insert' })
  })
})

test('POST 路由：非法配置 → 400，且不覆盖旧文件（含非法 hidden）', async () => {
  await withConfigFile(async ({ file }) => {
    saveConfig([{ label: '旧', text: '旧', mode: 'send' }], [], DEFAULT_PRESETS, file)
    const handler = buttonsHandler()

    const badButton = fakeRes()
    await handler(fakeReq({ method: 'POST', body: { buttons: [{ label: 'a\nb', text: 'x' }] } }), badButton)
    assert.equal(badButton.out.status, 400)
    assert.equal(badButton.out.payload.code, 'bad-buttons')

    const badHidden = fakeRes()
    await handler(fakeReq({ method: 'POST', body: { buttons: [], hidden: ['closeout'] } }), badHidden)
    assert.equal(badHidden.out.status, 400)
    assert.match(String(badHidden.out.payload.message), /closeout/)

    assert.deepEqual(loadConfig(file).buttons, [{ label: '旧', text: '旧', mode: 'send', source: 'static', style: 'secondary', side: 'right' }])
  })
})

test('老宿主仍声明 connection：requestRejection 不是可选项，且先于 loopback 判定', async () => {
  const mod = await import('../lib/index.js')
  assert.ok(mod.inject.includes('webServer'))
  assert.ok(mod.inject.includes('connection'), 'inject 缺 connection，老宿主上 cordis 就不会在 apply 前等这个服务，requestRejection 检查会静默失效')

  // 顺序：老宿主说 401 时，即便来源是外部地址也先按 401 回（fence 在最前）
  const handler = buttonsHandler({ legacy: true, reject: 401 })
  const res = fakeRes()
  await handler(fakeReq({ method: 'GET', addr: '192.168.1.9' }), res)
  assert.equal(res.out.status, 401)
  assert.equal(res.out.payload.code, 'unauthorized')
})

test('老宿主：路由先过 DSH 访问检查，宿主判 401 / 403 时按它的状态码拒绝（没有它，网页也能调这条路由）', async () => {
  const forbidden = buttonsHandler({ legacy: true, reject: 403 })
  const res403 = fakeRes()
  await forbidden(fakeReq({ method: 'GET' }), res403)
  assert.equal(res403.out.status, 403)
  assert.equal(res403.out.payload.ok, false)
  assert.equal(res403.out.payload.code, 'forbidden')
  assert.equal(forbidden.seen.length, 1, '每个请求都要问一次宿主，不能缓存判定')

  const unauthenticated = buttonsHandler({ legacy: true, reject: 401 })
  const res401 = fakeRes()
  await unauthenticated(fakeReq({ method: 'POST', body: [{ label: 'a', text: 'b' }] }), res401)
  assert.equal(res401.out.status, 401)
  assert.equal(res401.out.payload.code, 'unauthorized')

  // 放行（undefined）后仍走 loopback / 同源 / 方法三道
  const allowed = buttonsHandler({ legacy: true })
  const ok = fakeRes()
  await allowed(fakeReq({ method: 'GET' }), ok)
  assert.equal(ok.out.status, 200)
  assert.equal(ok.out.payload.ok, true)
})

test('新宿主（0.2.2-rc.2+）：路由声明 auth: required，准入不再调 requestRejection（否则 400 Bad Request）', async () => {
  const handler = buttonsHandler()
  assert.equal(handler.route.auth, 'required', '新宿主的准入就靠 route.auth，缺了它静态资源式的请求也能进 handler')
  assert.equal(handler.seen.length, 0, '没有 requestRejection 可调，也不该去调')

  const res = fakeRes()
  await handler(fakeReq({ method: 'GET' }), res)
  assert.equal(res.out.status, 200, '新宿主上 GET 应当是 200：调 requestRejection 会抛 TypeError，被宿主兜成 400')
  assert.equal(res.out.payload.ok, true)

  // 纵深防御：真宿主不该把没有 Peer 的请求交给 handler；真到了也按未认证拒绝，不当放行。
  const anonymous = fakeRes()
  await handler.raw(fakeReq({ method: 'GET' }), anonymous, undefined)
  assert.equal(anonymous.out.status, 401)
  assert.equal(anonymous.out.payload.code, 'unauthorized')
})

test('路由的安全边界：非 loopback 403 / 跨源 403 / 其它方法 405', async () => {
  const handler = buttonsHandler()
  const remote = fakeRes()
  await handler(fakeReq({ method: 'GET', addr: '192.168.1.9' }), remote)
  assert.equal(remote.out.status, 403)

  const cross = fakeRes()
  await handler(fakeReq({ method: 'GET', origin: 'https://evil.example' }), cross)
  assert.equal(cross.out.status, 403)
  assert.equal(cross.out.payload.code, 'cross-origin')

  const put = fakeRes()
  await handler(fakeReq({ method: 'PUT' }), put)
  assert.equal(put.out.status, 405)
})

test('configPath：DSH_BUTTON_CONFIG 优先于 DSH_HOME', () => {
  const custom = process.platform === 'win32' ? 'C:/tmp/x.json' : '/tmp/x.json'
  assert.equal(configPath({ DSH_BUTTON_CONFIG: custom }), resolve(custom))
  assert.equal(configPath({ DSH_HOME: 'D:/home/.dsh' }), join('D:/home/.dsh', 'dsh-button', 'buttons.json'))
})


test('validateConfig：source 缺省 static；动态来源文字可空；未知来源明确报错', () => {
  // 缺省 = 静态文字（旧配置原样可用）
  assert.equal(validateConfig([{ label: '旧', text: '旧' }]).buttons[0].source, 'static')
  // 动态来源：文字是可选模板，空串合法
  const resend = validateConfig([{ label: '重发', source: 'last-user' }])
  assert.equal(resend.ok, true)
  assert.deepEqual(resend.buttons[0], { label: '重发', text: '', mode: 'send', source: 'last-user', style: 'secondary', side: 'right' })
  // 模板原样保留
  const selection = validateConfig([{ label: '解释', text: '讨论：{{value}}', source: 'selection', mode: 'insert' }])
  assert.equal(selection.ok, true)
  assert.equal(selection.buttons[0].source, 'selection')
  assert.equal(selection.buttons[0].text, '讨论：{{value}}')
  // 未知来源：明确报错，不当静态吞掉
  const bad = validateConfig([{ label: 'x', text: 'y', source: 'clipboard' }])
  assert.equal(bad.ok, false)
  assert.match(bad.message, /来源/)
  // 静态来源仍然必须有文字
  assert.equal(validateConfig([{ label: 'x', source: 'static' }]).ok, false)
})

test('菜单按钮（档 6）：选项与写入时间原样保留，主按钮可以没有文字', () => {
  const res = validateConfig([{
    label: '选项',
    kind: 'menu',
    at: '2026-11-15T18:16:00+08:00',
    items: [
      { label: '落盘', text: '把结论写进信息食谱' },
      { label: '只看差异', text: '重跑一次 --dry', mode: 'insert' },
    ],
  }])
  assert.equal(res.ok, true)
  assert.deepEqual(res.buttons[0], {
    label: '选项',
    text: '',
    mode: 'send',
    kind: 'menu',
    items: [
      { label: '落盘', text: '把结论写进信息食谱', mode: 'send' },
      { label: '只看差异', text: '重跑一次 --dry', mode: 'insert' },
    ],
    at: '2026-11-15T18:16:00+08:00',
    source: 'static',
    style: 'secondary',
    side: 'right',
  })
  // 普通按钮不写 kind（存盘形状与以前逐字一致）
  assert.equal('kind' in validateConfig([{ label: '普通', text: 'x' }]).buttons[0], false)
})

test('菜单按钮：超 8 项 / 选项缺文字 / 选项标签超长 都明确报错', () => {
  const many = { label: '多', items: Array.from({ length: MAX_MENU_ITEMS + 1 }, (_, i) => ({ label: `项${i}`, text: `t${i}` })) }
  const over = validateConfig([many])
  assert.equal(over.ok, false)
  assert.match(over.message, /最多 8 项/)
  const missing = validateConfig([{ label: '缺', items: [{ label: '没文字' }] }])
  assert.equal(missing.ok, false)
  assert.match(missing.message, /每个选项都要有标签和文字/)
  const longLabel = validateConfig([{ label: '长', items: [{ label: '一'.repeat(MAX_LABEL + 1), text: 'x' }] }])
  assert.equal(longLabel.ok, false)
  assert.match(longLabel.message, /标签超过 12 字/)
})

test('set_options：选项按会话各存一节（DSH_SESSION_ID 补调用方会话），互不覆盖', async () => {
  await withConfigFile(async ({ file }) => {
    saveConfig([
      { label: '下一步', text: '继续', mode: 'send', items: [{ label: '旧', text: '旧', mode: 'send' }], source: 'static', style: 'secondary', side: 'right' },
    ], [], DEFAULT_PRESETS, file)
    process.env.DSH_SESSION_ID = 'session-aaa'
    const first = runButtonsAction({ action: 'set_options', label: '下一步', items: [{ label: '发版', text: '发吧' }] }, { file })
    assert.equal(first.ok, true)
    assert.equal(first.session, 'session-aaa', '默认写成当前会话')
    assert.deepEqual(Object.keys(first.updated.sessions), ['session-aaa'])
    // 显式传 session 优先：换一个会话来写，前一个那份不能被盖掉
    const explicit = runButtonsAction({ action: 'set_options', label: '下一步', items: [{ label: 'A', text: 'a' }], session: 'session-bbb' }, { file })
    assert.equal(explicit.session, 'session-bbb')
    assert.deepEqual(Object.keys(explicit.updated.sessions).sort(), ['session-aaa', 'session-bbb'])
    // 摘菜单只摘当前会话那一节，别的会话那份留着
    const cleared = runButtonsAction({ action: 'set_options', label: '下一步', items: [] }, { file })
    assert.equal(cleared.ok, true)
    assert.deepEqual(Object.keys(cleared.updated.sessions), ['session-bbb'])
    // 没有会话 id 的调用（老调用方 / 直接调）：写共享项，所有会话都看得到，不碰会话那节
    delete process.env.DSH_SESSION_ID
    const shared = runButtonsAction({ action: 'set_options', label: '下一步', items: [{ label: '共享', text: 'x' }] }, { file })
    assert.equal(shared.ok, true)
    assert.equal(shared.session, '')
    assert.deepEqual(shared.updated.items.map((item) => item.label), ['共享'])
    assert.deepEqual(Object.keys(shared.updated.sessions), ['session-bbb'], '写共享项不碰会话那节')
  })
})

test('set_options：只改目标那条的选项，其它按钮逐字不变', async () => {
  await withConfigFile(async ({ file }) => {
    const base = [
      { label: '收尾', text: '收尾', mode: 'send', source: 'static', style: 'secondary', side: 'right' },
      { label: '选项', text: '', mode: 'send', kind: 'menu', items: [{ label: '旧', text: '旧', mode: 'send' }], at: '2026-11-01T00:00:00.000Z', source: 'static', style: 'secondary', side: 'right' },
      { label: '继续', text: '继续', mode: 'send', source: 'static', style: 'secondary', side: 'right' },
    ]
    saveConfig(base, [], DEFAULT_PRESETS, file)
    const res = runButtonsAction({
      action: 'set_options',
      label: '选项',
      items: [{ label: '落盘', text: '写进文件' }, { label: '只看差异', text: '--dry', mode: 'insert' }],
    }, { file })
    assert.equal(res.ok, true)
    assert.equal(res.target, 1)
    assert.deepEqual(res.updated.items.map((i) => i.label), ['落盘', '只看差异'])
    assert.equal(res.updated.items[1].mode, 'insert')
    assert.notEqual(res.updated.at, '2026-11-01T00:00:00.000Z', 'at 默认更新成现在')
    // 其它两条逐字不变
    const after = loadConfig(file).buttons
    assert.deepEqual(after[0], base[0])
    assert.deepEqual(after[2], base[2])
    assert.equal(after.length, 3, '不新增也不删除')
  })
})

test('set_options：items 传空数组 = 摘掉菜单，退回普通按钮', async () => {
  await withConfigFile(async ({ file }) => {
    saveConfig([
      { label: '选项', text: '普通文字', mode: 'send', kind: 'menu', items: [{ label: 'A', text: 'a', mode: 'send' }], at: '2026-11-15T00:00:00.000Z', source: 'static', style: 'secondary', side: 'right' },
    ], [], DEFAULT_PRESETS, file)
    const res = runButtonsAction({ action: 'set_options', label: '选项', items: [] }, { file })
    assert.equal(res.ok, true)
    assert.equal('items' in res.updated, false)
    assert.equal('kind' in res.updated, false)
    assert.equal(res.updated.text, '普通文字')
  })
})

test('set_options：缺 items / 找不到按钮 / 同名歧义 都明确报错', async () => {
  await withConfigFile(async ({ file }) => {
    saveConfig([
      { label: 'A', text: 'a', items: [{ label: '旧', text: '旧', mode: 'send' }] },
      { label: 'A', text: 'b', items: [{ label: '旧', text: '旧', mode: 'send' }] },
    ], [], DEFAULT_PRESETS, file)
    const missing = runButtonsAction({ action: 'set_options', label: 'A' }, { file })
    assert.equal(missing.ok, false)
    assert.match(missing.message, /items/)
    const notFound = runButtonsAction({ action: 'set_options', label: '不存在', items: [{ label: 'x', text: 'y' }] }, { file })
    assert.equal(notFound.ok, false)
    assert.equal(notFound.error, 'not-found')
    const ambiguous = runButtonsAction({ action: 'set_options', label: 'A', items: [{ label: 'x', text: 'y' }] }, { file })
    assert.equal(ambiguous.ok, false)
    assert.equal(ambiguous.error, 'ambiguous')
    // 给了 index 就能定位
    const byIndex = runButtonsAction({ action: 'set_options', index: 1, items: [{ label: 'x', text: 'y' }] }, { file })
    assert.equal(byIndex.ok, true)
    assert.equal(byIndex.target, 1)
  })
})

test('菜单按钮：写盘后原样读回（items / at 不丢）', async () => {
  await withConfigFile(async ({ file }) => {
    const menu = {
      label: '选项',
      text: '',
      mode: 'send',
      kind: 'menu',
      items: [{ label: 'A', text: 'a', mode: 'send' }],
      at: '2026-11-15T18:16:00+08:00',
      source: 'static',
      style: 'secondary',
      side: 'right',
    }
    saveConfig([menu], [], DEFAULT_PRESETS, file)
    const loaded = loadConfig(file)
    assert.equal(loaded.ok, true)
    assert.deepEqual(loaded.buttons, [menu])
  })
})

test('默认按钮：首次安装的「继续」是菜单（点击发继续，悬停给两项用法示例）', () => {
  const cont = DEFAULT_BUTTONS.find((item) => item.label === '继续')
  assert.ok(cont, '默认里有「继续」')
  assert.equal(cont.text, '', '菜单本身不带文字')
  assert.ok(Array.isArray(cont.items) && cont.items.length >= 1, '带选项')
  assert.deepEqual(cont.items.map((i) => i.label), ['生成选项'])
  assert.equal('at' in cont, false, '默认项不带 at，不会显示「·旧」')
  // 存进去再读回来仍是菜单（normalizeButton 会补 kind）
  const round = validateConfig(DEFAULT_BUTTONS)
  assert.equal(round.ok, true)
  const back = round.buttons.find((item) => item.label === '继续')
  assert.equal(back.kind, 'menu')
  assert.equal(back.text, '')
})

test('默认按钮：不含「澄清」（它只在预设示例里）；「解释」直接发送', () => {
  assert.equal(DEFAULT_BUTTONS.some((item) => item.label === '澄清'), false, '默认不放澄清')
  const explain = DEFAULT_BUTTONS.find((item) => item.label === '解释')
  assert.ok(explain, '默认里有「解释」')
  assert.equal(explain.mode, 'send')
  assert.equal(explain.source, 'selection')
  const round = validateConfig(DEFAULT_BUTTONS)
  assert.equal(round.ok, true)
})

test('set_options：继续被删 → 明确停用；同名普通按钮不会被改造成菜单', async () => {
  await withConfigFile(({ file }) => {
    // 1) 没有「继续」按钮：返回 not-found，并明确说软触发停用（agent 不该重试）
    saveConfig([{ label: '收尾', text: '收尾', mode: 'send' }], [], DEFAULT_PRESETS, file)
    const gone = runButtonsAction({ action: 'set_options', label: '继续', session: 's1', items: [{ label: 'x', text: 'x' }] }, { file })
    assert.equal(gone.ok, false)
    assert.equal(gone.error, 'not-found')
    assert.match(gone.message, /软触发已停用/)
    // 2) 用户自建同名普通按钮：拒绝接管，且不把它改造成菜单
    saveConfig([
      { label: '收尾', text: '收尾', mode: 'send' },
      { label: '继续', text: '继续', mode: 'send' },
    ], [], DEFAULT_PRESETS, file)
    const normal = runButtonsAction({ action: 'set_options', label: '继续', session: 's1', items: [{ label: 'x', text: 'x' }] }, { file })
    assert.equal(normal.ok, false)
    assert.equal(normal.error, 'not-a-menu')
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(saved.buttons[1].kind, undefined, '普通按钮没被改造成菜单')
    assert.equal(saved.buttons[1].sessions, undefined)
  })
})

test('propose：把改写请求按会话写进 proposals（不动按钮；界面保存不丢它）', async () => {
  await withConfigFile(({ file }) => {
    saveConfig([{ label: '预判', text: '先别执行', mode: 'send' }], [], DEFAULT_PRESETS, file)
    const r1 = runButtonsAction({ action: 'propose', text: '做一份 {{形式|逐日行程|预算表}} 的日本计划', session: 's1' }, { file })
    assert.equal(r1.ok, true)
    assert.match(r1.proposals.s1.text, /逐日行程/)
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(saved.proposals.s1.text.includes('逐日行程'), true)
    assert.deepEqual(saved.buttons.map((item) => item.label), ['预判'], '按钮表不动')
    runButtonsAction({ action: 'propose', text: '另一个 {{方案|A|B}}', session: 's2' }, { file })
    const r2 = runButtonsAction({ action: 'list' }, { file })
    assert.deepEqual(Object.keys(r2.proposals).sort(), ['s1', 's2'])
    assert.equal(runButtonsAction({ action: 'propose', text: '', session: 's1' }, { file }).ok, false, '缺 text 报错')
    assert.equal(runButtonsAction({ action: 'propose', text: 'x' }, { file }).ok, false, '缺会话报错')
    // 界面保存按钮（不带 proposals）不会把提案清掉
    saveConfig([{ label: '预判', text: '先别执行', mode: 'send' }], [], DEFAULT_PRESETS, file)
    const r3 = runButtonsAction({ action: 'list' }, { file })
    assert.equal(r3.proposals.s1 !== undefined, true, '保存按钮不丢提案')
  })
})

test('saveConfig / loadConfig：source 往返（动态来源与模板原样读回）', async () => {
  await withConfigFile(async ({ file }) => {
    saveConfig([
      { label: '重发', text: '重发：{{value}}', mode: 'send', source: 'last-user', style: 'secondary', side: 'right' },
      { label: '解释', text: '', mode: 'insert', source: 'selection', style: 'ghost', side: 'left' },
    ], [], DEFAULT_PRESETS, file)
    const loaded = loadConfig(file)
    assert.equal(loaded.ok, true)
    assert.deepEqual(loaded.buttons, [
      { label: '重发', text: '重发：{{value}}', mode: 'send', source: 'last-user', style: 'secondary', side: 'right' },
      { label: '解释', text: '', mode: 'insert', source: 'selection', style: 'ghost', side: 'left' },
    ])
  })
})

test('POST 路由：动态来源保存后原样返回（source 与模板都不丢）', async () => {
  await withConfigFile(async ({ file }) => {
    const handler = buttonsHandler()
    const res = fakeRes()
    await handler(fakeReq({ method: 'POST', body: { buttons: [{ label: '重发', text: '{{value}}', source: 'last-user', mode: 'send' }] } }), res)
    assert.equal(res.out.status, 200)
    assert.equal(res.out.payload.buttons[0].source, 'last-user')
    assert.equal(res.out.payload.buttons[0].text, '{{value}}')
    assert.equal(loadConfig(file).buttons[0].source, 'last-user')
  })
})

// ---------------------------------------------------------------- 工具半部

test('工具：list 读默认值；add / remove / save 与界面同一条路径', async () => {
  await withConfigFile(async ({ file }) => {
    // 文件不存在 → 默认的 5 条，defaults=true
    const listed = runButtonsAction({ action: 'list' })
    assert.equal(listed.ok, true)
    assert.equal(listed.defaults, true)
    assert.equal(listed.buttons.length, DEFAULT_BUTTONS.length)
    assert.equal(listed.path, resolve(file))

    // add：追加一条并落盘
    const added = runButtonsAction({ action: 'add', button: { label: '跑测试', text: '运行全部测试并修复失败项' } })
    assert.equal(added.ok, true, JSON.stringify(added))
    assert.equal(added.buttons.length, DEFAULT_BUTTONS.length + 1)
    assert.equal(added.added.label, '跑测试')
    assert.equal(loadConfig(file).buttons.at(-1).label, '跑测试')
    assert.equal(loadConfig(file).buttons.at(-1).mode, 'send', '省略 mode = send')

    // add 非法：缺文字 → 报错且不改文件
    const before = readFileSync(file, 'utf8')
    const bad = runButtonsAction({ action: 'add', button: { label: '空的', text: '' } })
    assert.equal(bad.ok, false)
    assert.equal(bad.error, 'bad-buttons')
    assert.equal(readFileSync(file, 'utf8'), before, '校验失败不得写盘')

    // remove 按标签
    const removed = runButtonsAction({ action: 'remove', label: '跑测试' })
    assert.equal(removed.ok, true, JSON.stringify(removed))
    assert.equal(removed.removed.label, '跑测试')
    assert.equal(loadConfig(file).buttons.length, DEFAULT_BUTTONS.length)

    // remove 不存在 → not-found
    assert.equal(runButtonsAction({ action: 'remove', label: '根本没有' }).error, 'not-found')

    // 同名歧义 → ambiguous，且提示给 index
    runButtonsAction({ action: 'add', button: { label: '重名', text: 'a' } })
    runButtonsAction({ action: 'add', button: { label: '重名', text: 'b' } })
    const ambiguous = runButtonsAction({ action: 'remove', label: '重名' })
    assert.equal(ambiguous.error, 'ambiguous')
    const byIndex = runButtonsAction({ action: 'remove', index: loadConfig(file).buttons.findIndex((b) => b.label === '重名') })
    assert.equal(byIndex.ok, true, JSON.stringify(byIndex))
    assert.equal(loadConfig(file).buttons.filter((b) => b.label === '重名').length, 1)

    // save：整表覆盖（只留一条）
    const saved = runButtonsAction({ action: 'save', buttons: [{ label: '唯一', text: '只有我', mode: 'insert' }] })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const after = loadConfig(file).buttons
    assert.equal(after.length, 1)
    assert.equal(after[0].label, '唯一')
    assert.equal(after[0].mode, 'insert')
    assert.equal(after[0].side, 'left', 'insert 默认在左')

    // 未知 action
    assert.equal(runButtonsAction({ action: 'nope' }).error, 'unknown-action')
  })
})

test('工具：set_options 没传 session 时自动补当前会话 id', async () => {
  await withConfigFile(async ({ file }) => {
    saveConfig([
      { label: '继续', text: '', mode: 'send', kind: 'menu', items: [{ label: '旧', text: '旧', mode: 'send' }], at: '2026-11-01T00:00:00.000Z', source: 'static', style: 'secondary', side: 'right' },
    ], [], DEFAULT_PRESETS, file)
    const registered = []
    const ctx = {
      get: (name) => {
        if (name === 'tools') return { register: (definition) => { registered.push(definition); return () => {} } }
        if (name === 'sessions') return { list: { getSnapshot: () => ({ current: 'session-from-host', byId: {} }) } }
        return undefined
      },
      effect: (fn) => fn(),
    }
    applyTools(ctx)
    const value = await registered[0].execute({ action: 'set_options', label: '继续', items: [{ label: 'A', text: 'a' }] })
    assert.equal(value.ok, true)
    assert.equal(value.session, 'session-from-host', '宿主会话 id 自动填进去')
    assert.deepEqual(Object.keys(value.updated.sessions), ['session-from-host'])
  })
})

test('工具：apply 注册 dsh_button，execute 直通 runButtonsAction', async () => {
  await withConfigFile(async () => {
    const registered = []
    const ctx = {
      get: (name) => (name === 'tools' ? { register: (definition) => { registered.push(definition); return () => {} } } : undefined),
      effect: (fn) => fn(),
    }
    applyTools(ctx)
    assert.equal(registered.length, 1, '应当注册一个工具')
    const tool = registered[0]
    assert.equal(tool.name, 'dsh_button')
    assert.equal(tool.parameters.properties.action.enum.join(','), 'list,add,remove,set_options,propose,save')
    assert.equal(tool.parameters.properties.button.required.join(','), 'label,text')

    const value = await tool.execute({ action: 'list' })
    assert.equal(value.ok, true)
    assert.equal(value.buttons.length, DEFAULT_BUTTONS.length)

    // 渲染出来是一段文本（不是 undefined）
    const rendered = tool.output.render({ action: 'list' }, value)
    assert.equal(rendered[0].type, 'text')
    assert.match(rendered[0].text, /button\(s\)/)

    // 没有 tools 服务时不注册、不抛
    const silent = []
    applyTools({ get: () => undefined, effect: (fn) => fn() })
    assert.equal(silent.length, 0)
  })
})

test('set_options：shared:true 写共享选项（所有会话共用），不按会话各存一份', async () => {
  await withConfigFile(async ({ file }) => {
    saveConfig([
      { label: '组按钮', text: '配置', mode: 'send', kind: 'menu', items: [{ label: '选项一', text: 'x', mode: 'send' }], source: 'static', style: 'secondary', side: 'right' },
    ], [], DEFAULT_PRESETS, file)
    process.env.DSH_SESSION_ID = 'session-aaa'
    const res = runButtonsAction({
      action: 'set_options',
      label: '组按钮',
      shared: true,
      items: [{ label: '甲', text: '做甲' }, { label: '乙', text: '做乙' }],
    }, { file })
    assert.equal(res.ok, true)
    assert.equal(res.session, '', 'shared 时不写会话')
    assert.equal(res.shared, true, '回执标明是共享选项')
    assert.deepEqual(res.updated.items.map((item) => item.label), ['甲', '乙'], '写进共享 items')
    assert.equal(res.updated.sessions, undefined, '没有 per-session 那一节')
    // 别的会话打开也看到同一批（共享 = 全局那一份）
    const saved = loadConfig(file)
    assert.deepEqual(saved.buttons[0].items.map((item) => item.label), ['甲', '乙'])
    delete process.env.DSH_SESSION_ID
  })
})

test('工作区：路径归一，validateConfig 接受按钮绑定与呈现配置、拒绝非法值', () => {
  assert.equal(normalizeWorkspacePath('D:\\dsh\\'), 'd:/dsh')
  assert.equal(normalizeWorkspacePath('d:/dsh/'), 'd:/dsh')
  assert.equal(normalizeWorkspacePath('\\\\Server\\Share\\'), '//server/share')
  assert.equal(normalizeWorkspacePath('/home/Me/Proj/'), '/home/Me/Proj')
  const ok = validateConfig({
    buttons: [{ label: 'A', text: 'a', workspaces: ['D:\\dsh\\', 'D:/dsh'] }],
    workspaces: { 'D:\\dsh\\': { presentation: 'menu', menuLabel: '动作' } },
  })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.buttons[0].workspaces, ['d:/dsh'], '去重 + 归一')
  assert.deepEqual(ok.workspaces, { 'd:/dsh': { presentation: 'menu', menuLabel: '动作' } })
  assert.equal(validateConfig({ buttons: [{ label: 'A', text: 'a', workspaces: 'D:/dsh' }] }).ok, false, 'workspaces 必须是数组')
  assert.equal(validateConfig({ buttons: [{ label: 'A', text: 'a', workspaces: [''] }] }).ok, false, '空路径拒绝')
  assert.equal(validateConfig({ buttons: [{ label: 'A', text: 'a' }], workspaces: { 'D:/dsh': { presentation: 'grid' } } }).ok, false, '未知呈现方式拒绝')
  assert.equal(validateConfig({ buttons: [{ label: 'A', text: 'a' }], workspaces: { 'D:/dsh': { presentation: 'menu', menuLabel: 'x'.repeat(20) } } }).ok, false, '菜单名超长拒绝')
  assert.equal(validateConfig({ buttons: [{ label: 'A', text: 'a' }], workspaces: [] }).ok, false, 'workspaces 顶层必须是对象')
})

test('工作区：保存/读回保留，旧调用方只改按钮时不清空工作区配置', async () => {
  await withConfigFile(async ({ file }) => {
    const buttons = [{ label: 'A', text: 'a', workspaces: ['d:/dsh'] }]
    const prefs = { 'd:/dsh': { presentation: 'menu', menuLabel: '动作' } }
    const saved = saveConfig(buttons, ['continue'], DEFAULT_PRESETS, file, undefined, prefs)
    assert.equal(saved.ok, true)
    let loaded = loadConfig(file)
    assert.deepEqual(loaded.buttons[0].workspaces, ['d:/dsh'])
    assert.deepEqual(loaded.workspaces, prefs)
    // 旧调用方（不传 workspaces）保存按钮：盘上的工作区配置必须保留
    const again = saveConfig([{ label: 'B', text: 'b' }], ['continue'], DEFAULT_PRESETS, file)
    assert.equal(again.ok, true)
    loaded = loadConfig(file)
    assert.deepEqual(loaded.buttons.map((item) => item.label), ['B'])
    assert.deepEqual(loaded.workspaces, prefs)
  })
})

test('工作区：工具 add / set_options / save 都保留并返回工作区配置', async () => {
  await withConfigFile(async ({ file }) => {
    const added = runButtonsAction({ action: 'add', button: { label: '只dsh', text: 'a', workspaces: ['D:/dsh'] } }, { file })
    assert.equal(added.ok, true)
    assert.deepEqual(added.buttons.at(-1).workspaces, ['d:/dsh'])
    const menu = runButtonsAction({ action: 'add', button: { label: '菜单A', text: '继续', items: [{ label: '下一步', text: 'go' }], workspaces: ['D:/dsh'] } }, { file })
    assert.equal(menu.ok, true)
    const options = runButtonsAction({ action: 'set_options', label: '菜单A', shared: true, items: [{ label: '甲', text: '甲' }] }, { file })
    assert.equal(options.ok, true)
    assert.deepEqual(options.updated.workspaces, ['d:/dsh'], 'set_options 不丢按钮的工作区绑定')
    const saved = runButtonsAction({
      action: 'save',
      buttons: options.buttons,
      workspaces: { 'D:/dsh': { presentation: 'menu', menuLabel: '动作' } },
    }, { file })
    assert.equal(saved.ok, true)
    assert.deepEqual(saved.workspaces, { 'd:/dsh': { presentation: 'menu', menuLabel: '动作' } })
    const listed = runButtonsAction({ action: 'list' }, { file })
    assert.deepEqual(listed.workspaces, { 'd:/dsh': { presentation: 'menu', menuLabel: '动作' } })
    assert.ok(listed.buttons.some((item) => item.label === '只dsh' && item.workspaces?.[0] === 'd:/dsh'))
  })
})
