/**
 * lib/watch.mjs —— 私信常驻盯梢
 * ============================================================================
 * 每 5 秒一拍、按 watchSec（默认 30 秒）节流，用纯 HTTP 读一次私信（约 1 秒，不开浏览器）。
 * 发现「对方新说的话」就把上下文转给值班鱼；第一拍只立基准，不把历史重播一遍。
 *
 * 和浏览器轮询的区别：这条路不抢登录态、不弹窗口、不占 profile，
 * 所以可以一直开着；真被风控/过期了再退回浏览器（由上层决定）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { recordExchange } from './dm-memory.mjs'

const TICK_MS = 5000

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}

function writeJson(file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8')
    fs.renameSync(tmp, file)
  } catch { /* 状态写不进去不影响盯梢 */ }
}

export function createWatcher({ home, log = () => {}, reply, send, getConfig }) {
  const stateFile = path.join(home, 'watch-state.json')
  const logFile = path.join(home, 'chat-watch.log')
  const state = readJson(stateFile, { peers: {}, checks: 0, notified: 0 })
  state.peers = state.peers || {}
  let timer = null
  let busy = false
  let lastRun = 0
  let stopped = false

  const wlog = (msg) => {
    const line = `[${new Date().toISOString()}] ${msg}`
    try { fs.appendFileSync(logFile, line + '\n') } catch { /* 忽略 */ }
    log(msg)
  }

  const save = (patch = {}) => {
    Object.assign(state, patch)
    writeJson(stateFile, state)
  }

  const secOf = () => {
    const cfg = (typeof getConfig === 'function' ? getConfig() : {}) || {}
    const dm = cfg.dm || {}
    return Math.max(10, Math.min(300, Number(dm.watchSec) || 30))
  }

  const enabled = () => {
    const cfg = (typeof getConfig === 'function' ? getConfig() : {}) || {}
    return Boolean(cfg.dm && cfg.dm.watch === true)
  }

  async function tick() {
    if (stopped || busy) return
    if (!enabled()) return
    if (Date.now() - lastRun < secOf() * 1000) return
    busy = true
    lastRun = Date.now()
    try {
      // 每拍先把磁盘上的基准读回来：插件重载 / 手动改 state 之后不会用内存里的旧值
      const disk = readJson(stateFile, {})
      if (disk && disk.peers && typeof disk.peers === 'object') state.peers = disk.peers
      const cfg = (typeof getConfig === 'function' ? getConfig() : {}) || {}

      const { listConversations } = await import('./im-http.mjs')
      const list = await listConversations({ limit: 10, channel: cfg.browserChannel })
      state.checks = (state.checks || 0) + 1
      if (!list.ok) {
        state.failStreak = (state.failStreak || 0) + 1
        save({ lastCheckAt: Date.now(), lastResult: 'error', lastError: String(list.error || '').slice(0, 120) })
        if (state.failStreak === 3) wlog('连续 3 次读不到私信：' + (list.error || '未知'))
        return
      }
      if (state.failStreak) { wlog(`已恢复（之前连续失败 ${state.failStreak} 次）`); state.failStreak = 0 }

      let freshTotal = 0
      for (const c of list.conversations || []) {
        if (c.type !== 1) continue // 群聊走浏览器那条路，这里先不碰
        const peer = String(c.peerUid || c.convId)
        const msgs = c.messages || []
        const theirs = msgs.filter((m) => m.from === 'them' && m.at)
        const st = state.peers[peer] || { lastAt: 0, primed: false }
        const nick = String(c.nick || c.nickname || c.nickName || c.name || st.nick || '')
        if (!st.primed) {
          state.peers[peer] = { lastAt: theirs.length ? theirs[theirs.length - 1].at : 0, primed: true, ...(nick ? { nick } : {}) }
          wlog(`接上（${peer}）：基准 ${state.peers[peer].lastAt || '无对方消息'}，历史不重播`)
          continue
        }
        const fresh = theirs.filter((m) => m.at > st.lastAt)
        if (!fresh.length) continue
        const newAt = fresh[fresh.length - 1].at
        const fails = Number(st.fails || 0)
        // 先只记「试过了」：lastAt 要等真回出去（或明确跳过、或重试到上限）才推进，
        // 否则发失败一次就把这几条算成已读，消息永远没人回
        state.peers[peer] = { ...st, primed: true, fails: fails + 1, ...(nick ? { nick } : {}) }
        const consume = () => { state.peers[peer] = { lastAt: newAt, primed: true, fails: 0, ...(nick ? { nick } : {}) } }
        state.notified = (state.notified || 0) + fresh.length
        freshTotal += fresh.length

        const known = nick
        // 上下文不含本轮这几条（否则模型会看到重复）
        const cut = Math.max(0, msgs.length - fresh.length)
        const recent = msgs.slice(0, cut).slice(-8).map((m) => ({
          role: m.from === 'them' ? 'user' : 'assistant',
          content: String(m.text || '').replace(/\s+/g, ' ').slice(0, 200),
        }))
        const freshTexts = fresh.map((m) => String(m.text || '').replace(/\s+/g, ' ').slice(0, 300))

        let answer = ''
        try {
          if (typeof reply !== 'function') throw new Error('没接上模型通道')
          const r = await reply({ peer, nick: known, recent, fresh: freshTexts })
          if (!r || !r.ok) throw new Error((r && r.error) || '生成失败')
          answer = String(r.text || '').trim()
        } catch (e) {
          wlog(`新消息 ${fresh.length} 条（${peer}）→ 生成失败（第 ${fails + 1} 次）：${String(e?.message || e).slice(0, 120)}`)
          if (fails + 1 >= 5) consume()
          save({ lastCheckAt: Date.now(), lastResult: 'reply_failed', lastError: String(e?.message || e).slice(0, 120) })
          continue
        }

        if (!answer || /^跳过/.test(answer)) {
          wlog(`新消息 ${fresh.length} 条（${peer}）→ 这次不回：${(answer || '空').slice(0, 20)}`)
          consume()
          save({ lastCheckAt: Date.now(), lastResult: 'skipped' })
          continue
        }

        let sent = { ok: false, error: '没有发送通道' }
        try {
          if (typeof send === 'function') sent = await send({ peer, nick: known, text: answer })
        } catch (e) {
          sent = { ok: false, error: String(e?.message || e) }
        }
        if (sent && sent.ok) {
          consume()
          try {
            recordExchange(home, { peer, nick: known, incoming: freshTexts, answer })
          } catch { /* 记忆写不进去也不影响这一句已经发出去 */ }
          wlog(`新消息 ${fresh.length} 条（${peer}）→ 已回：${answer.slice(0, 40)}`)
          save({
            lastNewAt: fresh[fresh.length - 1].at,
            lastNewText: String(fresh[fresh.length - 1].text || '').slice(0, 40),
            lastResult: 'ok_new',
            lastError: '',
            lastReply: answer.slice(0, 80),
          })
        } else {
          const giveUp = fails + 1 >= 5
          if (giveUp) consume()
          wlog(`新消息 ${fresh.length} 条（${peer}）→ 发送失败（第 ${fails + 1} 次${giveUp ? '，放弃这几条' : '，下一拍重试'}）：${(sent && sent.error) || '未知'}`)
          save({ lastResult: 'send_failed', lastError: String((sent && sent.error) || '').slice(0, 120) })
        }
      }
      if (!freshTotal) save({ lastCheckAt: Date.now(), lastResult: 'ok', lastError: '' })
    } catch (e) {
      save({ lastCheckAt: Date.now(), lastResult: 'error', lastError: String(e?.message || e).slice(0, 120) })
      wlog('这一拍出错（已兜住）：' + String(e?.message || e).slice(0, 120))
    } finally {
      busy = false
    }
  }

  const start = () => {
    if (timer) return { ok: true, already: true }
    stopped = false
    timer = setInterval(() => { tick().catch(() => {}) }, TICK_MS)
    if (timer && typeof timer.unref === 'function') timer.unref()
    wlog('盯梢已启动（每 ' + secOf() + ' 秒读一次）')
    return { ok: true }
  }

  const stop = () => {
    stopped = true
    if (timer) { clearInterval(timer); timer = null }
    wlog('盯梢已停止')
    return { ok: true }
  }

  const status = () => ({
    running: Boolean(timer),
    enabled: enabled(),
    everySec: secOf(),
    peers: Object.keys(state.peers || {}).length,
    checks: state.checks || 0,
    notified: state.notified || 0,
    lastCheckAt: state.lastCheckAt || 0,
    lastResult: state.lastResult || '',
    lastError: state.lastError || '',
    failStreak: state.failStreak || 0,
  })

  return { start, stop, status, tick }
}
