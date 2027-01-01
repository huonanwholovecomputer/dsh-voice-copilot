import test from 'node:test'
import assert from 'node:assert/strict'

import hotkeyRules from '../hotkey.cjs'

const { DEFAULT_HOTKEY, parseHotkey, normalizeHotkey, toAccelerator, hotkeyError } = hotkeyRules

test('默认热键是 Ctrl+Alt+Q', () => {
  assert.equal(DEFAULT_HOTKEY, 'Ctrl+Alt+Q')
  assert.equal(toAccelerator(DEFAULT_HOTKEY), 'Control+Alt+Q')
  assert.equal(normalizeHotkey(''), DEFAULT_HOTKEY)
  assert.equal(normalizeHotkey('不是热键'), DEFAULT_HOTKEY)
})

test('自定义热键会规范化大小写、别名与修饰键顺序', () => {
  assert.equal(normalizeHotkey('ctrl+alt+j'), 'Ctrl+Alt+J')
  assert.equal(normalizeHotkey(' alt + CONTROL + q '), 'Ctrl+Alt+Q')
  assert.equal(normalizeHotkey('Shift+Ctrl+F5'), 'Ctrl+Shift+F5')
  assert.equal(normalizeHotkey('win+alt+space'), 'Alt+Win+Space')
  assert.equal(normalizeHotkey('F9'), 'F9')
  assert.equal(normalizeHotkey('ctrl+alt+plus'), 'Ctrl+Alt+Plus')
  assert.equal(normalizeHotkey('Ctrl+Alt+Q'), 'Ctrl+Alt+Q')
})

test('拒绝不完整或不安全的组合', () => {
  for (const bad of ['Q', 'Shift+Q', 'Shift+F5+Q', 'Ctrl+Alt', 'Ctrl+', 'Ctrl+Alt+Q+W', 'Ctrl+Alt+Foo', 'Ctrl+Alt+Q+Q']) {
    assert.equal(parseHotkey(bad).ok, false, bad)
    assert.ok(hotkeyError(bad), bad)
  }
  assert.match(parseHotkey('Shift+Q').error, /Ctrl、Alt 或 Win/)
  assert.match(parseHotkey('Ctrl+Alt').error, /主按键/)
  assert.match(parseHotkey('Ctrl+Alt+Q+W').error, /只能有一个主按键/)
})

test('Electron accelerator 与展示写法分开', () => {
  assert.equal(toAccelerator('Ctrl+Shift+Q'), 'Control+Shift+Q')
  assert.equal(toAccelerator('Win+Alt+Q'), 'Alt+Super+Q')
  assert.equal(toAccelerator('Ctrl+Alt+Up'), 'Control+Alt+Up')
  assert.equal(toAccelerator('Ctrl+Alt+F12'), 'Control+Alt+F12')
  assert.equal(toAccelerator('Ctrl+Alt+Foo'), '')
})
