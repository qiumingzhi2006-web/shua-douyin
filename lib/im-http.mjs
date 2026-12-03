/**
 * lib/im-http.mjs —— 纯 HTTP 读抖音私信（不常驻浏览器、只读）
 *
 * 路子：抖音网页版自己的 IM 走 imapi.douyin.com 的 protobuf 接口，只认 Cookie。
 * 一次请求拿全部已建立会话 + 每会话最近 N 条消息，带真实毫秒时间戳和发送者 uid。
 * 写消息不在这里（发送仍走 runner.mjs 的浏览器流程）。
 *
 * 已知边界：
 *   · 只拿得到「已建立会话」（好友/聊过的）；陌生人首条走别的接口，没做。
 *   · Cookie 会过期：这里缓存 12 小时，拿到"未登录"会重读一次浏览器登录态。
 */
import { chromium } from 'playwright-core'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const HOME = process.env.SHUA_DOUYIN_HOME || path.join(os.homedir(), '.dsh', 'shua-douyin')
const PROFILE_DIR = path.join(HOME, 'profile')
const COOKIE_CACHE = path.join(HOME, 'cookie-cache.json')
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
const IM_HOST = 'https://imapi.douyin.com'
const WWW = 'https://www.douyin.com'
const COMMON = 'device_platform=webapp&aid=6383&channel=channel_pc_web&pc_client_type=1'
const CACHE_TTL_MS = 12 * 3600 * 1000

/* ---------------- protobuf（BigInt 安全：19 位 uid 不会截断） ---------------- */
const ev = (n) => {
  let v = BigInt(n)
  const o = []
  for (;;) {
    const b = Number(v & 0x7Fn)
    v >>= 7n
    if (v) o.push(b | 0x80)
    else { o.push(b); return Buffer.from(o) }
  }
}
const encV = (fn, n) => Buffer.concat([ev((fn << 3) | 0), ev(n)])
const encLD = (fn, d) => {
  const b = Buffer.isBuffer(d) ? d : Buffer.from(String(d), 'utf8')
  return Buffer.concat([ev((fn << 3) | 2), ev(b.length), b])
}
const rv = (b, i) => {
  let shift = 0n
  let result = 0n
  for (;;) {
    const x = b[i++]
    result |= BigInt(x & 0x7F) << shift
    if (!(x & 0x80)) return [result, i]
    shift += 7n
  }
}
export const parsePb = (b) => {
  const m = new Map()
  let i = 0
  while (i < b.length) {
    let tag
    try { [tag, i] = rv(b, i) } catch { break }
    const fn = Number(tag >> 3n)
    const wt = Number(tag & 7n)
    if (!fn) break
    let val
    try {
      if (wt === 0) { [val, i] = rv(b, i) }
      else if (wt === 1) { val = b.subarray(i, i + 8); i += 8 }
      else if (wt === 5) { val = b.subarray(i, i + 4); i += 4 }
      else if (wt === 2) {
        let ln
        ;[ln, i] = rv(b, i)
        ln = Number(ln)
        val = b.subarray(i, i + ln)
        i += ln
      } else break
    } catch { break }
    if (!m.has(fn)) m.set(fn, [])
    m.get(fn).push(val)
  }
  return m
}
const g1 = (m, k) => (m.get(k) ? m.get(k)[0] : undefined)
const asStr = (v) => (v == null ? '' : Buffer.isBuffer(v) ? v.toString('utf8') : String(v))

const SEQ = [10000 + (Date.now() % 89)]
const buildEnvelope = (cmd, body) => {
  SEQ[0] += 1
  const kv = (k, v) => encLD(15, Buffer.concat([encLD(1, k), encLD(2, v)]))
  return Buffer.concat([
    encV(1, cmd), encV(2, SEQ[0]), encLD(3, '0.1.8'), Buffer.from([0x22, 0x00]),
    encV(5, 3), encV(6, 1), encLD(7, '0d50935:feat/pc-im-group'), encLD(8, body),
    encLD(9, '0'), encLD(11, 'douyin_pc'), encLD(14, '360000'),
    kv('session_aid', '6383'), kv('session_did', '0'), kv('app_name', 'douyin_pc'),
    kv('priority_region', 'cn'), kv('user_agent', UA), kv('cookie_enabled', 'true'),
    kv('browser_language', 'zh-CN'), kv('browser_platform', 'Win32'), kv('browser_name', 'Mozilla'),
    kv('browser_version', '5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'),
    kv('browser_online', 'true'), kv('screen_width', '800'), kv('screen_height', '600'),
    kv('timezone_name', 'Asia/Shanghai'), kv('deviceId', '0'), kv('is-retry', '0'),
    encV(18, 1), encLD(21, 'douyin_web'), encLD(22, 'web_sdk'),
  ])
}

/* ---------------- Cookie：缓存 + 需要时从浏览器登录态重读 ---------------- */
function readCache() {
  try {
    const j = JSON.parse(fs.readFileSync(COOKIE_CACHE, 'utf8'))
    if (j && typeof j.cookie === 'string' && Date.now() - Number(j.at || 0) < CACHE_TTL_MS) return j.cookie
  } catch { /* 没有缓存 */ }
  return ''
}

export async function refreshCookie(channel = 'msedge') {
  let ctx = null
  try {
    ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
      channel,
      headless: false,
      viewport: { width: 1200, height: 800 },
      locale: 'zh-CN',
      args: ['--disable-blink-features=AutomationControlled', '--window-position=-32000,-32000', '--window-size=1280,800'],
    })
    const cookies = await ctx.cookies()
    const cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ')
    if (!/sessionid=/.test(cookie)) throw new Error('浏览器登录态里没有 sessionid（需要重新登录）')
    fs.mkdirSync(HOME, { recursive: true })
    fs.writeFileSync(COOKIE_CACHE, JSON.stringify({ at: Date.now(), cookie }, null, 0), 'utf8')
    return cookie
  } finally {
    if (ctx) await ctx.close().catch(() => {})
  }
}

async function getCookie({ force = false, channel } = {}) {
  if (!force) {
    const cached = readCache()
    if (cached) return cached
  }
  return refreshCookie(channel)
}

/* ---------------- 对外：我是谁 / 会话列表 ---------------- */
export async function whoAmI(cookie) {
  const res = await fetch(`${WWW}/aweme/v1/web/user/profile/self/?${COMMON}`, {
    headers: { 'User-Agent': UA, Cookie: cookie, Referer: `${WWW}/`, Origin: WWW },
  })
  const j = await res.json().catch(() => ({}))
  return { ok: res.status === 200 && Boolean(j?.user?.uid), uid: String(j?.user?.uid || ''), nickname: String(j?.user?.nickname || ''), status_code: j?.status_code }
}

const isoOf = (ms) => {
  if (!ms || ms <= 0) return ''
  const d = new Date(ms)
  return d.toISOString()
}

export async function listConversations({ limit = 20, channel, onNote } = {}) {
  const t0 = Date.now()
  let cookie = await getCookie({ channel })
  let me = await whoAmI(cookie)
  if (!me.ok) {
    onNote?.('Cookie 失效，重读浏览器登录态')
    cookie = await getCookie({ force: true, channel })
    me = await whoAmI(cookie)
    if (!me.ok) return { ok: false, error: '登录态无效（需要重新扫码登录）' }
  }

  const headers = { 'User-Agent': UA, Cookie: cookie, Referer: `${WWW}/`, Origin: WWW }
  const res = await fetch(`${IM_HOST}/v1/message/get_message_by_init`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/x-protobuf', Accept: 'application/x-protobuf' },
    body: buildEnvelope(2043, encLD(2043, Buffer.alloc(0))),
  })
  if (res.status !== 200) return { ok: false, error: `IM 接口 HTTP ${res.status}`, myUid: me.uid }
  const buf = Buffer.from(await res.arrayBuffer())
  const env = parsePb(buf)
  const status = asStr(g1(env, 4))
  if (status !== 'OK') return { ok: false, error: `IM 接口返回 ${status || '(空)'}`, myUid: me.uid }

  const wrap = parsePb(g1(env, 6) || Buffer.alloc(0))
  const sub = parsePb(g1(wrap, 2043) || Buffer.alloc(0))
  const convs = []
  for (const blob of sub.get(1) || []) {
    if (!Buffer.isBuffer(blob)) continue
    const conv = parsePb(blob)
    const core = parsePb(g1(conv, 1) || Buffer.alloc(0))
    const convId = asStr(g1(core, 1))
    const parts = convId.split(':').filter((p) => /^\d{8,}$/.test(p))
    const peer = parts.find((p) => p !== me.uid) || ''
    const messages = []
    for (const m of conv.get(2) || []) {
      if (!Buffer.isBuffer(m)) continue
      const f = parsePb(m)
      const sender = asStr(g1(f, 7))
      const raw = asStr(g1(f, 8))
      let text = ''
      try {
        const c = JSON.parse(raw)
        text = String(c.text || c.content_title || '').trim()
      } catch { text = raw.trim() }
      if (!text) continue
      const at = Number(g1(f, 10) || 0)
      messages.push({ from: sender === me.uid ? 'me' : 'them', sender, text: text.slice(0, 300), at, atText: isoOf(at) })
    }
    messages.sort((a, b) => a.at - b.at)
    convs.push({
      convId,
      type: Number(g1(core, 3) || 0),
      peerUid: peer,
      messages: messages.slice(-limit),
      last: messages[messages.length - 1] || null,
    })
  }
  convs.sort((a, b) => (b.last?.at || 0) - (a.last?.at || 0))
  return { ok: true, myUid: me.uid, myNickname: me.nickname, conversations: convs, ms: Date.now() - t0 }
}

/** 只挑「私聊 + 对方最后说话」的会话，供上层判断要不要回。 */
export function pendingConvs(list) {
  if (!list?.ok) return []
  return (list.conversations || []).filter((c) => c.type === 1 && c.last && c.last.from === 'them')
}
