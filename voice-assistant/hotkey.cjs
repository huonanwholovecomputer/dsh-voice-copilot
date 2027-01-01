/**
 * 全局热键的规范化与校验（纯函数，不依赖 Electron / Node API）。
 *
 * 插件宿主、浮窗主进程和设置页共用同一套约定：
 *   - 存储与展示：`Ctrl+Alt+Q`（修饰键固定按 Ctrl / Alt / Shift / Win 排序）
 *   - Electron 注册：`Control+Alt+Q`（Win 要写成 Super）
 *
 * 至少要有一个 Ctrl / Alt / Win 修饰键；Shift 不能单独领一个全局热键，
 * 否则会把日常打字抢走。F1–F24 允许单独使用。
 */
'use strict'

const DEFAULT_HOTKEY = 'Ctrl+Alt+Q'

const MODIFIER_ORDER = ['Ctrl', 'Alt', 'Shift', 'Win']
const MODIFIER_ALIASES = new Map([
  ['ctrl', 'Ctrl'],
  ['control', 'Ctrl'],
  ['cmdorctrl', 'Ctrl'],
  ['commandorcontrol', 'Ctrl'],
  ['alt', 'Alt'],
  ['option', 'Alt'],
  ['shift', 'Shift'],
  ['win', 'Win'],
  ['super', 'Win'],
  ['meta', 'Win'],
  ['cmd', 'Win'],
  ['command', 'Win'],
])
const KEY_ALIASES = new Map([
  [' ', 'Space'],
  ['space', 'Space'],
  ['spacebar', 'Space'],
  ['up', 'Up'],
  ['arrowup', 'Up'],
  ['down', 'Down'],
  ['arrowdown', 'Down'],
  ['left', 'Left'],
  ['arrowleft', 'Left'],
  ['right', 'Right'],
  ['arrowright', 'Right'],
  ['enter', 'Enter'],
  ['return', 'Enter'],
  ['esc', 'Esc'],
  ['escape', 'Esc'],
  ['backspace', 'Backspace'],
  ['delete', 'Delete'],
  ['del', 'Delete'],
  ['insert', 'Insert'],
  ['ins', 'Insert'],
  ['home', 'Home'],
  ['end', 'End'],
  ['pageup', 'PageUp'],
  ['pgup', 'PageUp'],
  ['pagedown', 'PageDown'],
  ['pgdn', 'PageDown'],
  ['tab', 'Tab'],
  ['plus', 'Plus'],
])

function isFunctionKey(key) {
  return /^F([1-9]|1[0-9]|2[0-4])$/.test(key)
}

function normalizeKey(token) {
  const lower = token.toLowerCase()
  if (KEY_ALIASES.has(lower)) return KEY_ALIASES.get(lower)
  if (/^[a-z]$/.test(lower)) return lower.toUpperCase()
  if (/^[0-9]$/.test(lower)) return lower
  if (isFunctionKey(lower.toUpperCase())) return lower.toUpperCase()
  return ''
}

/**
 * @param {string} value 用户填的热键，如 `ctrl+alt+q`、`Ctrl + Alt + Q`
 * @returns {{ ok: true, hotkey: string, accelerator: string, modifiers: string[], key: string }
 *   | { ok: false, error: string }}
 */
function parseHotkey(value) {
  if (typeof value !== 'string') return { ok: false, error: '快捷键需要是文本' }
  const raw = value.trim()
  if (!raw) return { ok: false, error: '还没有设置快捷键' }
  const tokens = raw.split('+').map((part) => part.trim())
  if (tokens.some((part) => !part)) {
    return { ok: false, error: '快捷键格式不对，应类似 Ctrl+Alt+Q' }
  }

  const modifiers = new Set()
  let key = ''
  let sawMainKey = false
  for (const token of tokens) {
    const lower = token.toLowerCase()
    if (MODIFIER_ALIASES.has(lower)) {
      modifiers.add(MODIFIER_ALIASES.get(lower))
      continue
    }
    sawMainKey = true
    const normalized = normalizeKey(token)
    if (!normalized) return { ok: false, error: `不支持的按键：${token}` }
    if (key) return { ok: false, error: '只能有一个主按键（再加修饰键，如 Ctrl+Alt+Q）' }
    key = normalized
  }
  if (!sawMainKey || !key) return { ok: false, error: '还要再按一个主按键（如 Q）' }

  const hasStrongModifier = modifiers.has('Ctrl') || modifiers.has('Alt') || modifiers.has('Win')
  if (!hasStrongModifier && !isFunctionKey(key)) {
    return { ok: false, error: '至少需要 Ctrl、Alt 或 Win 之一（Shift 不能单独做全局热键）' }
  }

  const ordered = MODIFIER_ORDER.filter((name) => modifiers.has(name))
  const hotkey = [...ordered, key].join('+')
  const accelerator = [
    ...ordered.map((name) => (name === 'Ctrl' ? 'Control' : name === 'Win' ? 'Super' : name)),
    key,
  ].join('+')
  return { ok: true, hotkey, accelerator, modifiers: ordered, key }
}

/** 合法就返回规范写法，否则返回 fallback（默认是 Ctrl+Alt+Q）。 */
function normalizeHotkey(value, fallback = DEFAULT_HOTKEY) {
  const parsed = parseHotkey(value)
  return parsed.ok ? parsed.hotkey : fallback
}

/** 转成 Electron `globalShortcut.register` 认的 accelerator；不合法返回空串。 */
function toAccelerator(value) {
  const parsed = parseHotkey(value)
  return parsed.ok ? parsed.accelerator : ''
}

/** 不合法的原因；合法返回空串。 */
function hotkeyError(value) {
  const parsed = parseHotkey(value)
  return parsed.ok ? '' : parsed.error
}

module.exports = {
  DEFAULT_HOTKEY,
  parseHotkey,
  normalizeHotkey,
  toAccelerator,
  hotkeyError,
}
