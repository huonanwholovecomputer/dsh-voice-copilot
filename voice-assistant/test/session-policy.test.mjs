import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildHandoffRequest,
  cleanHandoff,
  handoffSectionText,
  rotationHistory,
  shouldRotateSession,
  withPendingTurn,
} from '../session-policy.js'

const MINUTE = 60_000

test('空闲换段：只有超过阈值才换', () => {
  const now = 1_800_000_000_000
  assert.equal(shouldRotateSession({ now, lastActiveAt: now - 29 * MINUTE, idleMinutes: 30 }), false)
  assert.equal(shouldRotateSession({ now, lastActiveAt: now - 31 * MINUTE, idleMinutes: 30 }), true)
  assert.equal(shouldRotateSession({ now, lastActiveAt: now - 30 * MINUTE, idleMinutes: 30 }), true)
})

test('空闲换段：0 / 缺省 / 没时间戳都不换', () => {
  const now = 1_800_000_000_000
  assert.equal(shouldRotateSession({ now, lastActiveAt: now - 999 * MINUTE, idleMinutes: 0 }), false)
  assert.equal(shouldRotateSession({ now, lastActiveAt: now - 999 * MINUTE }), false)
  assert.equal(shouldRotateSession({ now, idleMinutes: 30 }), false)
  assert.equal(shouldRotateSession({}), false)
})

test('空闲换段：老会话没有 lastUserAt 时用 createdAt 兜底', () => {
  const now = 1_800_000_000_000
  assert.equal(shouldRotateSession({ now, createdAt: now - 2 * 60 * MINUTE, idleMinutes: 30 }), true)
  assert.equal(shouldRotateSession({ now, createdAt: now - 5 * MINUTE, idleMinutes: 30 }), false)
  // lastUserAt 优先于 createdAt：刚说过话就不算闲置。
  assert.equal(shouldRotateSession({
    now,
    createdAt: now - 2 * 60 * MINUTE,
    lastActiveAt: now - 2 * MINUTE,
    idleMinutes: 30,
  }), false)
})

test('交接请求：从末尾取，必须含用户发言', () => {
  const turns = [
    { role: 'user', text: '  帮我看一下王磊的单子  ' },
    { role: 'assistant', text: '王磊有一单，A4 彩色 3 张。' },
    { role: 'user', text: '那报价多少' },
  ]
  const request = buildHandoffRequest(turns)
  assert.ok(request)
  assert.match(request.input, /用户：帮我看一下王磊的单子/)
  assert.match(request.input, /助手：王磊有一单/)
  assert.match(request.input, /用户：那报价多少/)
  assert.ok(request.system.includes('5–8 条'))
  // 最新一轮放在最后。
  assert.ok(request.input.lastIndexOf('那报价多少') > request.input.indexOf('王磊的单子'))
})

test('交接请求：没有用户发言就放弃', () => {
  assert.equal(buildHandoffRequest([]), null)
  assert.equal(buildHandoffRequest([{ role: 'assistant', text: '在的。' }]), null)
  assert.equal(buildHandoffRequest(null), null)
})

test('交接请求：按轮数与总字数裁剪，先丢最早的', () => {
  const turns = []
  for (let i = 0; i < 30; i += 1) turns.push({ role: 'user', text: `第${i}句` + 'x'.repeat(50) })
  const request = buildHandoffRequest(turns, { maxTurns: 5, maxChars: 200, maxCharsPerTurn: 20 })
  assert.ok(request)
  const lines = request.input.split('\n').filter((line) => line.startsWith('用户：'))
  assert.ok(lines.length >= 1 && lines.length <= 5)
  assert.ok(request.input.includes('第29句'))
  assert.ok(!request.input.includes('第0句'))
})

test('交接摘要清洗：空 / （无）不要，代码围栏去掉，超长截断', () => {
  assert.equal(cleanHandoff(''), '')
  assert.equal(cleanHandoff('   \n  '), '')
  assert.equal(cleanHandoff('（无）'), '')
  assert.equal(cleanHandoff('(无)'), '')
  assert.equal(cleanHandoff('无。'), '')
  const cleaned = cleanHandoff('```\n- 王磊：A4 彩色 3 张\n- 待确认：要不要塑封\n```')
  assert.equal(cleaned, '- 王磊：A4 彩色 3 张\n- 待确认：要不要塑封')
  assert.equal(cleanHandoff('x'.repeat(1000), { maxChars: 10 }).length, 10)
})

test('交接段文本：带「可能过时」的提醒，空摘要不生成', () => {
  assert.equal(handoffSectionText(''), '')
  const text = handoffSectionText('- 王磊的单子还没报价')
  assert.match(text, /可能变化/)
  assert.match(text, /王磊的单子/)
})

test('换段保留：触发换段的那一句要跟着进新的一段', () => {
  const kept = rotationHistory('  帮我查一下昨天那张单子  ')
  assert.deepEqual(kept.turns, [{ role: 'user', text: '帮我查一下昨天那张单子' }])
  assert.equal(kept.pending, '帮我查一下昨天那张单子')
  // 没有这句（工具主动开新一段、旧会话取不到）：清空即可
  assert.deepEqual(rotationHistory(''), { turns: [], pending: '' })
  assert.deepEqual(rotationHistory(undefined), { turns: [], pending: '' })
})

test('换段快照：空快照不能把刚说的那句擦掉，已经有也不重复', () => {
  const text = '帮我查一下昨天那张单子'
  // 快照抢在这句入库之前回来：补在末尾
  assert.deepEqual(withPendingTurn([], text), [{ role: 'user', text }])
  assert.deepEqual(withPendingTurn([{ role: 'user', text: '上一句' }], text), [
    { role: 'user', text: '上一句' },
    { role: 'user', text },
  ])
  // 快照里本来就有：原样返回，不插第二遍
  const withIt = [{ role: 'user', text }, { role: 'assistant', text: '在查' }]
  assert.deepEqual(withPendingTurn(withIt, text), withIt)
  // 入参不被改写
  assert.equal(withIt.length, 2)
  // 没有要补的就原样（复制）返回
  assert.deepEqual(withPendingTurn([{ role: 'assistant', text: '好' }], ''), [{ role: 'assistant', text: '好' }])
})
