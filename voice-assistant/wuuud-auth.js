/**
 * wuuud（原 WCDA）2.9.0 的本地接入参数：端口 + API Token + 带鉴权的 GET。
 *
 * 2026-12-22 实测：
 *   · 端口在 %APPDATA%\wechat-data-analysis-desktop\desktop-settings.json 的 backendPort
 *     （默认 10392；桌面端设置页改端口会写这里）。
 *   · 业务接口都要 `Authorization: Bearer <mcp_token>`；Token 在
 *     `<output>\runtime_settings.json` 的 mcp_token 字段（桌面端仍沿用旧数据目录名
 *     wechat-data-analysis-desktop）。设置页「重置 Token」会换值，所以每次请求现读。
 *   · /api/admin/* 只给桌面界面（403 desktop_ui_required），宿主机上的 DSH 插件读不到。
 *
 * 这里只读两个本地 JSON，不发任何写请求。
 */
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

const DEFAULT_PORT = 10392
const DATA_DIR_NAME = 'wechat-data-analysis-desktop'

export function wuuudDataDir() {
  const override = String(process.env.WXCHAT_WUUUD_DATA_DIR || '').trim()
  if (override) return override
  const appdata = process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming')
  return path.join(appdata, DATA_DIR_NAME)
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
}

function envApiPort() {
  const raw = String(process.env.WXCHAT_API_BASE || '').trim()
  if (!raw) return null
  try {
    const url = new URL(raw)
    if (!/^(127\.0\.0\.1|localhost|::1)$/.test(url.hostname)) return null
    const port = Number(url.port)
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null
  } catch {
    return null
  }
}

/** 当前 wuuud 后端端口：WXCHAT_API_BASE（可选）> desktop-settings.json > 10392。 */
export function wuuudBackendPort() {
  const fromEnv = envApiPort()
  if (fromEnv) return fromEnv
  const settings = readJsonFile(path.join(wuuudDataDir(), 'desktop-settings.json'))
  const port = Number(settings && settings.backendPort)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : DEFAULT_PORT
}

export function wuuudBaseUrl() {
  return `http://127.0.0.1:${wuuudBackendPort()}`
}

/** runtime_settings.json 可能的位置（自定义 outputDir 时跟着走）。 */
export function wuuudTokenPaths() {
  const paths = []
  const override = String(process.env.WXCHAT_RUNTIME_SETTINGS || '').trim()
  if (override) paths.push(override)
  const dataDir = wuuudDataDir()
  const settings = readJsonFile(path.join(dataDir, 'desktop-settings.json'))
  const outputDir = String((settings && settings.outputDir) || '').trim()
  if (outputDir) paths.push(path.join(outputDir, 'runtime_settings.json'))
  paths.push(path.join(dataDir, 'output', 'runtime_settings.json'))
  return [...new Set(paths)]
}

/** wuuud API Token；WXCHAT_MCP_TOKEN 可显式覆盖（测试/排障用）。 */
export function wuuudToken() {
  const override = String(process.env.WXCHAT_MCP_TOKEN || '').trim()
  if (override) return override
  for (const file of wuuudTokenPaths()) {
    const data = readJsonFile(file)
    const token = String((data && data.mcp_token) || '').trim()
    if (token) return token
  }
  return ''
}

export function wuuudAuthHeaders(extra = {}) {
  const headers = { ...extra }
  const token = wuuudToken()
  if (token) headers.Authorization = `Bearer ${token}`
  return headers
}

/** GET JSON，自动带 wuuud 的 Bearer Token；非 200 抛错（404/401 都先看错误文案）。
 *  2026-12-25：后端经本机兼容网关读取（冷读约 3–5s），默认超时从 4s 放宽到 12s；
 *  网关会预热 sessions/contacts 缓存，热请求 <100ms。 */
export function fetchWuuudJson(url, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const headers = wuuudAuthHeaders({ Accept: 'application/json' })
    let request
    try {
      request = http.get(url, { timeout: timeoutMs, headers }, (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () => {
          if (response.statusCode !== 200) {
            reject(new Error(`HTTP ${response.statusCode}`))
            return
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
          } catch (error) {
            reject(error)
          }
        })
        response.on('error', reject)
      })
    } catch (error) {
      reject(error)
      return
    }
    request.on('timeout', () => request.destroy(new Error('timeout')))
    request.on('error', reject)
  })
}
