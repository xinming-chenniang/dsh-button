/**
 * 配置载荷上限的回归测试 —— 2026-12-02 安全审计 F-5。
 *
 * 钉的是这件事：**HTTP 路由读 body 的上限，必须装得下合法配置**。
 * 原来路由死限 16 KB，而合法上界（40 按钮 × 12 字标签 + 500 字正文 + 8 项菜单）约 55 万字节，
 * 配置涨到 30 条满长按钮后就再也存不回去，报错还误导成「配置必须是数组」。
 *
 * 判据：工具能写出来的配置，界面一定也要存得回去 → 两边共用 `MAX_BODY_BYTES`。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MAX_BODY_BYTES, MAX_BUTTONS, MAX_LABEL, MAX_MENU_ITEMS, MAX_TEXT, saveConfig,
} from '../lib/buttons.js'

function tmpFile() {
  return join(mkdtempSync(join(tmpdir(), 'dsh-button-limit-')), 'buttons.json')
}

/** 一条「满长」按钮：标签与正文都顶到上限，再挂满菜单项。 */
function fullButton(i) {
  return {
    id: `b${i}`,
    label: '继'.repeat(MAX_LABEL),
    text: '字'.repeat(MAX_TEXT),
    mode: 'send',
    items: Array.from({ length: MAX_MENU_ITEMS }, (_, j) => ({
      label: '选'.repeat(MAX_LABEL),
      text: '字'.repeat(MAX_TEXT),
      mode: 'send',
    })),
  }
}

test('上限装得下合法配置的三字节上界（中文按 3 字节算）', () => {
  const charsUpper = MAX_BUTTONS * (MAX_LABEL + MAX_TEXT + MAX_MENU_ITEMS * (MAX_LABEL + MAX_TEXT))
  const bytesUpper = charsUpper * 3
  assert.ok(
    MAX_BODY_BYTES > bytesUpper,
    `MAX_BODY_BYTES(${MAX_BODY_BYTES}) 必须大于合法上界 ${bytesUpper} 字节`,
  )
})

test('30 条满长按钮（约 130 KB）能写进盘 —— 就是原来「设置面板存不回去」的那档', () => {
  const file = tmpFile()
  try {
    const list = Array.from({ length: 30 }, (_, i) => fullButton(i))
    const r = saveConfig(list, [], {}, file)
    assert.equal(r.ok, true, r.message)
    const size = statSync(file).size
    assert.ok(size > 16 * 1024, `写出来的配置应有 ${size} 字节，本应远大于旧的 16 KB 上限`)
  } finally {
    rmSync(join(file, '..'), { recursive: true, force: true })
  }
})

test('超过上限时拒绝写入，返回 payload-too-large，且不落盘', () => {
  const file = tmpFile()
  try {
    // 绕过 40 条的上限直调 saveConfig：它只该做字节检查，不该假装写成功
    const huge = Array.from({ length: 800 }, (_, i) => fullButton(i))
    const r = saveConfig(huge, [], {}, file)
    assert.equal(r.ok, false)
    assert.equal(r.code, 'payload-too-large')
    assert.match(r.message, /超过/)
    assert.equal(existsSync(file), false, '被拒绝时不该留下任何文件')
  } finally {
    rmSync(join(file, '..'), { recursive: true, force: true })
  }
})
