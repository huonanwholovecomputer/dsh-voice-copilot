// ===========================================================
// 小印浮窗 · 渲染层逻辑
// 只做三件事：画界面、把麦克风转成 16 kHz 单声道 Float32 推给主进程、把操作发回去。
// 所有能力都来自 preload 注入的 window.xiaoyin（见 desktop/CONTRACT.md）。
// ===========================================================

(function () {
  'use strict'

  /* ---------------- 0. preload 兜底 ---------------- */

  // 直接用浏览器打开 index.html 时没有 preload，界面仍要能跑（截图/调试用）。
  const stub = {
    onState: () => () => {},
    onMessages: () => () => {},
    onToast: () => () => {},
    send: () => Promise.resolve(),
    hide: () => Promise.resolve(),
    focusSession: () => Promise.resolve(),
    setWake: () => Promise.resolve(),
    cancel: () => Promise.resolve(),
    stopRecording: () => Promise.resolve({ ok: true, stopped: false }),
    resize: () => {},
    voiceprint: {
      status: () => Promise.resolve({ ok: true, available: false, enabled: false, enrolled: false, threshold: 0, reason: 'stub' }),
      enroll: () => Promise.resolve({ ok: false, error: 'stub' }),
      cancel: () => Promise.resolve({ ok: true }),
      accept: () => Promise.resolve({ ok: false, error: 'stub' }),
      drop: () => Promise.resolve({ ok: false }),
      remove: () => Promise.resolve({ ok: false }),
      onEvent: () => () => {},
    },
    audio: {
      start: () => Promise.resolve({ ok: true, sampleRate: 16000, device: 'stub' }),
      stop: () => Promise.resolve(),
      push: () => {},
    },
  }
  const api = window.xiaoyin || stub

  /* ---------------- 1. DOM ---------------- */

  const $ = (id) => document.getElementById(id)
  const card = $('card')
  const brandEl = $('brand')
  const emptyTitle = $('emptyTitle')
  const emptySub = $('emptySub')
  const thread = $('thread')
  const list = $('list')
  const emptyEl = $('empty')
  const hintText = $('hintText')
  const statusEl = $('status')
  const statusTextEl = $('statusText')
  const micRetry = $('micRetry')
  const timerEl = $('timer')
  const meterEl = $('meter')
  const composer = $('composer')
  const input = $('input')
  const sendBtn = $('sendBtn')
  const toastEl = $('toast')
  const toastText = $('toastText')

  // 声纹面板
  const vpEl = $('vp')
  const vpTitleEl = $('vpTitle')
  const vpTextEl = $('vpText')
  const vpPrimaryEl = $('vpPrimary')
  const vpSecondaryEl = $('vpSecondary')
  const vpCloseEl = $('vpClose')
  const vpLiveEl = $('vpLive')
  const vpLiveTimeEl = $('vpLiveTime')
  const vpLiveLabelEl = $('vpLiveLabel')
  const voiceprintBtn = $('voiceprintBtn')

  /* ---------------- 2. 状态 ---------------- */

  const VALID_PHASES = ['sleeping', 'recording', 'thinking', 'replying', 'error']

  const state = {
    phase: 'sleeping',
    level: 0,
    wake: true,
    name: '语音助手',
    hotkey: 'Ctrl+Alt+J',
    hint: '说「语音助手」就能叫出来，或按 Ctrl+Alt+J',
    recordingMs: 0,
    error: '',
    // 正在跑的工具名；非空时底部那行显示「正在调用工具」而不是「正在思考」
    tool: '',
  }

  let lastStateAt = performance.now()
  let micError = ''
  let audioStarting = false
  let audioGraph = null
  // 主进程说了算：它按「关掉唤醒词是否释放麦克风」的策略推 mic true/false。
  // false 时这里连 getUserMedia 都不发，任务栏的麦克风图标才会真的灭。
  let micAllowed = null

  /* ---------------- 3. 状态渲染 ---------------- */

  function renderState() {
    card.dataset.phase = state.phase

    const name = String(state.name || '语音助手')
    if (brandEl) brandEl.textContent = name
    document.title = name
    if (emptyTitle) emptyTitle.textContent = `说声「${name}」，或者直接打字`
    if (emptySub) emptySub.textContent = `按 ${String(state.hotkey || 'Ctrl+Alt+J').toUpperCase()} 也能把窗口叫出来`

    const isError = state.phase === 'error'
    const micFailed = !!micError && !isError
    hintText.textContent = isError
      ? state.error || '出了点问题，稍后再试'
      : micFailed
        ? '麦克风不可用：' + micError
        : state.hint
    hintText.classList.toggle('err', isError || micFailed)
    micRetry.classList.toggle('show', micFailed)

    // 「思考中」只在等第一个字的时候出现：说完了、模型还在想，界面不能像卡死。
    // 正在跑工具时换成「调用工具中」，并把标签名带到会话底部那一行里。
    const tool = String(state.tool || '')
    if (statusEl) {
      statusEl.classList.toggle('on', state.phase === 'thinking' || (Boolean(tool) && state.phase === 'replying'))
      if (statusTextEl) statusTextEl.textContent = tool ? '调用工具中' : '思考中'
    }
    syncTyping()

    if (state.phase === 'recording') {
      meterEl.classList.add('on')
      ensureRecordingLoop()
    } else {
      meterEl.classList.remove('on')
      resetMeter()
    }
  }

  /* ---------------- 4. 录音计时 ---------------- */

  // 主进程按 ~10Hz 推 recordingMs，本地用锚点插值，让秒数连续跳。
  const recClock = { active: false, ms: 0, at: 0 }

  function syncRecordingClock() {
    if (state.phase !== 'recording') {
      recClock.active = false
      return
    }
    const now = performance.now()
    const reported = Math.max(0, Number(state.recordingMs) || 0)
    if (!recClock.active) {
      recClock.active = true
      recClock.ms = reported
      recClock.at = now
      return
    }
    const shown = recClock.ms + (now - recClock.at)
    // 和主进程报的秒数偏差超过 260ms 就以主进程为准，避免长时间累积漂移
    if (Math.abs(shown - reported) > 260) {
      recClock.ms = reported
      recClock.at = now
    } else if (reported > shown + 40) {
      recClock.ms = reported
      recClock.at = now
    }
  }

  function formatMs(ms) {
    const total = Math.max(0, Math.floor(ms / 1000))
    const m = Math.floor(total / 60)
    const s = total % 60
    return m + ':' + String(s).padStart(2, '0')
  }

  /* ---------------- 5. 电平波形 ---------------- */

  const meter = { hist: [], smooth: 0, raf: 0, canvas: null, ctx: null, w: 0, h: 0, dpr: 0 }

  function resetMeter() {
    meter.hist.length = 0
    meter.smooth = 0
    if (meter.ctx && meter.w > 0) {
      meter.ctx.clearRect(0, 0, meter.w, meter.h)
    }
    if (meter.raf) {
      cancelAnimationFrame(meter.raf)
      meter.raf = 0
    }
  }

  function ensureCanvas() {
    const c = $('levelCanvas')
    const w = Math.max(1, c.clientWidth)
    const h = Math.max(1, c.clientHeight)
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    if (!meter.canvas || meter.w !== w || meter.h !== h || meter.dpr !== dpr) {
      c.width = Math.round(w * dpr)
      c.height = Math.round(h * dpr)
      const ctx = c.getContext('2d')
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      meter.canvas = c
      meter.ctx = ctx
      meter.w = w
      meter.h = h
      meter.dpr = dpr
    }
    return meter
  }

  // 严格由 level 驱动：历史环形缓冲 + 平滑跟随，没有随机数。
  function drawMeter() {
    const m = ensureCanvas()
    const ctx = m.ctx
    const mid = m.h / 2
    const barW = 3
    const gap = 2
    const step = barW + gap
    const count = Math.max(16, Math.min(160, Math.floor((m.w - 2) / step)))

    // 跟随主进程给的 level（本身已平滑），这里再补一层短平滑，跳变时不生硬
    const target = Math.max(0, Math.min(1, Number(state.level) || 0))
    meter.smooth += (target - meter.smooth) * 0.28

    meter.hist.push(meter.smooth)
    if (meter.hist.length > count) meter.hist.splice(0, meter.hist.length - count)
    while (meter.hist.length < count) meter.hist.unshift(0)

    ctx.clearRect(0, 0, m.w, m.h)

    for (let i = 0; i < count; i += 1) {
      const raw = meter.hist[i]
      const v = Math.pow(Math.max(0, Math.min(1, raw)), 0.55)
      // 固定的、由索引决定的细微包络，让波形有手绘感（不是随机数）
      const wobble = 0.88 + 0.12 * Math.sin(i * 0.85)
      const bh = Math.max(3, v * wobble * (m.h - 2))
      const x = 1 + i * step
      // 亮度只跟幅度走：安静的地方暗，响的地方亮
      const alpha = 0.2 + 0.66 * Math.min(1, v * 1.35)
      ctx.fillStyle = 'rgba(79,140,255,' + alpha.toFixed(3) + ')'
      const y = mid - bh / 2
      if (typeof ctx.roundRect === 'function') {
        ctx.beginPath()
        ctx.roundRect(x, y, barW, bh, barW / 2)
        ctx.fill()
      } else {
        ctx.fillRect(x, y, barW, bh)
      }
    }
  }

  function recordingFrame() {
    meter.raf = 0
    if (state.phase !== 'recording') return
    syncRecordingClock()
    const shownMs = recClock.ms + (performance.now() - recClock.at)
    timerEl.textContent = formatMs(shownMs)
    vpSyncLive(shownMs)
    drawMeter()
    meter.raf = requestAnimationFrame(recordingFrame)
  }

  function ensureRecordingLoop() {
    if (!meter.raf) meter.raf = requestAnimationFrame(recordingFrame)
  }

  /* ---------------- 6. 消息 ---------------- */

  let messages = []
  let lastSignature = ''

  function atBottom() {
    return thread.scrollHeight - thread.scrollTop - thread.clientHeight < 48
  }

  function pinToBottom() {
    // 等一次布局，再贴底，避免本帧新内容还没算进 scrollHeight
    requestAnimationFrame(() => {
      thread.scrollTop = thread.scrollHeight
    })
  }

  // 录音电平条出现/消失、窗口缩放都会改变可视高度。用「变化前」的三个量判断用户
  // 当时是不是贴着底看：是就继续保持贴底，否则底部那行会被硬切掉。
  let metrics = { sh: 0, st: 0, ch: 0 }
  function syncScrolled() {
    const t = thread
    // 顶部/底部渐隐：真的滚动了才加，静止时保持首行清晰
    t.classList.toggle('scrolled', t.scrollTop > 8)
    t.classList.toggle('detached', t.scrollHeight - t.scrollTop - t.clientHeight > 2)
    metrics = { sh: t.scrollHeight, st: t.scrollTop, ch: t.clientHeight }
  }
  thread.addEventListener('scroll', syncScrolled, { passive: true })
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(() => {
      const wasBottom = metrics.sh - metrics.st - metrics.ch < 48
      if (wasBottom) thread.scrollTop = thread.scrollHeight
      syncScrolled()
    }).observe(thread)
  }

  function cursorEl() {
    const el = document.createElement('span')
    el.className = 'cursor'
    return el
  }

  function buildMessage(msg) {
    const el = document.createElement('div')
    const role = msg.role
    el.className = 'msg ' + (role === 'user' ? 'user' : role === 'system' ? 'system' : 'assistant')
    if (msg.id) el.dataset.id = String(msg.id)

    const text = typeof msg.text === 'string' ? msg.text : String(msg.text == null ? '' : msg.text)

    if (role === 'assistant') {
      // 多段：空行分段，段内换行保留
      const paras = text.split(/\n{2,}/)
      const parts = paras.length > 0 ? paras : ['']
      parts.forEach((p) => {
        const div = document.createElement('div')
        div.className = 'para'
        div.textContent = p.replace(/^\n+|\n+$/g, '')
        el.appendChild(div)
      })
      if (msg.streaming) {
        const last = el.lastElementChild || el
        last.appendChild(cursorEl())
      }
    } else {
      el.textContent = text
    }
    return el
  }

  function renderMessages(forceStick) {
    // 清空列表会把 scrollTop 打回 0，先记住位置：贴底就滚到底，否则还原
    const prevTop = thread.scrollTop
    const stick = !!forceStick || atBottom()
    list.textContent = ''
    for (let i = 0; i < messages.length; i += 1) {
      list.appendChild(buildMessage(messages[i]))
    }
    // list 每次清空重建，typing row 得重新挂回去
    if (messages.length > 0) list.appendChild(typingRow)
    emptyEl.classList.toggle('hidden', messages.length > 0)
    syncTyping(stick)
    if (stick) {
      pinToBottom()
    } else {
      thread.scrollTop = prevTop
    }
    syncScrolled()
  }

  // 事件和启动快照会撞车：先到的算数，晚到的那份只补空档
  let gotState = false
  let gotMessages = false

  function onMessages(next) {
    gotMessages = true
    const arr = Array.isArray(next) ? next : []
    const sig = JSON.stringify(arr)
    if (sig === lastSignature) return
    const prevCount = messages.length
    const last = arr[arr.length - 1]
    const grewWithUser = arr.length > prevCount && last && last.role === 'user'
    messages = arr
    lastSignature = sig
    renderMessages(grewWithUser)
  }

  // 等答复：发出去之后、回复回来之前，在会话底部留一行「正在思考」。
  // 标题栏那个小胶囊太容易看漏，跑工具（打印、微信）十几秒时窗口看着就像卡死了。
  const typingRow = document.createElement('div')
  typingRow.className = 'thinking'
  typingRow.setAttribute('role', 'status')
  typingRow.setAttribute('aria-live', 'polite')

  const typingText = document.createElement('span')
  typingText.className = 'thinking-text'
  typingText.textContent = '正在思考'

  const typingDots = document.createElement('span')
  typingDots.className = 'thinking-dots'
  typingDots.setAttribute('aria-hidden', 'true')
  for (let i = 0; i < 3; i += 1) typingDots.appendChild(document.createElement('i'))

  typingRow.appendChild(typingText)
  typingRow.appendChild(typingDots)

  function awaitingReply() {
    const phase = state.phase
    // 工具在跑就一定有话要等：这时哪怕上一条已经是助手消息（工具调用的中场），
    // 这一行也得留着，否则十几秒的工具调用期间窗口看着就是死的。
    if (state.tool) return messages.length > 0
    if (phase !== 'thinking' && phase !== 'replying') return false
    if (messages.length === 0) return false
    const last = messages[messages.length - 1]
    if (!last) return false
    // 回复已经到了：正在一字一字滚，就不叠这一行。
    // （phase 还是 thinking 但最后一条已经是助手消息，说明是跑工具的中场，照常显示。）
    if (phase === 'replying' && last.role === 'assistant') return false
    return true
  }

  let typingOn = false
  let typingTimer = 0

  function setTyping(on, stick) {
    if (on === typingOn) return
    typingOn = on
    typingRow.classList.toggle('on', on)
    if (on && (stick || atBottom())) pinToBottom()
  }

  function syncTyping(stick) {
    // 文案跟着状态走：跑工具时直接说是哪个工具，别让用户以为模型在空转。
    const label = state.tool ? `正在调用工具：${state.tool}` : '正在思考'
    if (typingText.textContent !== label) typingText.textContent = label
    typingRow.classList.toggle('tool', Boolean(state.tool))
    const want = awaitingReply()
    if (want) {
      if (typingOn || typingTimer) return
      // 收尾时 done 和 turn-end 常常前后脚到，等 240ms 还缺答复才亮，
      // 免得每句话说完都闪一下「正在思考」。
      typingTimer = setTimeout(() => {
        typingTimer = 0
        if (awaitingReply()) setTyping(true, stick)
      }, 240)
      return
    }
    if (typingTimer) {
      clearTimeout(typingTimer)
      typingTimer = 0
    }
    setTyping(false)
  }

  function onState(payload) {
    if (!payload || typeof payload !== 'object') return
    gotState = true
    if (VALID_PHASES.indexOf(payload.phase) >= 0) state.phase = payload.phase
    state.level = clamp01(payload.level)
    if (typeof payload.wake === 'boolean') state.wake = payload.wake
    if (typeof payload.mic === 'boolean') setMicAllowed(payload.mic)
    if (typeof payload.name === 'string' && payload.name.trim()) state.name = payload.name.trim()
    if (typeof payload.hotkey === 'string' && payload.hotkey.trim()) state.hotkey = payload.hotkey.trim()
    if (typeof payload.hint === 'string') state.hint = payload.hint
    if (typeof payload.recordingMs === 'number' && isFinite(payload.recordingMs)) {
      state.recordingMs = Math.max(0, payload.recordingMs)
    }
    if (typeof payload.error === 'string') state.error = payload.error
    if (typeof payload.tool === 'string') state.tool = payload.tool.trim()
    lastStateAt = performance.now()
    if (state.phase !== 'recording') {
      state.level = 0
    }
    syncRecordingClock()
    renderState()
  }

  function clamp01(v) {
    const n = Number(v)
    if (!isFinite(n)) return 0
    return n < 0 ? 0 : n > 1 ? 1 : n
  }

  /* ---------------- 7. 输入与发送 ---------------- */

  function autoGrow() {
    input.style.height = 'auto'
    const h = Math.min(96, Math.max(24, input.scrollHeight))
    input.style.height = h + 'px'
  }

  function syncSendButton() {
    sendBtn.disabled = input.value.trim().length === 0
  }

  function submit() {
    const text = input.value.replace(/[ \t\r\n]+$/, '')
    if (!text.trim()) {
      input.value = ''
      autoGrow()
      syncSendButton()
      return
    }
    input.value = ''
    autoGrow()
    syncSendButton()
    pinToBottom()
    Promise.resolve(api.send(text)).catch((err) => {
      console.warn('[xiaoyin] send 失败', err)
    })
    input.focus()
  }

  input.addEventListener('input', () => {
    autoGrow()
    syncSendButton()
  })

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault()
      submit()
    }
  })

  // Esc 只「暂停」当前这一下：停录 / 打断回复，窗口留着不收起（收起请点 ×）
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      Promise.resolve(api.cancel()).catch(() => {})
    }
  })

  sendBtn.addEventListener('click', () => {
    submit()
  })

  $('closeBtn').addEventListener('click', () => {
    Promise.resolve(api.hide()).catch(() => {})
  })

  $('backToSession').addEventListener('click', () => {
    Promise.resolve(api.focusSession()).catch(() => {})
  })

  // 停止录音：结束这一句、照常送去识别（Esc 是整段丢掉，别混）
  $('stopRecording').addEventListener('click', (e) => {
    e.preventDefault()
    Promise.resolve(api.stopRecording()).catch(() => {})
  })

  // 点消息区空白处把焦点还给输入框（别抢走文字选中）
  thread.addEventListener('mousedown', (e) => {
    if (e.target.closest('.msg')) return
    if (e.target.closest('button')) return
    window.setTimeout(() => input.focus(), 0)
  })

  /* ---------------- 8. 轻提示 ---------------- */

  let toastTimer = 0

  function showToast(text, kind) {
    if (!text) return
    toastText.textContent = String(text)
    toastEl.classList.toggle('warn', kind === 'warn')
    // 重新触发一次过渡
    toastEl.classList.remove('show')
    void toastEl.offsetWidth
    toastEl.classList.add('show')
    window.clearTimeout(toastTimer)
    toastTimer = window.setTimeout(() => {
      toastEl.classList.remove('show')
    }, 1800)
  }

  /* ---------------- 9. 采音 ---------------- */

  function describeMicError(err) {
    if (!err) return '未知错误'
    const name = err.name || ''
    if (name === 'NotAllowedError' || name === 'SecurityError') return '麦克风权限被拒绝'
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return '没有检测到麦克风'
    if (name === 'NotReadableError' || name === 'TrackStartError') return '麦克风被其它程序占用'
    if (name === 'OverconstrainedError') return '麦克风不支持所需参数'
    if (name === 'AbortError') return '采音被中断'
    return err.message || String(err)
  }

  /**
   * 主进程放行 / 收回麦克风。
   * 收回时一定要真把 track 停掉，否则任务栏的麦克风图标还会亮着（这正是用户报的现象）。
   */
  function setMicAllowed(on) {
    if (micAllowed === on) return
    micAllowed = on
    if (!on) {
      teardownAudio()
      micError = ''
      renderState()
      return
    }
    if (!audioGraph && !audioStarting) startAudio()
  }

  function teardownAudio() {
    const g = audioGraph
    audioGraph = null
    if (!g) return
    try {
      if (g.node) {
        if (g.node.port) g.node.port.onmessage = null
        g.node.onaudioprocess = null
        g.node.disconnect()
      }
    } catch (e) {
      /* 已断开 */
    }
    try {
      if (g.source) g.source.disconnect()
    } catch (e) {
      /* 已断开 */
    }
    try {
      if (g.mute) g.mute.disconnect()
    } catch (e) {
      /* 已断开 */
    }
    try {
      if (g.stream) g.stream.getTracks().forEach((t) => t.stop())
    } catch (e) {
      /* 已释放 */
    }
    try {
      if (g.ctx && g.ctx.state !== 'closed') g.ctx.close()
    } catch (e) {
      /* 已关闭 */
    }
    try {
      Promise.resolve(api.audio.stop()).catch(() => {})
    } catch (e) {
      /* 主进程没实现也无所谓 */
    }
  }

  async function startAudio() {
    if (micAllowed === false) return
    if (audioGraph || audioStarting) return
    audioStarting = true
    micError = ''

    const g = { ctx: null, stream: null, source: null, node: null, mute: null }
    try {
      // 先让主进程记录「开始采音」；它没实现也不阻塞本地采音
      let info = null
      try {
        info = await api.audio.start()
      } catch (err) {
        console.warn('[xiaoyin] audio.start 调用失败，继续本地采音', err)
      }
      if (info && info.ok === false) {
        throw new Error(info.error || '主进程未允许采音')
      }

      const media = navigator.mediaDevices
      if (!media || typeof media.getUserMedia !== 'function') {
        throw new Error('当前环境不支持 getUserMedia')
      }
      g.stream = await media.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          // 自动增益会把底噪一起放大（实测电平常年 0.99），端点检测会误判成「有人在说」
          autoGainControl: false,
        },
      })
      // 等权限弹窗的这几百毫秒里主进程可能已经改主意（比如用户刚把唤醒词关了）
      if (micAllowed === false) {
        try {
          g.stream.getTracks().forEach((t) => t.stop())
        } catch (e) {
          /* 已释放 */
        }
        try {
          Promise.resolve(api.audio.stop()).catch(() => {})
        } catch (e) {
          /* 忽略 */
        }
        return
      }
      audioGraph = g

      try {
        g.ctx = new AudioContext({ sampleRate: 16000, latencyHint: 'interactive' })
      } catch (e) {
        // 部分设备不接受 16 kHz，退回默认采样率，把真实采样率一起报给主进程
        g.ctx = new AudioContext({ latencyHint: 'interactive' })
      }
      if (g.ctx.state === 'suspended') {
        try {
          await g.ctx.resume()
        } catch (e) {
          /* 忽略，后面还有机会恢复 */
        }
      }

      g.source = g.ctx.createMediaStreamSource(g.stream)

      let via = 'worklet'
      try {
        await g.ctx.audioWorklet.addModule('pcm-worklet.js')
        g.node = new AudioWorkletNode(g.ctx, 'pcm-tap', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
          channelCount: 1,
          channelCountMode: 'explicit',
        })
        g.node.port.onmessage = (ev) => {
          const samples = ev.data
          if (samples instanceof Float32Array && samples.length > 0) {
            api.audio.push(samples, g.ctx.sampleRate)
          }
        }
      } catch (err) {
        // 回退：老式 ScriptProcessorNode（CSP/环境不支持 worklet 时仍能采音）
        console.warn('[xiaoyin] AudioWorklet 不可用，回退 ScriptProcessorNode', err)
        via = 'script-processor'
        g.node = g.ctx.createScriptProcessor(1024, 1, 1)
        g.node.onaudioprocess = (ev) => {
          const src = ev.inputBuffer.getChannelData(0)
          api.audio.push(new Float32Array(src), g.ctx.sampleRate)
        }
      }

      g.mute = g.ctx.createGain()
      g.mute.gain.value = 0
      g.source.connect(g.node)
      g.node.connect(g.mute)
      g.mute.connect(g.ctx.destination)

      const onTrackEnded = () => {
        if (audioGraph !== g) return
        micError = '麦克风已断开'
        teardownAudio()
        renderState()
      }
      g.stream.getAudioTracks().forEach((t) => t.addEventListener('ended', onTrackEnded))

      console.info('[xiaoyin] 采音已启动 · ' + g.ctx.sampleRate + ' Hz · ' + via)
    } catch (err) {
      micError = describeMicError(err)
      console.warn('[xiaoyin] 采音启动失败', err)
      if (g.stream) {
        try {
          g.stream.getTracks().forEach((t) => t.stop())
        } catch (e) {
          /* 已释放 */
        }
      }
      if (g.ctx && g.ctx.state !== 'closed') {
        try {
          g.ctx.close()
        } catch (e) {
          /* 已关闭 */
        }
      }
      if (audioGraph === g) audioGraph = null
      try {
        Promise.resolve(api.audio.stop()).catch(() => {})
      } catch (e) {
        /* 忽略 */
      }
    } finally {
      audioStarting = false
      renderState()
    }
  }

  micRetry.addEventListener('click', (e) => {
    e.stopPropagation()
    if (audioStarting || micAllowed === false) return
    micError = ''
    teardownAudio()
    renderState()
    startAudio()
  })

  /* ---------------- 9.5 拖边缘改尺寸 ---------------- */

  // 窗口是透明无边框的（main.js 里刻意 resizable:false，开了原生 resizable
  // 有可能把透明/圆角打坏），所以原生边框拖不了。这里在卡片外那圈 12px
  // 透明边上铺了 8 个隐形把手：按下记起始尺寸，移动时按屏幕坐标算想要的
  // 绝对宽高，rAF 节流后交给主进程 setBounds（主进程负责夹最小尺寸、钉对边）。
  const EDGE_CURSOR = {
    n: 'ns-resize',
    s: 'ns-resize',
    e: 'ew-resize',
    w: 'ew-resize',
    nw: 'nwse-resize',
    se: 'nwse-resize',
    ne: 'nesw-resize',
    sw: 'nesw-resize',
  }

  const resize = { active: false, edge: '', startX: 0, startY: 0, width: 0, height: 0, raf: 0, pending: null }

  function flushResize() {
    resize.raf = 0
    const pending = resize.pending
    resize.pending = null
    if (!pending || !resize.active) return
    try {
      api.resize(pending.width, pending.height, pending.edge)
    } catch (err) {
      console.warn('[xiaoyin] 改尺寸失败', err)
    }
  }

  function onResizeMove(event) {
    if (!resize.active) return
    const dx = event.screenX - resize.startX
    const dy = event.screenY - resize.startY
    const growsLeft = resize.edge.includes('w')
    const growsRight = resize.edge.includes('e')
    const growsTop = resize.edge.includes('n')
    const growsBottom = resize.edge.includes('s')
    resize.pending = {
      // 往上/往左拖是「长个子」，符号要反过来
      width: resize.width + (growsLeft ? -dx : growsRight ? dx : 0),
      height: resize.height + (growsTop ? -dy : growsBottom ? dy : 0),
      edge: resize.edge,
    }
    if (!resize.raf) resize.raf = requestAnimationFrame(flushResize)
  }

  function endResize() {
    if (!resize.active) return
    resize.active = false
    if (resize.raf) cancelAnimationFrame(resize.raf)
    resize.raf = 0
    resize.pending = null
    document.body.classList.remove('resizing')
    document.body.style.cursor = ''
    window.removeEventListener('pointermove', onResizeMove)
    window.removeEventListener('pointerup', endResize)
    window.removeEventListener('pointercancel', endResize)
  }

  function startResize(edge, event) {
    if (event.button !== 0) return
    event.preventDefault()
    resize.active = true
    resize.edge = edge
    resize.startX = event.screenX
    resize.startY = event.screenY
    resize.width = window.innerWidth
    resize.height = window.innerHeight
    document.body.classList.add('resizing')
    // body.resizing 里所有元素都 inherit 光标，拖到卡片上也还是双箭头
    document.body.style.cursor = EDGE_CURSOR[edge] || 'nwse-resize'
    try {
      event.target.setPointerCapture(event.pointerId)
    } catch (err) {
      /* 拿不到指针捕获也能靠 window 上的监听收尾 */
    }
    window.addEventListener('pointermove', onResizeMove)
    window.addEventListener('pointerup', endResize)
    window.addEventListener('pointercancel', endResize)
  }

  function bindResizeGrips() {
    document.querySelectorAll('.grip').forEach((grip) => {
      const edge = grip.dataset.edge || 'se'
      grip.addEventListener('pointerdown', (event) => startResize(edge, event))
    })
    // 尺寸变了要重新量一遍：输入框高度、消息区贴底、电平画布都按新宽度算
    window.addEventListener('resize', () => {
      autoGrow()
      syncSendButton()
      syncScrolled()
    })
  }

  /* ---------------- 10. 启动 ---------------- */

  function bindSubscriptions() {
    try {
      api.onState(onState)
      api.onMessages(onMessages)
      api.onToast((payload) => {
        if (!payload) return
        showToast(payload.text, payload.kind)
      })
    } catch (err) {
      console.warn('[xiaoyin] 订阅主进程事件失败', err)
    }
  }

  function buildDivider() {
    // 柔和的手绘感正弦：q 段 + 反射 t 段，宽度铺满 640 的 viewBox
    const path = $('dividerPath')
    if (!path) return
    let d = 'M0 5 q8 -2.4 16 0'
    for (let i = 0; i < 39; i += 1) d += ' t16 0'
    path.setAttribute('d', d)
  }

  /* ---------------- 9. 声纹（只认机主） ---------------- */

  const vpApi = api.voiceprint || {}
  const vpState = { mode: '', status: null, want: 3, index: 0 }

  // 面板一开就把标题栏的计时盖住了，录制中得在面板里自己报秒数。
  function vpSyncLive(ms) {
    if (!vpLiveEl) return
    const live = vpState.mode === 'enroll' && state.phase === 'recording' && !vpEl.hidden
    vpLiveEl.hidden = !live
    if (!live) return
    const index = Math.min(Number(vpState.index) || 0, Math.max(0, (Number(vpState.want) || 3) - 1))
    vpLiveTimeEl.textContent = formatMs(ms)
    vpLiveLabelEl.textContent = `正在听第 ${index + 1} 句…`
  }

  function vpHideLive() {
    if (vpLiveEl) vpLiveEl.hidden = true
  }

  function vpOpen() {
    if (vpEl) vpEl.hidden = false
  }

  function vpClose() {
    if (vpEl) vpEl.hidden = true
    vpState.mode = ''
    vpHideLive()
  }

  function vpRender({ title, text, primary, secondary }) {
    if (!vpEl) return
    vpOpen()
    vpHideLive()
    vpTitleEl.textContent = title
    vpTextEl.textContent = text
    const setBtn = (el, spec) => {
      if (!el) return
      if (!spec) {
        el.hidden = true
        el.textContent = ''
        el.onclick = null
        return
      }
      el.hidden = false
      el.textContent = spec.label
      el.onclick = spec.onClick
    }
    setBtn(vpPrimaryEl, primary)
    setBtn(vpSecondaryEl, secondary)
  }

  function vpRenderStatus(status) {
    const s = status || {}
    if (!s.available) {
      vpRender({
        title: '声纹不可用',
        text: `没加载到声纹模型：${s.reason || '模型缺失'}\n把 3dspeaker 的 CAM++ 模型放到 models/ 下就能用。`,
      })
      return
    }
    if (!s.enrolled) {
      vpRender({
        title: '声纹 · 还没注册',
        text: `点「录制 3 句」，连着说三句两三秒的话（内容随便）。\n注册后唤醒小印时会先验一下是不是你，相似度低于 ${s.threshold} 就先问你。`,
        primary: { label: '录制 3 句', onClick: () => vpStartEnroll(s.samples || 3) },
      })
      return
    }
    const selfCheck = Number(s.selfCheck)
    vpRender({
      title: '声纹 · 已注册',
      text: `已记住你的声音（${s.samples || 3} 句${Number.isFinite(selfCheck) ? `，自检 ${selfCheck.toFixed(2)}` : ''}）。\n阈值 ${s.threshold}：像你的才直接接话，不像会先弹这一下面板。`,
      primary: { label: '重新录制', onClick: () => vpStartEnroll(3) },
      secondary: { label: '删除声纹', onClick: () => vpRemove() },
    })
  }

  async function vpRefresh() {
    let status = null
    try {
      status = await vpApi.status()
    } catch (err) {
      status = { available: false, reason: '读不到声纹状态' }
    }
    vpState.status = status
    vpRenderStatus(status)
  }

  async function vpStartEnroll(want) {
    vpState.mode = 'enroll'
    vpState.index = 0
    const result = await vpApi.enroll(want)
    if (!result || !result.ok) {
      vpState.mode = ''
      vpRender({
        title: '声纹',
        text: (result && result.error) || '没法开始录制',
        primary: { label: '重试', onClick: () => vpRefresh() },
      })
      return
    }
    vpState.want = result.want || want || 3
    vpRender({
      title: `录制声纹 · 0/${vpState.want}`,
      text: '请说话——随便一句，两三秒就行。说完停一下，我会接着录下一句。',
      secondary: { label: '取消', onClick: () => { vpApi.cancel(); vpClose() } },
    })
  }

  function vpEnrollCancel() {
    if (vpApi.cancel) Promise.resolve(vpApi.cancel()).catch(() => {})
    vpClose()
  }

  function vpRenderEnroll(p) {
    const index = Number(p.index) || 0
    const want = Number(p.want) || vpState.want || 3
    vpState.index = index
    if (p.ok === false) {
      vpRender({
        title: `录制声纹 · ${index}/${want}`,
        text: p.error || '这一句没录好，再说一次',
        secondary: { label: '取消', onClick: vpEnrollCancel },
      })
      return
    }
    vpState.mode = 'enroll'
    vpRender({
      title: `录制声纹 · ${index}/${want}`,
      text: index >= want ? '够了，正在保存…' : `第 ${index + 1} 句：再说一句两三秒的话。`,
      secondary: { label: '取消', onClick: vpEnrollCancel },
    })
  }

  function vpRenderRejected(p) {
    const score = Number(p.score)
    const thr = Number(p.threshold)
    vpRender({
      title: '这句不像你',
      text: `相似度 ${Number.isFinite(score) ? score.toFixed(2) : '?'}，低于阈值 ${Number.isFinite(thr) ? thr : '?'}。\n${p.reason ? `${p.reason}\n` : ''}如果不是你说的，选「丢弃」；是你说的话就照常发出去。`,
      primary: { label: '仍然发送', onClick: () => { vpClose(); vpApi.accept() } },
      secondary: { label: '丢弃', onClick: () => { vpClose(); vpApi.drop() } },
    })
  }

  async function vpRemove() {
    try {
      await vpApi.remove()
    } catch (err) {
      console.warn('[xiaoyin] 删除声纹失败', err)
    }
    await vpRefresh()
  }

  function bindVoiceprint() {
    if (voiceprintBtn) {
      voiceprintBtn.addEventListener('click', () => {
        if (vpEl && !vpEl.hidden) {
          vpClose()
          return
        }
        void vpRefresh()
      })
    }
    if (vpCloseEl) {
      vpCloseEl.addEventListener('click', () => {
        if (vpState.mode === 'enroll') vpEnrollCancel()
        else vpClose()
      })
    }
    if (!vpApi.onEvent) return
    vpApi.onEvent((payload) => {
      if (!payload) return
      if (payload.kind === 'rejected') {
        vpRenderRejected(payload)
        return
      }
      if (payload.kind === 'enroll-progress') {
        vpRenderEnroll(payload)
        return
      }
      if (payload.kind === 'enroll-done') {
        if (payload.ok) {
          vpClose()
          showToast('声纹已注册，往后只认你的声音', 'info')
          return
        }
        vpState.mode = ''
        vpRender({
          title: '声纹没注册上',
          text: payload.error || '样本不够，再试一次',
          primary: { label: '重试', onClick: () => vpRefresh() },
        })
        return
      }
      if (payload.kind === 'resolved') vpClose()
    })
  }

  async function boot() {
    buildDivider()
    bindSubscriptions()
    // 窗口刚起来时 history 可能比订阅早到几十毫秒，那一份就没人接了。
    // 订阅完主动要一次快照：已经在路上的事件优先，快照只补还没到的部分。
    try {
      const snap = await api.snapshot()
      if (snap && snap.state && !gotState) onState(snap.state)
      if (snap && Array.isArray(snap.messages) && !gotMessages) onMessages(snap.messages)
    } catch (err) {
      console.warn('[xiaoyin] 读取启动快照失败', err)
    }
    bindVoiceprint()
    bindResizeGrips()
    autoGrow()
    syncSendButton()
    renderState()
    renderMessages(false)

    // 少数环境里 AudioContext 会因自动播放策略停在 suspended，用户一操作就补一次恢复
    const resumeOnGesture = () => {
      if (audioGraph && audioGraph.ctx && audioGraph.ctx.state === 'suspended') {
        Promise.resolve(audioGraph.ctx.resume()).catch(() => {})
      }
    }
    window.addEventListener('pointerdown', resumeOnGesture, { passive: true })
    window.addEventListener('keydown', resumeOnGesture)

    // 先问一次主进程的麦克风策略：要求释放时，连 getUserMedia 都不发，
    // 任务栏的麦克风图标才不会一直亮着。读不到就按「允许」处理，保持旧行为。
    try {
      const s = await api.audio.state()
      if (s && typeof s.mic === 'boolean') micAllowed = s.mic
    } catch (err) {
      console.warn('[xiaoyin] 读取麦克风状态失败，按允许处理', err)
    }
    if (micAllowed === null) micAllowed = true
    if (micAllowed === false) return

    // 合同要求：页面加载完成后自动申请一次麦克风
    if (document.readyState === 'complete') {
      startAudio()
    } else {
      window.addEventListener('load', () => startAudio(), { once: true })
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true })
  } else {
    boot()
  }
})()
