#!/usr/bin/env node
/**
 * shua-douyin 的执行体：在独立 node 进程里跑（不跑在 DSH 的 Electron 主进程里），
 * 这样 playwright 与系统 Edge 的行为与普通命令行脚本一致。
 *
 * 用法：
 *   node runner.mjs --login    打开窗口扫码，最多等 8 分钟
 *   node runner.mjs --status   只读登录态
 *   node runner.mjs            刷一轮（受窗口时间/每日上限/最小间隔频控）
 *   node runner.mjs --config   打印当前配置
 *
 * 与上一代 qq-douyin-alt.js 的差别：
 *   - 不再写死任何人的路径：数据落在 $SHUA_DOUYIN_HOME（默认 ~/.dsh/shua-douyin）
 *   - 不再依赖 NapCat/OneBot 或某个特定模型：结果写到 journal 并回给调用方
 *   - 互动（点赞/收藏/评论）默认全关，由配置显式打开
 *   - 结果以 RESULT:{...} 一行输出，其余都是日志
 */
import { chromium } from 'playwright-core'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const HOME = process.env.SHUA_DOUYIN_HOME || path.join(os.homedir(), '.dsh', 'shua-douyin')
const SELF_DIR = path.dirname(fileURLToPath(import.meta.url))
const PROFILE_DIR = path.join(HOME, 'profile')
const STATE_FILE = path.join(HOME, 'state.json')
const JOURNAL_FILE = path.join(HOME, 'journal.jsonl')
const CONFIG_FILE = path.join(HOME, 'config.json')
const LOG_FILE = path.join(HOME, 'run.log')

const DEFAULTS = {
  browserChannel: 'msedge',
  feedUrl: 'https://www.douyin.com/jingxuan',
  // 每轮换一个来源：精选 / 推荐 / 热门 / 搜「大肥鱼」。哪个读不到卡片就顺延下一个
  feeds: [
    { name: '精选', url: 'https://www.douyin.com/jingxuan' },
    { name: '推荐', url: 'https://www.douyin.com/?recommend=1' },
    { name: '热门', url: 'https://www.douyin.com/hot' },
    { name: '大肥鱼', url: 'https://www.douyin.com/search/大肥鱼?type=video' },
  ],
  windowStart: 9,
  windowEnd: 22,
  maxPerDay: 6,
  minGapMin: 45,
  keepSeen: 200,
  interact: { like: false, collect: false, comment: false, reply: false },
  quota: { like: 6, collect: 4, comment: 3, reply: 2 },
  commentText: '{feel} {at}',
  atHandle: '',
  mentionWaitMs: 1500,
  hearVideo: false,
  earRunner: '',
  // 看画面：在详情页截几帧喂给视觉模型，让它像人一样「看到」视频
  seeVideo: false,
  frameCount: 3,
  frameIntervalMs: 2500,
  vision: {
    baseUrl: '',
    apiKey: '',
    model: '',
  },
  model: {
    apiKey: '',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    model: 'glm-4.5-flash',
    persona: '你是「肥鱼」，一条爱吃白饭的蓝色大肥鱼。说话短句口语，不用敬语，软萌爱摸鱼，只吐槽事情不吐槽人。',
  },
}

const FALLBACK_LINES = [
  '这条先记着，回头细看。',
  '刷到的，有点意思。',
  '留个记号，慢慢看。',
  '今天先看这些。',
]

function ensureHome() {
  fs.mkdirSync(HOME, { recursive: true })
}

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`
  try { fs.appendFileSync(LOG_FILE, line + '\n') } catch { /* 日志不影响主流程 */ }
  process.stderr.write(line + '\n')
}

function emit(obj) {
  process.stdout.write('RESULT:' + JSON.stringify(obj) + '\n')
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}

function loadConfig() {
  const raw = readJson(CONFIG_FILE, {})
  return {
    ...DEFAULTS,
    ...raw,
    interact: { ...DEFAULTS.interact, ...(raw.interact || {}) },
    model: { ...DEFAULTS.model, ...(raw.model || {}) },
  }
}

function loadState() {
  const st = readJson(STATE_FILE, null)
  const base = { date: '', count: 0, lastAt: 0, seen: [], quota: { date: '', like: 0, collect: 0, comment: 0 } }
  if (!st || typeof st !== 'object') return base
  const q = st.quota && typeof st.quota === 'object' ? st.quota : {}
  return {
    date: st.date || '',
    count: Number(st.count) || 0,
    lastAt: Number(st.lastAt) || 0,
    seen: Array.isArray(st.seen) ? st.seen : [],
    quota: { date: q.date || '', like: Number(q.like) || 0, collect: Number(q.collect) || 0, comment: Number(q.comment) || 0 },
  }
}

function saveState(st) {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(st, null, 2), 'utf8') } catch (e) { log('状态写入失败: ' + e.message) }
}

function appendJournal(entry) {
  try { fs.appendFileSync(JOURNAL_FILE, JSON.stringify({ ts: Date.now(), ...entry }) + '\n') } catch { /* 忽略 */ }
}

let UI_MODE = false

async function openBrowser({ interactive }) {
  const cfg = loadConfig()
  ensureHome()
  const args = ['--disable-blink-features=AutomationControlled']
  if (interactive) {
    args.push('--window-position=120,60', '--window-size=1200,820')
  } else {
    args.push('--window-position=-32000,-32000', '--window-size=1280,800')
  }
  const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
    channel: cfg.browserChannel,
    headless: false,
    viewport: { width: 1200, height: 800 },
    locale: 'zh-CN',
    args,
  })
  const page = ctx.pages()[0] || (await ctx.newPage())
  try { await page.bringToFront() } catch { /* 后台窗口没有前台语义 */ }
  return { ctx, page, cfg }
}

async function isLoggedIn(ctx) {
  const cookies = await ctx.cookies()
  return cookies.some((c) => ['sessionid', 'sessionid_ss', 'sid_tt', 'sid_guard'].includes(c.name) && c.value && c.value.length > 8)
}

async function doLogin() {
  const { ctx, page } = await openBrowser({ interactive: true })
  let ok = false
  try {
    await page.goto('https://www.douyin.com/', { waitUntil: 'domcontentloaded', timeout: 40000 }).catch(() => {})
    log('登录窗口已打开，请扫码登录小号（最多等 8 分钟）')
    const deadline = Date.now() + 8 * 60 * 1000
    while (Date.now() < deadline) {
      await page.waitForTimeout(3000)
      if (await isLoggedIn(ctx)) { ok = true; break }
    }
  } finally {
    await ctx.close()
  }
  log(ok ? '登录成功，登录态已保存' : '超时未检测到登录')
  emit({ ok, loggedIn: ok })
}

async function doStatus() {
  const st = loadState()
  let loggedIn = false
  try {
    const { ctx } = await openBrowser({ interactive: false })
    try { loggedIn = await isLoggedIn(ctx) } finally { await ctx.close() }
  } catch (e) {
    log('读取登录态失败: ' + e.message)
  }
  const today = new Date().toISOString().slice(0, 10)
  emit({
    ok: true,
    loggedIn,
    count: st.date === today ? st.count : 0,
    lastAt: st.lastAt,
    seen: st.seen.length,
    home: HOME,
  })
}

async function readFeed(page, feedUrl) {
  await page.goto(feedUrl, { waitUntil: 'domcontentloaded', timeout: 45000 })
  await page.waitForTimeout(6000)
  const title = await page.title()
  if (title.includes('验证码')) throw new Error('撞到验证码中间页，先人工过一次')
  const cards = new Map()
  for (let round = 0; round < 4; round++) {
    await page.mouse.wheel(0, 900)
    await page.waitForTimeout(2200)
    const batch = await page.evaluate(() => {
      const out = []
      for (const el of Array.from(document.querySelectorAll('[data-aweme-id]'))) {
        const id = el.getAttribute('data-aweme-id') || ''
        if (!/^\d{15,}$/.test(id)) continue
        const t = (el.innerText || '').replace(/\s+/g, ' ').trim()
        if (t.length < 8) continue
        out.push({ id, title: t.slice(0, 160) })
      }
      // 搜索页、热榜页没有 data-aweme-id，只能从 /video/ 链接里取
      for (const a of Array.from(document.querySelectorAll('a[href*="/video/"]'))) {
        const m = (a.getAttribute('href') || '').match(/\/video\/(\d{15,})/)
        if (!m) continue
        const t = (a.innerText || a.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim()
        if (t.length < 8) continue
        out.push({ id: m[1], title: t.slice(0, 160) })
      }
      return out.slice(0, 40)
    })
    for (const c of batch) if (!cards.has(c.id)) cards.set(c.id, c)
  }
  return [...cards.values()]
}

/** 把视频的音频直链交给「机器人耳朵」转成文字；没装耳朵时返回空串，不影响原来的一轮 */
async function transcribeAudio(cfg, url) {
  if (!url) return ''
  const ear = String(cfg.earRunner || '').trim() || path.join(SELF_DIR, '..', 'dsh-robot-ear', 'runner.mjs')
  if (!fs.existsSync(ear)) {
    log('耳朵不在预期位置：' + ear + '（可在配置 earRunner 里指过去）')
    return ''
  }
  log('把音频交给耳朵：' + url.slice(0, 90))
  return await new Promise((resolve) => {
    let out = ''
    let child
    try {
      child = spawn(process.execPath, [ear, '--run', url], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true })
    } catch (e) {
      log('启动耳朵失败：' + (e && e.message ? e.message : e))
      resolve('')
      return
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* 已退出 */ }
      log('耳朵转写超时（视频太长），本轮跳过口播，只按画面写感想')
    }, 150 * 1000)
    child.stdout.on('data', (d) => { out += d.toString() })
    child.stderr.on('data', (d) => { log('[ear] ' + d.toString().trim().slice(0, 120)) })
    child.on('close', () => {
      clearTimeout(timer)
      const line = out.split(/\r?\n/).find((l) => l.startsWith('RESULT:'))
      if (!line) { log('耳朵没给结果'); resolve(''); return }
      try {
        const r = JSON.parse(line.slice('RESULT:'.length))
        if (!r.ok) { log('耳朵转写失败：' + (r.error || '')); resolve(''); return }
        resolve(String(r.text || ''))
      } catch { resolve('') }
    })
  })
}

/** 没有模型时的兜底：从听来的口播里摘一句最像主题的，让评论真的跟内容有关 */
function pickTranscriptLine(src) {
  const marker = '（它自己口播的内容，供参考）'
  const at = String(src || '').indexOf(marker)
  if (at < 0) return ''
  const body = src.slice(at + marker.length).replace(/\s+/g, ' ')
  const parts = body.split(/[。！？!?；;，,]/).map((s) => s.trim())
    .filter((s) => s.length >= 10 && s.length <= 34 && !/我的心里|感谢观看/.test(s))
  if (!parts.length && body.length >= 12) {
    // whisper 的中文常常一个标点都不给：退化成取中段一段话，总比空着强
    const mid = Math.floor(body.length / 2)
    const seg = body.slice(Math.max(0, mid - 12), Math.min(body.length, mid + 12)).trim()
    if (seg.length >= 8) parts.push(seg)
  }
  if (!parts.length) return ''
  return parts[Math.floor(parts.length / 2)].replace(/["'“”「」]/g, '').slice(0, 34)
}

async function generateFeel(cfg, text, frames = []) {
  const apiKey = cfg.model.apiKey || process.env.SHUA_DOUYIN_API_KEY || ''
  if (!apiKey) {
    const quoted = pickTranscriptLine(text)
    if (quoted) return `听到「${quoted}」，这句我记下了`
    return FALLBACK_LINES[Math.floor(Math.random() * FALLBACK_LINES.length)]
  }
  const prompt = frames.length
    ? `你刚刷到这一条：${text}\n下面 ${frames.length} 张图是这条视频里截下来的画面（按播放顺序）。先看清楚画面里的人和事、字幕、场景，再结合这些话，用一句自己的话吐槽或感慨，40 字以内，口语，不要 emoji、不要引号、不要解释。`
    : `你刚刷到这一条：${text}\n用一句自己的话吐槽或感慨，40 字以内，口语，不要 emoji、不要引号、不要解释。`
  const withImages = (useFrames) => ({
    model: (cfg.vision && cfg.vision.model) || cfg.model.model,
    messages: [
      { role: 'system', content: cfg.model.persona },
      useFrames && frames.length
        ? {
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              ...frames.map((b64) => ({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + b64 } })),
            ],
          }
        : { role: 'user', content: prompt },
    ],
    max_tokens: 700,
  })
  const endpoint = (cfg.vision && cfg.vision.baseUrl) || cfg.model.baseUrl
  const token = (cfg.vision && cfg.vision.apiKey) || apiKey
  // 第一次带画面；带图失败（模型不支持多模态 / 图太大）就退回纯文字，别让整轮白跑
  const attempts = frames.length ? [true, false] : [false, false]
  for (let i = 0; i < attempts.length; i++) {
    const useFrames = attempts[i]
    try {
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify(withImages(useFrames)),
        signal: AbortSignal.timeout(60000),
      })
      const txt = await r.text()
      let parsed = null
      try { parsed = JSON.parse(txt) } catch { parsed = null }
      if (!parsed || !parsed.choices || !parsed.choices[0]) throw new Error('模型返回异常: ' + txt.slice(0, 120))
      let out = String(parsed.choices[0].message.content || '').replace(/["'“”]/g, '').replace(/\s+/g, ' ').trim()
      if (!out) continue
      const stop = out.search(/[。！？!?]/)
      if (stop > 0) out = out.slice(0, stop)
      if (Array.from(out).length > 50) out = Array.from(out).slice(0, 49).join('') + '…'
      return out
    } catch (e) {
      log(`模型尝试 ${i + 1}（${useFrames ? '带画面' : '纯文字'}）失败: ${e.message}`)
    }
  }
  return FALLBACK_LINES[Math.floor(Math.random() * FALLBACK_LINES.length)]
}

/* ---------- 看画面：在详情页截几帧，交给视觉模型 ---------- */

/**
 * 按播放进度截 N 帧，只截视频画面本身（不是整个网页），返回 jpeg 的 base64。
 * 视频没铺满时退回整页截图，宁可多带点界面也别空着。
 */
async function captureFrames(page, cfg) {
  const count = Math.max(1, Number(cfg.frameCount) || 3)
  const gap = Math.max(500, Number(cfg.frameIntervalMs) || 2500)
  const dir = path.join(HOME, 'frames')
  fs.mkdirSync(dir, { recursive: true })
  const rect = await page
    .evaluate(() => {
      const v = document.querySelector('video')
      if (!v) return null
      const r = v.getBoundingClientRect()
      if (!r || r.width < 200 || r.height < 200) return null
      return { x: r.x, y: r.y, width: r.width, height: r.height }
    })
    .catch(() => null)
  const clip = rect
    ? {
        x: Math.max(0, Math.round(rect.x)),
        y: Math.max(0, Math.round(rect.y)),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      }
    : undefined
  const out = []
  for (let i = 0; i < count; i++) {
    const file = path.join(dir, `frame-${Date.now()}-${i}.jpg`)
    try {
      await page.screenshot({ path: file, type: 'jpeg', quality: 70, ...(clip ? { clip } : {}) })
      const buf = fs.readFileSync(file)
      if (buf.length > 4000) out.push(buf.toString('base64'))
      fs.unlinkSync(file)
    } catch (e) {
      log(`截帧 ${i + 1} 失败: ${e.message}`)
    }
    if (i < count - 1) await page.waitForTimeout(gap)
  }
  if (out.length) log(`画面截了 ${out.length} 帧（${clip ? '只截视频区' : '整页兜底'}）`)
  return out
}

/* ---------- 互动：点赞 / 收藏 / 评论（含 @ 提及） ---------- */

const SEL = {
  like: ['[data-e2e="video-player-digg"]', '[data-e2e="feed-like"]', '[data-e2e="like-icon"]', '[data-e2e="digg-icon"]'],
  collect: ['[data-e2e="video-player-collect"]', '[data-e2e="feed-collect"]', '[data-e2e="collect-icon"]'],
  comment: ['[data-e2e="feed-comment-icon"]', '[data-e2e="video-player-comment"]', '[data-e2e="feed-comment"]', '[data-e2e="comment-icon"]'],
  commentBox: ['div[role="textbox"]', '[contenteditable]', 'input[placeholder*="精彩评论"]', 'input[placeholder*="评论"]', '[data-e2e="comment-input"]', 'div[contenteditable="true"]', 'textarea'],
  publish: ['[data-e2e="comment-publish"]', '[data-e2e="comment-publish-btn"]', 'button:has-text("发送")', 'button:has-text("发布")'],
  atItem: ['[data-e2e="comment-at-item"]', '[role="option"]', '[class*="at-list"] li', '[class*="suggest"] li'],
}

/** 额度用 -1 表示不限；其余按整数天计数 */
function quotaCap(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return 0
  return n < 0 ? -1 : Math.round(n)
}

function overQuota(used, cap) {
  return cap < 0 ? false : used >= cap
}

function quotaText(used, cap) {
  return cap < 0 ? `${used}（无上限）` : `${used}/${cap}`
}

function normalizeHandle(h) {
  const s = String(h || '').trim()
  if (!s) return ''
  return s.startsWith('@') ? s : '@' + s
}

/** 评论内容：模板里 {feel} 换成感想，{at} 换成 @账号 */
function buildComment(cfg, feel) {
  const at = normalizeHandle(cfg.atHandle)
  const tpl = String(cfg.commentText || '').trim() || '{feel} {at}'
  const text = tpl.replace(/\{feel\}/g, feel || '').replace(/\{at\}/g, at).replace(/\s+/g, ' ').trim()
  return { text, at }
}

/** 先按 data-e2e/结构化选择器点，再退回按文字点，返回 { ok, already, via } */
async function clickAny(page, selectors, texts) {
  for (const sel of selectors) {
    try {
      const el = page.locator(sel).first()
      if (!(await el.count())) continue
      if (!(await el.isVisible().catch(() => false))) continue
      const pressed = await el.getAttribute('aria-pressed').catch(() => null)
      if (pressed === 'true') return { ok: true, already: true, via: sel }
      await el.click({ timeout: 3000 })
      return { ok: true, via: sel }
    } catch { /* 换下一个选择器 */ }
  }
  const hit = await page.evaluate((words) => {
    for (const el of Array.from(document.querySelectorAll('span, div, button'))) {
      if (!el.offsetParent) continue
      const t = (el.textContent || '').trim()
      if (words.includes(t)) { el.click(); return t }
    }
    return ''
  }, texts || []).catch(() => '')
  return hit ? { ok: true, via: 'text:' + hit } : { ok: false, via: '' }
}

/**
 * @ 之后在联想候选里挑同名项；挑不到返回 false（调用方会退化成纯文字）。
 *
 * 2026-12 实测：网页版评论框键入 @xxx 后弹出的是
 *   div.atBox-outside-container > div.atBox-inner-container > div.QLIVVPgY
 *   （里面是头像 img + 昵称 span.lgAE_oZa）
 * 点中后编辑区才出现 span.douyin_mention_word，也就是真正的「蓝字可点」提及。
 * 原来那四个选择器（comment-at-item / role=option / at-list li / suggest li）一个都对不上，
 * 所以历史上每次都是 matched=false、@ 只剩纯文本。
 */
async function pickAt(page, at, waitMs, cfg) {
  const name = at.replace(/^@/, '').trim()
  if (!name) return false
  // 同一个号在抖音不同场景会下发不同的头像 uri（详情页一套、@ 弹层另一套），所以指纹允许写成数组
  const avRaw = (cfg && cfg.atAvatar) || ''
  const avs = (Array.isArray(avRaw) ? avRaw : [avRaw]).map((s) => String(s).trim()).filter(Boolean)
  // 弹层是异步渲染的，1.5s 常常还没出来，给个 2s 下限
  await page.waitForTimeout(Math.max(Number(waitMs) || 0, 2000))

  const hasMention = () => page.evaluate(() => !!document.querySelector('.douyin_mention_word')).catch(() => false)

  const AT_ITEM = '.atBox-inner-container .QLIVVPgY, .atBox-outside-container .QLIVVPgY'

  const target = await page.evaluate(({ nm, avs, sel }) => {
    const scope = Array.from(document.querySelectorAll(sel))
    if (!scope.length) return { ok: false }
    const label = (it) => {
      const lb = it.querySelector('.lgAE_oZa')
      return ((lb ? lb.textContent : it.textContent) || '').trim()
    }
    const exact = scope.filter((it) => label(it) === nm)
    const cands = exact.length ? exact : scope.filter((it) => label(it).includes(nm))
    if (!cands.length) return { ok: false }
    // 同名用户可能一屏 20 个：有头像指纹就只认指纹，认不出宁可不点（@ 错人比不 @ 更糟）
    let pick = cands[0]
    let byAvatar = false
    if (avs.length) {
      const byAv = cands.find((it) => {
        const img = it.querySelector('img')
        const src = img ? String(img.src) : ''
        return src && avs.some((a) => src.includes(a))
      })
      if (byAv) { pick = byAv; byAvatar = true }
      else return { ok: false, total: scope.length, reason: `同名 ${cands.length} 个，头像都没对上` }
    }
    return { ok: true, idx: scope.indexOf(pick), total: scope.length, text: label(pick), byAvatar }
  }, { nm: name, avs, sel: AT_ITEM }).catch(() => ({ ok: false }))

  if (target.ok) {
    const it = page.locator(AT_ITEM).nth(target.idx)
    await it.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {})
    await it.click({ timeout: 5000 }).catch(() => {})
    await page.waitForTimeout(900)
    if (await hasMention()) return true
  }

  // 老布局兜底（别的客户端版本可能仍用结构化选择器）
  for (const sel of SEL.atItem) {
    try {
      const items = page.locator(sel)
      const n = await items.count()
      for (let i = 0; i < Math.min(n, 8); i++) {
        const it = items.nth(i)
        if (!(await it.isVisible().catch(() => false))) continue
        const t = (await it.innerText().catch(() => '')) || ''
        if (t.includes(name)) {
          await it.click({ timeout: 3000 })
          await page.waitForTimeout(700)
          if (await hasMention()) return true
        }
      }
    } catch { /* 换下一个选择器 */ }
  }
  return await hasMention()
}

/** 详情页视频下方那排图标（点赞/评论/收藏/分享）在桌面版没有 data-e2e，只能按几何位置找 */
async function bottomIcons(page) {
  return page.evaluate(() => {
    const v = document.querySelector('video')
    if (!v) return []
    const vr = v.getBoundingClientRect()
    const out = []
    for (const el of Array.from(document.querySelectorAll('svg'))) {
      const r = el.getBoundingClientRect()
      if (!r.width || !r.height) continue
      if (r.y < vr.bottom + 40 || r.y > vr.bottom + 200) continue
      if (r.x < vr.left - 40 || r.x > vr.left + 600) continue
      out.push({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) })
    }
    const groups = []
    for (const it of out.sort((a, b) => a.x - b.x)) {
      const g = groups[groups.length - 1]
      if (g && Math.abs(it.x - g.x) < 12) continue
      groups.push(it)
    }
    return groups.map((it) => ({ cx: it.x + it.w / 2, cy: it.y + it.h / 2 }))
  }).catch(() => [])
}

/** 心形是否已点亮（抖音红 #FE2C55） */
async function likedState(page, pt) {
  if (!pt) return null
  return page.evaluate((p) => {
    const el = document.elementFromPoint(p.cx, p.cy)
    if (!el) return null
    const svg = el.tagName === 'svg' ? el : el.closest('svg')
    if (!svg) return null
    const styles = Array.from(svg.querySelectorAll('path, use, g, circle')).map((n) => {
      const s = getComputedStyle(n)
      return (s.fill || '') + '|' + (s.stroke || '')
    }).join(';')
    return /254,\s*44,\s*85|fe2c55/i.test(styles)
  }, pt)
}

/** 抖音评论框是"点一下占位文字才激活"，先找到那句占位提示点进去 */
async function openCommentBox(page) {
  const pt = await page.evaluate(() => {
    for (const el of Array.from(document.querySelectorAll('div, span, p, label')) ) {
      if (!el.offsetParent) continue
      const t = (el.textContent || '').trim()
      if (t.length > 20) continue
      if (!/留下你的精彩评论吧|精彩评论|说点什么|善语结善缘/.test(t)) continue
      const r = el.getBoundingClientRect()
      if (!r.width || !r.height) continue
      return { cx: Math.round(r.x + Math.min(r.width / 2, 120)), cy: Math.round(r.y + r.height / 2) }
    }
    return null
  }).catch(() => null)
  if (!pt) return false
  await page.mouse.click(pt.cx, pt.cy).catch(() => {})
  await page.waitForTimeout(1500)
  return true
}

/** 评论框右侧那颗红色发送按钮（Draft.js，回车是换行不发） */
async function sendComment(page) {
  const pt = await page.evaluate(() => {
    const box = document.querySelector('div[role="textbox"]') || document.querySelector('[contenteditable]')
    if (!box) return null
    const br = box.getBoundingClientRect()
    const cands = []
    for (const el of Array.from(document.querySelectorAll('div, span, button'))) {
      const r = el.getBoundingClientRect()
      if (!r.width || !r.height) continue
      if (r.width > 60 || r.height > 60) continue // 发送按钮是小圆点，排除大容器
      if (r.y < br.y - 12 || r.y > br.y + br.height + 12) continue
      if (r.x < br.x + 200 || r.x > br.right + 130) continue
      const bg = getComputedStyle(el).backgroundColor || ''
      cands.push({ cx: Math.round(r.x + r.width / 2), cy: Math.round(r.y + r.height / 2), bg, x: Math.round(r.x) })
    }
    const red = cands.find((c) => /254,\s*44,\s*85|254,\s*44,\s*84|fe2c55/i.test(c.bg))
    if (red) return { cx: red.cx, cy: red.cy, why: 'red' }
    cands.sort((a, b) => b.x - a.x)
    return cands[0] ? { cx: cands[0].cx, cy: cands[0].cy, why: 'rightmost:' + cands[0].bg } : null
  }).catch(() => null)
  if (!pt) return false
  await page.keyboard.press('Escape').catch(() => {})
  await page.waitForTimeout(400)
  await page.mouse.click(pt.cx, pt.cy).catch(() => {})
  await page.waitForTimeout(2000)
  return pt.why
}

async function interact(cfg, page, st, feel) {
  const today = new Date().toISOString().slice(0, 10)
  if (!st.quota || st.quota.date !== today) st.quota = { date: today, like: 0, collect: 0, comment: 0, reply: 0 }

  const cap = { reply: 2, ...(cfg.quota || {}) }
  const result = {
    liked: false, collected: false, commented: false, replied: false, mentioned: false,
    at: normalizeHandle(cfg.atHandle),
    via: {}, skipped: {},
    quota: { ...st.quota },
  }

  if (!cfg.interact.like && !cfg.interact.collect && !cfg.interact.comment && !cfg.interact.reply) return result
  await page.waitForTimeout(1500)
  const bar = await bottomIcons(page)
  if (bar.length) result.via.bar = `${bar.length} 个图标（y=${bar[0].cy}）`

  if (cfg.interact.like) {
    const max = quotaCap(cap.like)
    if (overQuota(st.quota.like, max)) result.skipped.like = `今日点赞额度用完（${quotaText(st.quota.like, max)}）`
    else {
      let r = { ok: false, via: '', already: false }
      const pt = bar[0]
      if (pt) {
        const already = await likedState(page, pt)
        if (already === true) r = { ok: true, already: true, via: 'bar:红心本来就亮着' }
        else {
          await page.mouse.click(pt.cx, pt.cy).catch(() => {})
          await page.waitForTimeout(1400)
          const now = await likedState(page, pt)
          r = now === false ? { ok: false, via: 'bar:点了仍是灰心' } : { ok: true, via: 'bar:红心亮起', already: false }
        }
      }
      if (!r.ok) r = await clickAny(page, SEL.like, ['点赞', '赞'])
      if (r.ok) {
        result.liked = true
        result.via.like = r.via
        if (!r.already) st.quota.like += 1
        await page.waitForTimeout(900)
      } else result.skipped.like = '没找到点赞按钮（' + (r.via || '页面结构可能变了，可跑 --probe 看') + '）'
    }
  }

  if (cfg.interact.collect) {
    const max = quotaCap(cap.collect)
    if (overQuota(st.quota.collect, max)) result.skipped.collect = `今日收藏额度用完（${quotaText(st.quota.collect, max)}）`
    else {
      let r = { ok: false, via: '' }
      const pt = bar[2]
      if (pt) {
        await page.mouse.click(pt.cx, pt.cy).catch(() => {})
        await page.waitForTimeout(1200)
        r = { ok: true, via: 'bar:第3个图标' }
      }
      if (!r.ok) r = await clickAny(page, SEL.collect, ['收藏'])
      if (r.ok) {
        result.collected = true
        result.via.collect = r.via
        if (!r.already) st.quota.collect += 1
        await page.waitForTimeout(900)
      } else result.skipped.collect = '没找到收藏按钮'
    }
  }

  if (cfg.interact.comment) {
    const max = quotaCap(cap.comment)
    const built = buildComment(cfg, feel)
    if (overQuota(st.quota.comment, max)) result.skipped.comment = `今日评论额度用完（${quotaText(st.quota.comment, max)}）`
    else if (!built.text) result.skipped.comment = '评论内容为空（commentText 与 feel 都没东西）'
    else {
      try {
        let opened = { ok: false, via: '' }
        if (bar[1]) {
          await page.mouse.click(bar[1].cx, bar[1].cy).catch(() => {})
          await page.waitForTimeout(1800)
          opened = { ok: true, via: 'bar:第2个图标' }
        }
        if (!opened.ok) opened = await clickAny(page, SEL.comment, ['评论'])
        if (!opened.ok) result.skipped.comment = '没找到评论入口'
        else {
          await page.waitForTimeout(2000)
          await openCommentBox(page)
          await page.waitForTimeout(1200)
          let boxSel = ''
          for (const sel of SEL.commentBox) {
            try {
              const el = page.locator(sel).first()
              if ((await el.count()) && (await el.isVisible().catch(() => false))) { boxSel = sel; break }
            } catch { /* 下一个 */ }
          }
          if (!boxSel) result.skipped.comment = '没找到评论输入框'
          else {
            const box = page.locator(boxSel).first()
            await box.click({ timeout: 5000 })
            const { text, at } = built
            const name = at.replace(/^@/, '')
            if (at && name && text.includes(at)) {
              const idx = text.indexOf(at)
              const before = text.slice(0, idx).trim()
              const after = text.slice(idx + at.length).trim()
              if (before) await page.keyboard.type(before, { delay: 60 })
              await page.keyboard.type(at, { delay: 100 })
              result.mentioned = await pickAt(page, at, Number(cfg.mentionWaitMs) || 1500, cfg)
              if (result.mentioned) {
                if (after) await page.keyboard.type(after, { delay: 60 })
              } else {
                // 没变成真提及就别留着点不动的假 @：整段清掉，改成纯文字点名
                await page.keyboard.press('Control+A').catch(() => {})
                await page.keyboard.press('Backspace').catch(() => {})
                await page.waitForTimeout(300)
                const plain = `${before} ${name} ${after}`.replace(/\s+/g, ' ').trim()
                await page.keyboard.type(plain, { delay: 60 })
                result.via.at = '联想候选没匹配到，已改成纯文字点名（不带 @）'
              }
            } else {
              await page.keyboard.type(text, { delay: 60 })
            }
            await page.waitForTimeout(800)
            const sent = await sendComment(page)
            if (!sent) await page.keyboard.press('Enter').catch(() => {})
            await page.waitForTimeout(1600)
            const echoed = await page.evaluate((t) => {
              const box = document.querySelector('div[role="textbox"]') || document.querySelector('[contenteditable]') || document.querySelector('input[placeholder*="评论"]')
              const boxText = box ? (box.value !== undefined ? String(box.value) : (box.innerText || '')) : ''
              const boxEmpty = boxText.trim() === ''
              const inList = Array.from(document.querySelectorAll('[data-e2e="comment-item"]')).some((e) => (e.innerText || '').includes(t))
              return { boxEmpty, inList, boxText: boxText.slice(0, 40) }
            }, text).catch(() => ({ boxEmpty: false, inList: false, boxText: '?' }))
            await page.screenshot({ path: HOME + '\\comment-shot.png' }).catch(() => {})
            result.commented = !!(echoed.boxEmpty || echoed.inList)
            result.via.comment = echoed.inList ? '发送（已出现在评论列表）' : echoed.boxEmpty ? '发送（输入框已清空）' : '发送（无回显，可能没发出去）'
            if (result.commented) st.quota.comment += 1
            result.text = text
            if (!result.commented && UI_MODE) {
              log('评论没回显：如果窗口里弹出验证码，请人工完成验证，我最多等 90 秒')
              for (let i = 0; i < 3; i++) {
                await page.waitForTimeout(30000)
                const ok = await page.evaluate((t) => Array.from(document.querySelectorAll('[data-e2e="comment-item"]')).some((e) => (e.innerText || '').includes(t)), text).catch(() => false)
                if (ok) {
                  result.commented = true
                  result.via.comment = '人工过验证后已发出'
                  st.quota.comment += 1
                  break
                }
              }
            }
          }
        }
      } catch (e) {
        result.skipped.comment = '评论过程中出错：' + (e && e.message ? e.message : String(e))
      }
    }
  }

  if (cfg.interact.reply) {
    const max = quotaCap(cap.reply)
    const text = String(feel || '').replace(/@[\w\u4e00-\u9fa5-]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 60)
    if (overQuota(st.quota.reply || 0, max)) result.skipped.reply = `今日回复额度用完（${quotaText(st.quota.reply || 0, max)}）`
    else if (!text) result.skipped.reply = '没有可回复的内容'
    else {
      try {
        const r = await replyToComment(page, cfg, text)
        if (r.ok) {
          result.replied = true
          result.via.reply = r.via
          st.quota.reply = (st.quota.reply || 0) + 1
          await page.screenshot({ path: HOME + '\\reply-shot.png' }).catch(() => {})
        } else result.skipped.reply = r.why || r.via
      } catch (e) {
        result.skipped.reply = '回复过程中出错：' + (e && e.message ? e.message : String(e))
      }
    }
  }

  result.quota = { ...st.quota }
  return result
}

/** 回复别人的评论：点评论里的「回复」→ 输入框切到回复模式 → 打字发送 */
async function replyToComment(page, cfg, text) {
  const openPanel = async () => {
    const n = await page.locator('[data-e2e="comment-item"]').count().catch(() => 0)
    if (n > 0) return true
    const bar = await bottomIcons(page)
    if (bar[1]) await page.mouse.click(bar[1].cx, bar[1].cy).catch(() => {})
    else await clickAny(page, SEL.comment, ['评论'])
    await page.waitForTimeout(2200)
    return (await page.locator('[data-e2e="comment-item"]').count().catch(() => 0)) > 0
  }
  if (!(await openPanel())) return { ok: false, why: '评论面板没打开' }
  // 找第一条带「回复」的评论，点它的回复入口
  const target = await page.evaluate(() => {
    const items = Array.from(document.querySelectorAll('[data-e2e="comment-item"]'))
    for (const item of items) {
      const span = Array.from(item.querySelectorAll('span')).find((s) => (s.textContent || '').trim() === '回复')
      if (span) {
        const head = (item.innerText || '').replace(/\s+/g, ' ').slice(0, 30)
        span.click()
        return head
      }
    }
    return ''
  }).catch(() => '')
  if (!target) return { ok: false, why: '没找到「回复」按钮' }
  await page.waitForTimeout(1600)
  // 回复模式下输入框是 Draft 编辑器
  let boxSel = ''
  for (const sel of ['div.public-DraftEditor-content', 'div[contenteditable="true"], div[role="textbox"]', ...SEL.commentBox]) {
    try {
      const el = page.locator(sel).first()
      if ((await el.count()) && (await el.isVisible().catch(() => false))) { boxSel = sel; break }
    } catch { /* 下一个 */ }
  }
  if (!boxSel) return { ok: false, why: '回复模式没出现输入框' }
  await page.locator(boxSel).first().click({ timeout: 5000 }).catch(() => {})
  await page.keyboard.type(text, { delay: 60 })
  await page.waitForTimeout(700)
  const sent = await sendComment(page)
  if (!sent) await page.keyboard.press('Enter').catch(() => {})
  await page.waitForTimeout(1800)
  const echoed = await page.evaluate((t) => {
    const box = document.querySelector('div.public-DraftEditor-content') || document.querySelector('div[role="textbox"]')
    const boxText = box ? (box.innerText || '') : ''
    const inList = Array.from(document.querySelectorAll('[data-e2e="comment-item"]')).some((e) => (e.innerText || '').includes(t))
    return { boxEmpty: boxText.trim() === '', inList }
  }, text).catch(() => ({ boxEmpty: false, inList: false }))
  return {
    ok: !!(echoed.boxEmpty || echoed.inList),
    via: echoed.inList ? `回复了「${target}」并出现在列表` : echoed.boxEmpty ? `回复了「${target}」（输入框已清空）` : `回复「${target}」无回显，可能没发出去`,
    target,
  }
}

/* ---------- 私信：像 QQ 那样自动回 ---------- */

const DM_STATE = path.join(HOME, 'dm-state.json')
const DM_LOG = path.join(HOME, 'dm.log')

function loadDmState() {
  try {
    const s = JSON.parse(fs.readFileSync(DM_STATE, 'utf8'))
    return { convos: (s && s.convos) || {} }
  } catch {
    return { convos: {} }
  }
}

function saveDmState(s) {
  try { fs.writeFileSync(DM_STATE, JSON.stringify(s, null, 2), 'utf8') } catch { /* 忽略 */ }
}

function dmLog(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`
  try { fs.appendFileSync(DM_LOG, line + '\n') } catch { /* 忽略 */ }
  log(msg)
}

/** 用大肥鱼人格回一句话（纯文字，无图） */
async function dmReplyText(cfg, convo, history) {
  const apiKey = cfg.model.apiKey || process.env.SHUA_DOUYIN_API_KEY || ''
  if (!apiKey) return ''
  const body = {
    model: cfg.model.model,
    messages: [
      { role: 'system', content: cfg.model.persona },
      {
        role: 'user',
        content: `抖音私信里，对方「${convo}」跟你说话，最近几条是：\n${history.map((h) => (h.self ? '我' : '对方') + '：' + h.text).join('\n')}\n`
          + '用一句话回他，20 字以内，像在 QQ 上聊天那样自然，不要 emoji、不要引号、不要解释、不要客套。',
      },
    ],
    max_tokens: 700,
  }
  try {
    const r = await fetch(cfg.model.baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(40000),
    })
    const d = JSON.parse(await r.text())
    let out = String(d.choices && d.choices[0] && d.choices[0].message.content || '')
      .replace(/["'“”「」]/g, '').replace(/\s+/g, ' ').trim()
    const stop = out.search(/[。！？!?]/)
    if (stop > 0) out = out.slice(0, stop)
    if (Array.from(out).length > 30) out = Array.from(out).slice(0, 29).join('') + '…'
    return out
  } catch (e) {
    dmLog('私信生成失败：' + e.message)
    return ''
  }
}

/** 读当前会话里最后 8 条消息：{text, x}，x 偏右=自己发的 */
async function readThread(page) {
  return await page.evaluate(() => {
    const items = Array.from(document.querySelectorAll('[data-e2e="msg-item-content"]')).slice(-8)
    const mid = window.innerWidth / 2
    return items.map((el) => {
      const b = el.getBoundingClientRect()
      const t = (el.innerText || '').replace(/\s+/g, ' ').trim()
      // 单独一个「。」这类的分隔/占位元素不算消息；按纵坐标排，越靠下越新
      return { text: t, x: Math.round(b.x), y: Math.round(b.top + b.height), self: b.x > mid, real: t.replace(/[。，,.\s·:：]/g, '').length > 0 }
    }).filter((m) => m.real).sort((a, b) => a.y - b.y)
  }).catch(() => [])
}

/** 一轮私信：扫会话列表，对方最后一条还没回就回一句 */
async function dmPass(cfg) {
  const dm = cfg.dm || {}
  const cooldownMs = (Number(dm.cooldownSec) || 60) * 1000
  const maxPerPass = Math.max(1, Number(dm.maxPerPass) || 3)
  const st = loadDmState()

  // 先用纯 HTTP 看一眼：没有对方的新消息就不开浏览器（1 秒 vs 十几秒）
  try {
    const { listConversations, pendingConvs } = await import('./lib/im-http.mjs')
    const list = await listConversations({ limit: 10, channel: cfg.browserChannel })
    if (list.ok) {
      const pend = pendingConvs(list)
      dmLog(`HTTP 预检：会话 ${list.conversations.length} 个，待回 ${pend.length} 个`)
      if (!pend.length) {
        const out = { ok: true, via: 'http', scanned: list.conversations.length, replied: [], skipped: ['纯 HTTP：没有对方的新消息，没开浏览器'] }
        emit(out)
        return out
      }
    }
  } catch (e) {
    dmLog('HTTP 预检失败，退回浏览器：' + (e && e.message ? e.message : e))
  }

  const { ctx, page } = await openBrowser({ interactive: false })
  const out = { ok: true, scanned: 0, replied: [], skipped: [] }
  try {
    await page.goto('https://www.douyin.com/chat', { waitUntil: 'domcontentloaded', timeout: 45000 })
    await page.waitForTimeout(6000)
    const loggedIn = await isLoggedIn(ctx)
    if (!loggedIn) { out.ok = false; out.error = '登录态失效'; emit(out); return out }
    const convos = await page.evaluate(() => Array.from(document.querySelectorAll('[data-e2e="conversation-item"]')).map((el) => {
      const first = (el.innerText || '').split('\n').map((s) => s.trim()).filter(Boolean)
      return { name: first[0] || '', rest: first.slice(1).join(' ') }
    })).catch(() => [])
    out.scanned = convos.length
    dmLog(`会话 ${convos.length} 个`)
    let done = 0
    for (let i = 0; i < convos.length && done < maxPerPass; i++) {
      const c = convos[i]
      const key = c.name || ('#' + i)
      try {
        await page.locator('[data-e2e="conversation-item"]').nth(i).click({ timeout: 6000 })
        await page.waitForTimeout(2200)
        const thread = await readThread(page)
        if (!thread.length) { out.skipped.push(`${key}: 读不到消息`); continue }
        const last = thread[thread.length - 1]
        if (last.self) { out.skipped.push(`${key}: 最后一条是我发的，等对方`); continue }
        const rec = st.convos[key] || { lastText: '', lastReplyTs: 0 }
        const nowTs = Date.now()
        if (rec.lastText === last.text && nowTs - rec.lastReplyTs < cooldownMs) {
          out.skipped.push(`${key}: 同一条刚回过`)
          continue
        }
        const text = await dmReplyText(cfg, key, thread)
        if (!text) { out.skipped.push(`${key}: 生成回复失败`); continue }
        let boxSel = ''
        for (const sel of ['[data-e2e="msg-input"]', 'div.public-DraftEditor-content', 'div[contenteditable="true"]']) {
          try {
            const el = page.locator(sel).first()
            if ((await el.count()) && (await el.isVisible().catch(() => false))) { boxSel = sel; break }
          } catch { /* 下一个 */ }
        }
        if (!boxSel) { out.skipped.push(`${key}: 没找到私信输入框`); continue }
        await page.locator(boxSel).first().click({ timeout: 5000 }).catch(() => {})
        await page.keyboard.type(text, { delay: 80 })
        await page.waitForTimeout(500)
        // 先回车；不行再点发送按钮（输入框右侧那个 publishBtn）
        const tail = text.slice(-8)
        const check = async () => await page.evaluate((t) => {
          const mid = window.innerWidth / 2
          return Array.from(document.querySelectorAll('[data-e2e="msg-item-content"]')).some((el) => {
            const b = el.getBoundingClientRect()
            return b.x > mid && (el.innerText || '').replace(/\s+/g, ' ').includes(t)
          })
        }, tail).catch(() => false)
        await page.keyboard.press('Enter')
        await page.waitForTimeout(1200)
        let sent = await check()
        if (!sent) {
          const pub = page.locator('svg.messageMsgInputpublishBtn, [class*="publishBtn"]').first()
          if (await pub.count().catch(() => 0)) {
            await pub.click({ timeout: 4000 }).catch(() => {})
            await page.waitForTimeout(1600)
            sent = await check()
          }
        }
        if (!sent) {
          await page.waitForTimeout(1500)
          sent = await check()
        }
        if (!sent) { out.skipped.push(`${key}: 发了但没回显`); dmLog(`${key} 回「${text}」没回显`); continue }
        st.convos[key] = { lastText: last.text, lastReplyTs: nowTs, replies: (rec.replies || 0) + 1 }
        saveDmState(st)
        out.replied.push({ convo: key, heard: last.text.slice(0, 40), sent: text })
        dmLog(`${key} 收到「${last.text.slice(0, 30)}」→ 回「${text}」`)
        done += 1
      } catch (e) {
        out.skipped.push(`${key}: ${e.message}`)
      }
    }
    emit(out)
    return out
  } catch (e) {
    out.ok = false
    out.error = e.message
    emit(out)
    return out
  } finally {
    await ctx.close()
  }
}

async function doRun({ force, ui }) {
  UI_MODE = !!ui
  const cfg = loadConfig()
  const now = new Date()
  const hour = now.getHours()
  if (!force && (hour < cfg.windowStart || hour >= cfg.windowEnd)) {
    emit({ ok: false, skipped: `不在 ${cfg.windowStart}-${cfg.windowEnd} 点窗口内`, hour })
    return
  }
  const st = loadState()
  const today = now.toISOString().slice(0, 10)
  if (st.date !== today) { st.date = today; st.count = 0 }
  const maxRounds = quotaCap(cfg.maxPerDay)
  if (overQuota(st.count, maxRounds)) {
    emit({ ok: false, skipped: `今天已刷 ${st.count} 条（上限 ${maxRounds}）`, count: st.count })
    return
  }
  if (!force && st.lastAt && (now.getTime() - st.lastAt) / 60000 < cfg.minGapMin) {
    const wait = Math.ceil(cfg.minGapMin - (now.getTime() - st.lastAt) / 60000)
    emit({ ok: false, skipped: `距上轮不到 ${cfg.minGapMin} 分钟，还要等约 ${wait} 分钟`, count: st.count })
    return
  }

  const { ctx, page } = await openBrowser({ interactive: !!ui })
  try {
    // --query 关键词：直接走抖音搜索页，只抓这个词的结果
    const query = String(argOf('--query') || '').trim()
    const feedList = query
      ? [{ name: `搜索「${query}」`, url: 'https://www.douyin.com/search/' + encodeURIComponent(query) + '?type=video' }]
      : (Array.isArray(cfg.feeds) && cfg.feeds.length ? cfg.feeds : [{ name: '精选', url: cfg.feedUrl }])
        .filter((f) => f && f.url)
    const startIdx = Number.isInteger(st.feedIdx) ? (st.feedIdx % feedList.length + feedList.length) % feedList.length : 0
    let pickedFeed = null
    let cards = []
    for (let k = 0; k < feedList.length; k++) {
      const f = feedList[(startIdx + k) % feedList.length]
      try {
        cards = await readFeed(page, f.url)
      } catch (e) {
        log('读「' + f.name + '」失败：' + e.message)
        cards = []
      }
      if (cards.length) {
        pickedFeed = f
        st.feedIdx = (startIdx + k + 1) % feedList.length
        break
      }
      log('「' + f.name + '」没读到卡片，换下一个来源')
    }
    if (!pickedFeed) {
      emit({ ok: false, skipped: query ? `搜索「${query}」没读到卡片（可能被要求登录，或页面结构变了）` : '所有来源都没读到卡片（可能被要求登录，或页面结构变了）', count: st.count })
      return
    }
    log('本轮来源：' + pickedFeed.name)
    const fresh = cards.filter((c) => !st.seen.includes(c.id))
    if (fresh.length === 0) {
      emit({ ok: false, skipped: '这一轮全是刷过的', count: st.count })
      return
    }
    const picked = fresh[Math.floor(Math.random() * fresh.length)]
    // 进详情页顺带接住音频直链：列表页没有互动栏，也听不到声音
    let audioUrl = ''
    const catchAudio = (req) => {
      const u = req.url()
      if (!audioUrl && /media-audio/i.test(u)) audioUrl = u
      else if (!audioUrl && /\.m3u8/i.test(u)) audioUrl = u
    }
    if (cfg.hearVideo) page.on('request', catchAudio)
    await page.goto('https://www.douyin.com/video/' + picked.id, { waitUntil: 'domcontentloaded', timeout: 45000 })
    await page.waitForTimeout(6000)
    // 先看画面（等页面稳下来就截，别被后面的转写拖住）
    let frames = []
    if (cfg.seeVideo) {
      frames = await captureFrames(page, cfg)
      if (!frames.length) log('没截到画面，本轮按纯文字写感想')
    }
    let transcript = ''
    if (cfg.hearVideo) {
      if (!audioUrl) await page.waitForTimeout(4000)
      try { page.off('request', catchAudio) } catch { /* 老版本没有 off */ }
      transcript = await transcribeAudio(cfg, audioUrl)
      if (transcript) log(`耳朵听完了：${transcript.length} 字`)
    }
    const feelSource = transcript
      ? `${picked.title}\n\n（它自己口播的内容，供参考）${transcript.slice(0, 400)}`
      : picked.title
    const feel = await generateFeel(cfg, feelSource, frames)
    const interaction = await interact(cfg, page, st, feel)
    st.count += 1
    st.lastAt = now.getTime()
    st.seen = [...st.seen, picked.id].slice(-cfg.keepSeen)
    saveState(st)
    appendJournal({ title: picked.title, note: feel, interaction, source: pickedFeed.name, heard: transcript ? transcript.slice(0, 300) : '', frames: frames.length })
    emit({
      ok: true,
      title: picked.title,
      source: pickedFeed.name,
      url: 'https://www.douyin.com/video/' + picked.id,
      feel,
      heard: transcript ? transcript.length : 0,
      heardHead: transcript ? transcript.slice(0, 80) : '',
      frames: frames.length,
      audio: audioUrl ? 'captured' : '',
      interaction,
      count: st.count,
      maxPerDay: cfg.maxPerDay,
      candidates: cards.length,
      fresh: fresh.length,
    })
  } catch (e) {
    log('刷一轮失败: ' + e.message)
    emit({ ok: false, error: e.message, count: st.count })
  } finally {
    await ctx.close()
  }
}

function doConfig() {
  emit({ ok: true, home: HOME, config: loadConfig() })
}

/** 诊断：列出推荐页里可用的 data-e2e、按钮文字，以及互动选择器的命中情况 */
/** 只读列卡片，不互动：--list [--query 关键词] 或 --list --url=... */
async function doList() {
  const { ctx, page, cfg } = await openBrowser({ interactive: false })
  try {
    const q = String(argOf('--query') || '').trim()
    const urlArg = argv.find((a) => a.startsWith('--url='))
    const url = urlArg ? urlArg.slice('--url='.length)
      : q ? 'https://www.douyin.com/search/' + encodeURIComponent(q) + '?type=video'
        : cfg.feedUrl
    const cards = await readFeed(page, url)
    emit({ ok: true, url, count: cards.length, cards: cards.slice(0, 12) })
  } finally {
    await ctx.close().catch(() => {})
  }
}

async function doProbe() {
  const { ctx, page, cfg } = await openBrowser({ interactive: false })
  try {
    const urlArg = argv.find((a) => a.startsWith('--url='))
    await page.goto(urlArg ? urlArg.slice('--url='.length) : cfg.feedUrl, { waitUntil: 'domcontentloaded', timeout: 45000 })
    await page.waitForTimeout(6000)
    const loggedIn = await isLoggedIn(ctx)
    const dataE2e = await page.evaluate(() => Array.from(new Set(Array.from(document.querySelectorAll('[data-e2e]')).map((e) => e.getAttribute('data-e2e')))).slice(0, 80)).catch(() => [])
    const hits = {}
    for (const [k, sels] of Object.entries(SEL)) {
      hits[k] = []
      for (const s of sels) {
        try {
          const el = page.locator(s).first()
          const n = await el.count()
          if (!n) continue
          const vis = await el.isVisible().catch(() => null)
          const box = await el.boundingBox().catch(() => null)
          hits[k].push({ sel: s, n, vis, box })
        } catch { /* 忽略 */ }
      }
    }
    emit({ ok: true, loggedIn, title: await page.title(), dataE2e, hits, dom: await page.evaluate(() => {
      const buttons = []
      for (const el of Array.from(document.querySelectorAll('[aria-label], [title], [role="button"], button, svg')).slice(0, 150)) {
        buttons.push({
          tag: el.tagName,
          aria: el.getAttribute('aria-label') || '',
          title: el.getAttribute('title') || '',
          cls: String(el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className || '').slice(0, 70),
          text: (el.textContent || '').trim().slice(0, 24),
        })
      }
      const names = new Set()
      for (const el of Array.from(document.querySelectorAll('div, span, button, li')).slice(0, 2000)) {
        for (const a of Array.from(el.attributes || [])) if (a.name.indexOf('data-') === 0) names.add(a.name)
      }
      const cards = []
      for (const el of Array.from(document.querySelectorAll('[data-aweme-id]')).slice(0, 12)) {
        cards.push({ id: el.getAttribute('data-aweme-id'), text: (el.textContent || '').trim().slice(0, 40) })
      }
      return { videos: document.querySelectorAll('video').length, links: document.querySelectorAll('a[href*="/video/"]').length, buttons, dataAttrs: Array.from(names).slice(0, 60), cards }
    }).catch(() => ({ videos: 0, buttons: [], dataAttrs: [] })),
    shot: await page.screenshot({ path: HOME + '\\probe.png' }).then(() => HOME + '\\probe.png').catch(() => '') })
  } catch (e) {
    emit({ ok: false, error: e && e.message ? e.message : String(e) })
  } finally {
    await ctx.close()
  }
}

/* ---------- 定向发一条私信 / 把视频以「分享卡片」发过去 ---------- */

function argOf(name, def = '') {
  const i = argv.indexOf(name)
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def
}

async function findDmInput(page) {
  for (const sel of ['[data-e2e="msg-input"]', 'div.public-DraftEditor-content', 'div[contenteditable="true"]']) {
    try {
      const el = page.locator(sel).first()
      if ((await el.count()) && (await el.isVisible().catch(() => false))) return sel
    } catch { /* 下一个 */ }
  }
  return ''
}

/** 在当前会话里输入并发送，回车不行再点发送键；返回是否在「我发的」里回显 */
async function typeAndSend(page, text) {
  const boxSel = await findDmInput(page)
  if (!boxSel) return { ok: false, error: '没找到私信输入框' }
  await page.locator(boxSel).first().click({ timeout: 5000 }).catch(() => {})
  await page.keyboard.type(text, { delay: 60 })
  await page.waitForTimeout(500)
  const tail = text.slice(-8)
  const check = async () => await page.evaluate((t) => {
    const mid = window.innerWidth / 2
    return Array.from(document.querySelectorAll('[data-e2e="msg-item-content"]')).some((el) => {
      const b = el.getBoundingClientRect()
      return b.x > mid && (el.innerText || '').replace(/\s+/g, ' ').includes(t)
    })
  }, tail).catch(() => false)
  await page.keyboard.press('Enter')
  await page.waitForTimeout(1200)
  let sent = await check()
  if (!sent) {
    const pub = page.locator('svg.messageMsgInputpublishBtn, [class*="publishBtn"]').first()
    if (await pub.count().catch(() => 0)) {
      await pub.click({ timeout: 4000 }).catch(() => {})
      await page.waitForTimeout(1600)
      sent = await check()
    }
  }
  return { ok: sent, readback: sent, error: sent ? '' : '发了但没回显' }
}

/** --dm-send --to "昵称" --text "..."（to 省略 = 回给列表最新的那个会话） */
async function doDmSend(cfg) {
  const to = argOf('--to')
  const text = argOf('--text')
  if (!text) { emit({ ok: false, error: '缺 --text' }); return }
  const { ctx, page } = await openBrowser({ interactive: false })
  const out = { ok: true, to, sent: false }
  try {
    await page.goto('https://www.douyin.com/chat', { waitUntil: 'domcontentloaded', timeout: 45000 })
    await page.waitForTimeout(6000)
    if (!(await isLoggedIn(ctx))) { out.ok = false; out.error = '登录态失效'; emit(out); return }
    const items = await page.evaluate(() => Array.from(document.querySelectorAll('[data-e2e="conversation-item"]')).map((el) => {
      const first = (el.innerText || '').split('\n').map((s) => s.trim()).filter(Boolean)
      return first[0] || ''
    })).catch(() => [])
    if (!items.length) { out.ok = false; out.error = '会话列表是空的'; emit(out); return }
    let idx = 0
    if (to) {
      // 会话列表只有昵称，没有 uid：把主人昵称、抖音号、QQ 号一起当别名逐个别名比，
      // 只要沾上一个就用；同时排掉鱼自己那条「文件传输助手」式的会话
      const owner = cfg.owner || {}
      const selfNick = String(cfg.selfNick || cfg.nickname || '鱼').trim()
      const needles = [to, owner.douyinNick, owner.douyinUid, owner.qq]
        .map((x) => String(x || '').trim())
        .filter(Boolean)
      idx = -1
      for (const need of needles) {
        const hit = items.findIndex((n) => n && n.includes(need) && !(selfNick && n.trim().startsWith(selfNick + ' ')))
        if (hit >= 0) { idx = hit; break }
      }
      if (idx < 0 && items.length === 1) idx = 0
      if (idx < 0) {
        out.ok = false
        out.error = `会话列表里没有「${to}」`
        out.conversations = items.slice(0, 12)
        emit(out)
        return
      }
    }
    out.convo = items[idx]
    await page.locator('[data-e2e="conversation-item"]').nth(idx).click({ timeout: 6000 })
    await page.waitForTimeout(2200)
    const r = await typeAndSend(page, text)
    out.sent = Boolean(r.ok)
    out.readback = Boolean(r.readback)
    if (r.error) out.error = r.error
    if (r.ok) dmLog(`定向回「${items[idx]}」：${text.slice(0, 40)}`)
    emit(out)
  } catch (e) {
    out.ok = false
    out.error = e?.message || String(e)
    emit(out)
  } finally {
    await ctx.close()
  }
}

/** 找「分享给朋友」面板：叶子文字反查，向上找第一个够大的祖先（抖音改过版，别只认 data-e2e） */
const SHARE_PANEL_SRC = `function findPanel(){
  var hit = null;
  document.querySelectorAll('div,span,p').forEach(function(e){
    if (!hit && !e.children.length && (e.innerText||'').replace(/\\s+/g,' ').trim() === '分享给朋友') hit = e;
  });
  if (hit) {
    for (var box = hit, i = 0; box && i < 10; i++, box = box.parentElement) {
      var r = box.getBoundingClientRect();
      if (r.width > 250 && r.height > 100) return box;
    }
  }
  var sc = document.querySelector('[data-e2e="video-share-container"]');
  if (sc && (sc.innerText||'').replace(/\\s+/g,' ').trim()) return sc;
  return null;
}`

/** --share --aweme <视频ID> [--to "昵称"] [--dry]：走抖音自己的「分享给朋友」发卡片 */
async function doShare(cfg) {
  const aweme = argOf('--aweme')
  const to = argOf('--to')
  const dry = argv.includes('--dry')
  if (!aweme) { emit({ ok: false, error: '缺 --aweme' }); return }
  const { ctx, page } = await openBrowser({ interactive: false })
  const out = { ok: true, aweme, to, dry }
  try {
    await page.goto('https://www.douyin.com/video/' + aweme, { waitUntil: 'domcontentloaded', timeout: 45000 })
    await page.waitForTimeout(7000)
    let pos = null
    for (let i = 0; i < 10 && !pos; i++) {
      pos = await page.evaluate(() => {
        const el = document.querySelector('[data-e2e="video-share-icon-container"]')
        if (!el) return null
        const r = el.getBoundingClientRect()
        if (!(r.width > 8 && r.height > 8)) return null
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
      }).catch(() => null)
      if (!pos) await page.waitForTimeout(1000)
    }
    if (!pos) { out.ok = false; out.error = '找不到分享图标（页面没加载好 / 改版了）'; emit(out); return }

    // ⚠️ 分享面板是 hover 弹的，click 打不开 —— 必须真实鼠标轨迹移过去
    await page.mouse.move(20, 20)
    await page.mouse.move(pos.x, pos.y, { steps: 12 })
    await page.waitForTimeout(2200)

    let panel = ''
    for (let t = 0; t < 8; t++) {
      panel = await page.evaluate(`(function(){${SHARE_PANEL_SRC};var sc=findPanel();return sc ? (sc.innerText||'').replace(/\\s+/g,' ').slice(0,400) : ''})()`).catch(() => '')
      if (panel) break
      await page.waitForTimeout(500)
    }
    out.panel = panel
    if (!panel) { out.ok = false; out.error = '分享面板没展开'; emit(out); return }

    const found = await page.evaluate(`(function(){
      ${SHARE_PANEL_SRC}
      var sc = findPanel(); var who = ${JSON.stringify(to || '')};
      if (!sc) return JSON.stringify({err:'no-panel'});
      var cands = Array.prototype.slice.call(sc.querySelectorAll('div,span,p')).filter(function(e){
        var t = (e.innerText||'').trim();
        return t && (who ? t === who : true);
      }).sort(function(a,b){ return a.getBoundingClientRect().width - b.getBoundingClientRect().width });
      var out = [];
      cands.forEach(function(node){
        var row = node;
        for (var i=0;i<7 && row;i++){
          var btns = Array.prototype.slice.call(row.querySelectorAll('div,span,button')).filter(function(e){
            return (e.innerText||'').trim() === '分享';
          });
          if (btns.length){
            var b = btns[0], r = b.getBoundingClientRect();
            if (r.width > 16 && r.height > 12) out.push({ nick: (node.innerText||'').trim(), btn: {x: Math.round(r.x+r.width/2), y: Math.round(r.y+r.height/2)} });
            break;
          }
          row = row.parentElement;
        }
      });
      var seen = {}, uniq = [];
      out.forEach(function(o){ var k = o.nick + '@' + o.btn.x + ',' + o.btn.y; if (!seen[k]) { seen[k]=1; uniq.push(o); } });
      return JSON.stringify({ candidates: uniq.slice(0, 6) });
    })()`).catch(() => '{}')

    let f = {}
    try { f = JSON.parse(found) } catch { f = { err: 'bad-json' } }
    if (f.err) { out.ok = false; out.error = '分享面板里找不到可点的行'; out.detail = f; emit(out); return }
    const cands = f.candidates || []
    out.candidates = cands.map((c) => c.nick)
    if (!cands.length) { out.ok = false; out.error = to ? `面板里没有「${to}」（只列最近分享过的人）` : '面板里没有可分享的行'; emit(out); return }
    if (cands.length > 1 && !to) { out.ok = false; out.error = '面板里有多个人，不敢猜（要用 --to 指定）'; emit(out); return }
    if (dry) { out.dry = true; out.target = cands[0]; emit(out); return }

    const b = cands[0].btn
    await page.mouse.click(b.x, b.y)
    await page.waitForTimeout(2500)
    out.clicked = true
    out.target = cands[0].nick

    // 回读：切到会话页，确认「我发的」里出现了卡片缩略图
    await page.goto('https://www.douyin.com/chat', { waitUntil: 'domcontentloaded', timeout: 45000 })
    await page.waitForTimeout(6000)
    const idxName = to || cands[0].nick
    const idx = await page.evaluate((name) => Array.from(document.querySelectorAll('[data-e2e="conversation-item"]')).findIndex((el) => (el.innerText || '').includes(name)), idxName).catch(() => -1)
    if (idx >= 0) {
      await page.locator('[data-e2e="conversation-item"]').nth(idx).click({ timeout: 6000 }).catch(() => {})
      await page.waitForTimeout(2500)
      out.readback = await page.evaluate(() => {
        // 卡片不是 msg-item-content（那只是文字气泡），缩略图是独立的 img，
        // 落在消息列表右半边（我发的）且尺寸约 100×160 —— 按这个找。
        const mid = window.innerWidth / 2
        return Array.from(document.querySelectorAll('img')).some((im) => {
          const b = im.getBoundingClientRect()
          return b.left > mid && b.width > 80 && b.width < 200 && b.height > 100 && b.height < 300
        })
      }).catch(() => false)
    }
    out.sent = out.readback === true
    emit(out)
  } catch (e) {
    out.ok = false
    out.error = e?.message || String(e)
    emit(out)
  } finally {
    await ctx.close()
  }
}

/** 诊断：评论面板里「回复」的入口长什么样（回复评论功能开发用） */
async function doProbeComments() {
  const { ctx, page, cfg } = await openBrowser({ interactive: false })
  try {
    const urlArg = argv.find((a) => a.startsWith('--url='))
    let target = urlArg ? urlArg.slice('--url='.length) : ''
    if (!target) {
      await page.goto(cfg.feedUrl, { waitUntil: 'domcontentloaded', timeout: 45000 })
      await page.waitForTimeout(6000)
      const first = await page.evaluate(() => {
        const el = document.querySelector('[data-aweme-id]')
        return el ? el.getAttribute('data-aweme-id') : ''
      }).catch(() => '')
      if (!first) { emit({ ok: false, error: '推荐页没读到视频 id，请用 --url= 指定' }); return }
      target = 'https://www.douyin.com/video/' + first
    }
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 45000 })
    await page.waitForTimeout(6000)
    const bar = await bottomIcons(page)
    if (bar[1]) {
      await page.mouse.click(bar[1].cx, bar[1].cy).catch(() => {})
      await page.waitForTimeout(2200)
    } else {
      await clickAny(page, SEL.comment, ['评论'])
      await page.waitForTimeout(2200)
    }
    const info = await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll('[data-e2e="comment-item"]')).slice(0, 3)
      const sample = items.map((el) => ({
        text: (el.innerText || '').replace(/\s+/g, ' ').slice(0, 80),
        e2e: Array.from(el.querySelectorAll('[data-e2e]')).map((c) => c.getAttribute('data-e2e')).slice(0, 12),
        replyEls: Array.from(el.querySelectorAll('span,button,a,div')).filter((c) => (c.textContent || '').trim() === '回复').map((c) => ({
          tag: c.tagName,
          cls: String(c.className || '').slice(0, 50),
          e2e: c.getAttribute('data-e2e') || '',
        })).slice(0, 5).map((c) => ({ tag: c.tag, cls: c.cls, e2e: c.e2e })),
      }))
      const boxes = Array.from(document.querySelectorAll('div[role="textbox"], [contenteditable], textarea, input')).map((b) => ({
        tag: b.tagName,
        placeholder: b.getAttribute('placeholder') || '',
        e2e: b.getAttribute('data-e2e') || '',
        cls: String(b.className || '').slice(0, 40),
        text: (b.innerText || b.value || '').slice(0, 30),
      })).slice(0, 10)
      return { count: document.querySelectorAll('[data-e2e="comment-item"]').length, sample, boxes }
    }).catch((e) => ({ error: String(e).slice(0, 120) }))
    emit({ ok: true, url: target, ...info, shot: await page.screenshot({ path: HOME + '\\comments-probe.png' }).then(() => HOME + '\\comments-probe.png').catch(() => '') })
    // 第二步：点第一条的「回复」，看输入框变成什么
    const clicked = await page.evaluate(() => {
      const item = document.querySelector('[data-e2e="comment-item"]')
      if (!item) return false
      const span = Array.from(item.querySelectorAll('span')).find((s) => (s.textContent || '').trim() === '回复')
      if (!span) return false
      span.click()
      return true
    }).catch(() => false)
    await page.waitForTimeout(1800)
    const after = await page.evaluate(() => {
      const active = document.activeElement
      const act = active ? { tag: active.tagName, cls: String(active.className || '').slice(0, 50), ph: active.getAttribute('placeholder') || '', text: (active.innerText || active.value || '').slice(0, 40) } : null
      const cands = Array.from(document.querySelectorAll('div[contenteditable], textarea, input, div[role="textbox"]')).map((b) => ({
        tag: b.tagName, ph: b.getAttribute('placeholder') || '', e2e: b.getAttribute('data-e2e') || '',
        cls: String(b.className || '').slice(0, 40), text: (b.innerText || b.value || '').slice(0, 40), vis: !!(b.offsetParent),
      })).filter((b) => b.vis).slice(0, 8)
      const replyHint = Array.from(document.querySelectorAll('*')).filter((e) => e.children.length === 0 && /回复/.test(e.textContent || '') && (e.textContent || '').trim().length <= 12).slice(0, 5).map((e) => ({ tag: e.tagName, text: (e.textContent || '').trim(), cls: String(e.className || '').slice(0, 40) }))
      return { act, cands, replyHint }
    }).catch((e) => ({ error: String(e).slice(0, 120) }))
    emit({ ok: true, phase: 'afterClickReply', clicked, ...after, shot: await page.screenshot({ path: HOME + '\\comments-probe2.png' }).then(() => HOME + '\\comments-probe2.png').catch(() => '') })
  } catch (e) {
    emit({ ok: false, error: e && e.message ? e.message : String(e) })
  } finally {
    await ctx.close()
  }
}

const argv = process.argv.slice(2)
try {
  if (argv.includes('--login')) await doLogin()
  else if (argv.includes('--status')) await doStatus()
  else if (argv.includes('--config')) doConfig()
  else if (argv.includes('--probe-comments')) await doProbeComments()
  else if (argv.includes('--dm-send')) await doDmSend(loadConfig())
  else if (argv.includes('--share')) await doShare(loadConfig())
  else if (argv.includes('--dm')) await dmPass(loadConfig())
  else if (argv.includes('--probe')) await doProbe()
  else if (argv.includes('--list')) await doList()
  else await doRun({ force: argv.includes('--force'), ui: argv.includes('--ui') || argv.includes('--interactive') })
} catch (e) {
  log('异常: ' + (e && e.stack ? e.stack : e))
  emit({ ok: false, error: e && e.message ? e.message : String(e) })
  process.exitCode = 1
}
