/**
 * lib/dm-memory.mjs —— 抖音私信对话归档
 * ============================================================================
 * 两条路一起走：
 *   1) 本地流水 dm-memory.jsonl：每轮往返一行，永不丢，提示词里直接带上最近几条，
 *      所以哪怕中枢那边还没整理，抖音这边下一句也记得刚才聊了什么。
 *   2) 数字中枢：写进 <storage>/L1.tmp/douyin.jsonl（中枢自己的写入通道），
 *      中枢整理时会正常把它压成长期记忆，QQ 那边也能查到。中枢不在就当没这回事。
 */
import fs from 'node:fs'
import path from 'node:path'

const FILE = 'dm-memory.jsonl'
const KEEP_LINES = 400

export function dmMemoryPath(home) {
  return path.join(home, FILE)
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}

/** 中枢的记忆库目录：先看 digital-hub 的配置，没有就按默认位置 */
function hubStorageDir(home) {
  const cfg = readJson(path.join(home, '..', 'digital-hub', 'config.json'), {})
  const dir = cfg && cfg.storage && cfg.storage.dir
  if (dir && String(dir).trim()) return String(dir).trim()
  return path.join(home, '..', 'storages', 'memory')
}

let hubMem = null
let hubTried = false

/** 中枢模块的绝对路径：插件目录是个软链，按包名 import 会解析失败，只能认文件 */
function hubModuleCandidates(home) {
  return [
    path.join(home, '..', 'profiles', 'desktop', 'node_modules', '@local', 'dsh-digital-hub', 'memory.mjs'),
    path.join(home, '..', 'storages', '..', 'profiles', 'desktop', 'node_modules', '@local', 'dsh-digital-hub', 'memory.mjs'),
  ]
}

async function getHubMemory(home) {
  if (hubTried) return hubMem
  hubTried = true
  try {
    const { pathToFileURL } = await import('node:url')
    let mod = null
    for (const p of hubModuleCandidates(home)) {
      if (!fs.existsSync(p)) continue
      mod = await import(pathToFileURL(p).href)
      break
    }
    if (!mod || typeof mod.createMemory !== 'function') return null
    hubMem = mod.createMemory({ dir: hubStorageDir(home), writer: 'douyin' })
  } catch {
    hubMem = null // 没装中枢 / 版本不对：只用本地流水
  }
  return hubMem
}

/** 把一次往返落盘：本地流水立刻写，中枢尽力而为 */
export function recordExchange(home, { peer = '', nick = '', incoming = [], answer = '' } = {}) {
  if (!home) return
  const inList = (Array.isArray(incoming) ? incoming : [incoming])
    .map((s) => String(s || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 6)
  const out = String(answer || '').replace(/\s+/g, ' ').trim()
  if (!inList.length && !out) return

  const row = {
    at: Date.now(),
    peer: String(peer || ''),
    nick: String(nick || ''),
    in: inList.map((s) => s.slice(0, 300)),
    out: out.slice(0, 300),
  }
  try {
    fs.appendFileSync(dmMemoryPath(home), JSON.stringify(row) + '\n', 'utf8')
    trim(home)
  } catch { /* 磁盘问题不挡回复 */ }

  // 中枢：一条独立可读的记录，别用代词
  const who = row.nick || row.peer || '对方'
  const text = `抖音私信里，${who} 说「${inList.join(' / ').slice(0, 120)}」，我回「${out.slice(0, 120)}」。`
  getHubMemory(home)
    .then((mem) => mem && mem.write({
      text,
      speaker: 'user',
      channel: 'dialog',
      scene: 'douyin-dm',
      people: [row.peer, row.nick].filter(Boolean),
      importance: 0.55,
      at: row.at,
    }))
    .catch(() => { /* 中枢写入失败不影响本地流水 */ })
}

/** 最近几轮（给提示词用）：先按 peer 精确匹配，再退回昵称 */
export function recentExchanges(home, { peer = '', nick = '', limit = 6 } = {}) {
  if (!home) return []
  let raw = ''
  try { raw = fs.readFileSync(dmMemoryPath(home), 'utf8') } catch { return [] }
  const rows = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let it
    try { it = JSON.parse(line) } catch { continue }
    if (peer && it.peer) { if (it.peer !== String(peer)) continue }
    else if (nick && it.nick) { if (it.nick !== String(nick)) continue }
    rows.push(it)
  }
  return rows.slice(-limit)
}

/** 流水只留最近若干行，别让它无限长 */
function trim(home) {
  const p = dmMemoryPath(home)
  try {
    const raw = fs.readFileSync(p, 'utf8')
    const lines = raw.split('\n').filter(Boolean)
    if (lines.length <= KEEP_LINES) return
    fs.writeFileSync(p, lines.slice(-KEEP_LINES).join('\n') + '\n', 'utf8')
  } catch { /* 忽略 */ }
}
