import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import {
  fetchWuuudJson,
  wuuudAuthHeaders,
  wuuudBackendPort,
  wuuudBaseUrl,
  wuuudToken,
  wuuudTokenPaths,
} from '../wuuud-auth.js'

// 用临时数据目录，绝不碰真实 %APPDATA% 里的 Token。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wuuud-auth-js-'))
const dataDir = path.join(tmp, 'userdata')
const outDir = path.join(tmp, 'custom-output')
fs.mkdirSync(dataDir, { recursive: true })
fs.mkdirSync(outDir, { recursive: true })
fs.writeFileSync(path.join(dataDir, 'desktop-settings.json'), JSON.stringify({
  backendPort: 23456,
  outputDir: outDir,
}), 'utf8')
fs.writeFileSync(path.join(outDir, 'runtime_settings.json'), JSON.stringify({
  mcp_token: 'js-token-1',
}), 'utf8')
// 默认 output 目录里放另一份，验证 outputDir 优先生效；删掉自定义那份时还能回落
fs.mkdirSync(path.join(dataDir, 'output'), { recursive: true })
fs.writeFileSync(path.join(dataDir, 'output', 'runtime_settings.json'), JSON.stringify({
  mcp_token: 'fallback-token',
}), 'utf8')

const saved = {}
for (const key of ['WXCHAT_WUUUD_DATA_DIR', 'WXCHAT_MCP_TOKEN', 'WXCHAT_RUNTIME_SETTINGS', 'WXCHAT_API_BASE']) {
  saved[key] = process.env[key]
  delete process.env[key]
}
process.env.WXCHAT_WUUUD_DATA_DIR = dataDir

after(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('wuuud 端口/Token 从 desktop-settings.json 与 outputDir 的 runtime_settings.json 读', () => {
  assert.equal(wuuudBackendPort(), 23456)
  assert.equal(wuuudBaseUrl(), 'http://127.0.0.1:23456')
  const paths = wuuudTokenPaths()
  assert.ok(paths.includes(path.join(outDir, 'runtime_settings.json')))
  assert.ok(paths.includes(path.join(dataDir, 'output', 'runtime_settings.json')))
  assert.equal(wuuudToken(), 'js-token-1')
  assert.equal(wuuudAuthHeaders().Authorization, 'Bearer js-token-1')
  assert.equal(wuuudAuthHeaders({ Accept: 'application/json' }).Accept, 'application/json')
})

test('WXCHAT_MCP_TOKEN 覆盖文件，WXCHAT_API_BASE 覆盖端口', () => {
  process.env.WXCHAT_MCP_TOKEN = 'env-token'
  process.env.WXCHAT_API_BASE = 'http://127.0.0.1:20392'
  try {
    assert.equal(wuuudToken(), 'env-token')
    assert.equal(wuuudBackendPort(), 20392)
  } finally {
    delete process.env.WXCHAT_MCP_TOKEN
    delete process.env.WXCHAT_API_BASE
  }
  assert.equal(wuuudToken(), 'js-token-1')
  assert.equal(wuuudTokenPaths()[0], path.join(outDir, 'runtime_settings.json'))
})

test('fetchWuuudJson 每次请求现读 Token（重置后自动跟上），并带 Bearer', async () => {
  const seen = []
  const server = http.createServer((req, res) => {
    seen.push(req.headers.authorization || '')
    const tokenFile = path.join(outDir, 'runtime_settings.json')
    const expected = JSON.parse(fs.readFileSync(tokenFile, 'utf8')).mcp_token
    if (req.headers.authorization !== `Bearer ${expected}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ detail: 'bad token' }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ status: 'success', ok: true }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const first = await fetchWuuudJson(`${base}/api/chat/accounts`, 2000)
    assert.equal(first.ok, true)
    assert.equal(seen.at(-1), 'Bearer js-token-1')

    fs.writeFileSync(path.join(outDir, 'runtime_settings.json'), JSON.stringify({
      mcp_token: 'js-token-2',
    }), 'utf8')
    const second = await fetchWuuudJson(`${base}/api/chat/accounts`, 2000)
    assert.equal(second.ok, true)
    assert.equal(seen.at(-1), 'Bearer js-token-2')
    assert.deepEqual(seen, ['Bearer js-token-1', 'Bearer js-token-2'])
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('没读到 Token 时 fetchWuuudJson 收到 401 会抛错（不静默返回空）', async () => {
  fs.rmSync(path.join(outDir, 'runtime_settings.json'), { force: true })
  assert.equal(wuuudToken(), 'fallback-token', '自定义 outputDir 没文件时回落到默认 output 目录')
  fs.rmSync(path.join(dataDir, 'output', 'runtime_settings.json'), { force: true })
  const server = http.createServer((req, res) => {
    res.writeHead(req.headers.authorization ? 200 : 401, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(req.headers.authorization ? { ok: true } : { detail: 'no token' }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    assert.equal(wuuudToken(), '')
    assert.equal(wuuudAuthHeaders().Authorization, undefined)
    await assert.rejects(() => fetchWuuudJson(`${base}/api/chat/accounts`, 2000), /HTTP 401/)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
