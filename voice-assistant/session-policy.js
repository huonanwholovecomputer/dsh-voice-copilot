/**
 * 会话轮转的纯策略：什么时候该换段、换段时给模型看什么、拿回来的摘要怎么收。
 *
 * 这里不碰 fs / 定时器 / 宿主服务，index.js 只负责把状态喂进来、把结果写回去，
 * 所以可以直接用 node --test 验（见 test/session-policy.test.mjs）。
 */

// 交接摘要的系统提示。要求「只写事实」，因为语音助手下一段会把它当成前情，
// 编出来的内容会直接被念给用户听。
const HANDOFF_SYSTEM = [
  '你在给一个语音助手做「换段交接」。',
  '下面会给出上一段对话的最近若干轮。请输出 5–8 条极简要点，供新的一段对话开头使用，只写：',
  '1) 说话的人是谁、在和助手办什么事；',
  '2) 已经确认的事实（单号、金额、文件名、时间、地点等）；',
  '3) 还没做完或待确认的事。',
  '规则：只写对话里出现过的事实，不猜、不编；不寒暄、不解释；每条一行，行首用「- 」；',
  '如果对话里没有值得交接的内容，只输出「（无）」。',
].join('\n')

/**
 * 是否因为「空闲太久」该换一段。
 *
 * @param {object} input
 * @param {number} input.now 当前时间（ms）
 * @param {number} [input.lastActiveAt] 这一会话里最后一次人类发言（ms）；新会话没有
 * @param {number} [input.createdAt] 会话创建时间（ms），给升级前的老会话兜底
 * @param {number} [input.idleMinutes] 阈值（分钟），<= 0 表示关闭
 * @returns {boolean}
 */
export function shouldRotateSession({ now, lastActiveAt, createdAt, idleMinutes } = {}) {
  const minutes = Number(idleMinutes)
  if (!Number.isFinite(minutes) || minutes <= 0) return false
  const stamp = Number(lastActiveAt) || Number(createdAt) || 0
  const at = Number(now) || Date.now()
  if (!(stamp > 0)) return false
  return at - stamp >= minutes * 60_000
}

/**
 * 把最近几轮对话裁成一次交接摘要请求。
 *
 * 从末尾往前取，保证「刚才在办什么」一定在里面；只保留用户和助手的正文，
 * 没有用户发言（比如只有助手自说自话）就返回 null，不浪费一次模型调用。
 *
 * @param {Array<{role: string, text: string}>} turns
 * @param {{maxTurns?: number, maxCharsPerTurn?: number, maxChars?: number}} [limits]
 * @returns {{system: string, input: string} | null}
 */
export function buildHandoffRequest(turns, limits = {}) {
  const maxTurns = Number(limits.maxTurns) > 0 ? Number(limits.maxTurns) : 12
  const perTurn = Number(limits.maxCharsPerTurn) > 0 ? Number(limits.maxCharsPerTurn) : 320
  const total = Number(limits.maxChars) > 0 ? Number(limits.maxChars) : 3000
  const list = Array.isArray(turns) ? turns : []
  const picked = []
  let budget = total
  for (let i = list.length - 1; i >= 0 && picked.length < maxTurns; i -= 1) {
    const turn = list[i]
    if (!turn || typeof turn.text !== 'string') continue
    const role = turn.role === 'assistant' ? '助手' : '用户'
    const text = turn.text.replace(/\s+/g, ' ').trim().slice(0, perTurn)
    if (!text) continue
    const line = `${role}：${text}`
    if (line.length + 1 > budget) break
    budget -= line.length + 1
    picked.unshift(line)
  }
  if (!picked.some((line) => line.startsWith('用户：'))) return null
  return {
    system: HANDOFF_SYSTEM,
    input: `上一段对话（从早到晚）：\n${picked.join('\n')}`,
  }
}

/**
 * 换段时浮窗该看到的历史：旧回放全清，但触发换段的那一句要留下。
 *
 * 这一句是用户「说完才触发换段」的那句话，属于新的一段；不留下的话，
 * 浮窗会在换段那一瞬间把它擦掉，用户看到的就是自己刚说的话凭空消失。
 *
 * @param {string} [keepText]
 * @returns {{turns: Array<{role: 'user', text: string}>, pending: string}}
 */
export function rotationHistory(keepText) {
  const text = String(keepText || '').trim()
  return {
    turns: text ? [{ role: 'user', text }] : [],
    pending: text,
  }
}

/**
 * 把「刚说的那句」补进快照：新会话的第一份快照常常抢在这句入库之前回来，
 * 不补的话刚留下的那行会被空快照再擦一次。已经在里面就原样返回。
 *
 * @param {Array<{role: string, text: string}>} turns
 * @param {string} [pendingText]
 * @returns {Array<{role: string, text: string}>}
 */
export function withPendingTurn(turns, pendingText) {
  const text = String(pendingText || '').trim()
  const list = Array.isArray(turns) ? turns.slice() : []
  if (!text) return list
  if (list.some((turn) => turn && turn.role === 'user' && turn.text === text)) return list
  list.push({ role: 'user', text })
  return list
}

/**
 * 收模型给的摘要：去掉空行和代码围栏，拒绝「（无）」，留一个上限。
 *
 * @param {string} text
 * @param {{maxChars?: number}} [limits]
 * @returns {string}
 */
export function cleanHandoff(text, limits = {}) {
  const maxChars = Number(limits.maxChars) > 0 ? Number(limits.maxChars) : 800
  const body = String(text || '')
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('```'))
    .join('\n')
    .trim()
  if (!body) return ''
  if (/^[（(【[]?\s*无\s*[）)】\]]?[。.]?$/.test(body)) return ''
  return body.slice(0, maxChars)
}

/**
 * 拼成新会话里的一段系统提示。刻意写明「可能已经过时」，不然模型会把
 * 半小时前的单号当成当前事实。
 *
 * @param {string} summary
 * @returns {string}
 */
export function handoffSectionText(summary) {
  const body = String(summary || '').trim()
  if (!body) return ''
  return [
    '【上一段的交接】下面是上一段对话结束时留下的要点（时间已经过去，细节可能变化，必要时用工具重新确认，别把它当成当前事实硬套）：',
    body,
  ].join('\n')
}
