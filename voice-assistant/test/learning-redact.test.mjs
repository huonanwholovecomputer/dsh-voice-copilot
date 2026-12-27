import test from 'node:test'
import assert from 'node:assert/strict'

import { redactText } from '../learning.js'

test('原有脱敏不回归：手机号留前 3 后 4、身份证与 wxid 打码', () => {
  const out = redactText('手机 13812345678，身份证 110101199003071234，wxid_abc123')
  assert.equal(out, '手机 138****5678，身份证 1101**************，wxid_***')
})

test('普通业务文本不被误伤', () => {
  const text = '订单号 HN2026-0001，金额 12.5 元，文件 助学金申请表.docx，时间 2026-12-16 19:30'
  assert.equal(redactText(text), text)
})

test('普通 URL（无密钥参数）保持原样', () => {
  const text = 'https://example.com/docs?page=2&sort=asc'
  assert.equal(redactText(text), text)
})

test('Authorization: Bearer / Basic 保留方案名、token 打码', () => {
  assert.equal(redactText('Authorization: Bearer abcdef1234567890'), 'Authorization: Bearer [redacted]')
  assert.equal(redactText('Authorization: Basic YWxhZGRpbjpvcGVuc2VzYW1l'), 'Authorization: Basic [redacted]')
})

test('Bearer token 里的手机号不会部分泄漏', () => {
  assert.equal(redactText('Authorization: Bearer 13812345678abcdef'), 'Authorization: Bearer [redacted]')
})

test('URL 密钥参数值打码、参数名保留', () => {
  const text =
    'https://api.example.com/v1?key=abc123secret&api_key=def456secret&token=ghi789secret&access_token=jkl012secret'
  assert.equal(
    redactText(text),
    'https://api.example.com/v1?key=[redacted]&api_key=[redacted]&token=[redacted]&access_token=[redacted]',
  )
})

test('sk- 厂商密钥整段打码', () => {
  assert.equal(redactText('key=sk-proj-1234567890abcdef'), 'key=[redacted]')
})

test('Google API key（AIza…）整段打码', () => {
  assert.equal(redactText('key AIzaSyD-1234567890abcdefghijklmnopqrstu'), 'key [redacted]')
})

test('JWT 三段整段打码', () => {
  const jwt =
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
  assert.equal(redactText(`token ${jwt} ok`), 'token [redacted] ok')
})

test('空串与非字符串返回空串', () => {
  assert.equal(redactText(''), '')
  assert.equal(redactText(undefined), '')
  assert.equal(redactText(null), '')
})
