// dsh-work-memory-convenience — 工作记忆 + 规则 插件（bundle）
// 工作模式（跟随单个会话）：
//   • agent/pre-step 第1步：把「持久记忆文件夹（规则层）」里的 *.md 读入，
//     以规则消息注入上下文，作为底线规则。
//   • session/disposed 收尾：用 ctx.llm 把本会话产出分三类——
//       该记住的(纠正/要求/用户信息)  -> 追加进持久记忆规则文件
//       一次性问答/生活类             -> 写入「无用文件夹」(归档，不真删)
//       需要工具的常用任务           -> 低频追加 skill 候选清单（skillDir）
//   • 开关 workMode 为全局；tools 提供即时保存/查看。
//   • 左侧栏面板(客户端 client.js)经 webServer 鉴权 HTTP 路由读写配置/开文件夹。

import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, appendFile, writeFile, stat } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import * as path from 'node:path'
import * as os from 'node:os'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'

export const name = 'work-memory'

export const inject = ['llm', 'tools']

// ---------------------------------------------------------------------------
// 面板状态文件：左侧栏面板的开/关与三个文件夹地址，都由本插件持久化到
// 一个插件自有的 JSON 文件，作为运行时唯一来源。不依赖 configEditor /
// Loader 生命周期，跨重启存活，决定规则注入与会话收尾的实际行为。
// ---------------------------------------------------------------------------
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url))
const STATE_FILE = path.join(PLUGIN_DIR, 'panel-state.json')

async function readState() {
  try {
    const raw = await readFile(STATE_FILE, 'utf8')
    const data = JSON.parse(raw)
    return typeof data === 'object' && data !== null ? data : {}
  } catch {
    return {}
  }
}

async function writeState(patch) {
  const prev = await readState()
  const next = { ...prev, ...patch }
  try { await ensureDir(PLUGIN_DIR) } catch { /* 目录已存在 */ }
  await writeFile(STATE_FILE, JSON.stringify(next, null, 2), 'utf8')
  return next
}

/**
 * 读某个会话的工作模式开关（默认关闭）。
 * state 结构：{ workModeBySession: { [sessionId]: boolean }, memoryDir, archiveDir, skillDir }
 */
async function sessionWorkMode(sessionId) {
  if (!sessionId) return false
  const s = await readState()
  const map = s.workModeBySession
  if (!map || typeof map !== 'object') return false
  return map[sessionId] === true
}

/** 写某个会话的工作模式开关。 */
async function setSessionWorkMode(sessionId, on) {
  const prev = await readState()
  const map = { ...(prev.workModeBySession || {}) }
  if (on) map[sessionId] = true
  else delete map[sessionId] // 关 = 移除条目，回落到默认关闭
  return writeState({ workModeBySession: map })
}

/**
 * 从面板状态 + Config 合并出最终生效配置（针对某个会话）。
 * 面板状态优先；workMode 按会话独立解析。
 */
async function effectiveConfig(config, sessionId) {
  const s = await readState()
  const pick = (k) => {
    if (s[k] !== undefined && s[k] !== null && String(s[k]).trim() !== '') {
      return String(s[k]).trim()
    }
    return config[k] || ''
  }
  return {
    workMode: (await sessionWorkMode(sessionId)) || !!config.workMode,
    memoryDir: pick('memoryDir'),
    archiveDir: pick('archiveDir'),
    skillDir: pick('skillDir'),
  }
}


export const Config = z.object({
  // 工作模式开关：已按会话独立（见 panel-state.json 的 workModeBySession）。
  // 此处保留为全局兜底（仅当某会话未显式开启时才看它）。
  workMode: z.boolean().loose().default(false),
  // 持久记忆文件夹（规则层）：多个 .md，启动读入上下文；收尾追加该记住的。
  memoryDir: z.string().loose().default(''),
  // 无用文件夹：一次性问答总结后归档（可还原，不真删）。
  archiveDir: z.string().loose().default(''),
  // skill 文件夹：低频技能沉淀候选写到这里（可随时改）。
  skillDir: z.string().loose().default(''),
  // 分类子模型（provider / model）。留空则取会话 requestContext 的 provider/model。
  classifyProvider: z.string().loose().default(''),
  classifyModel: z.string().loose().default(''),
  // 单次分类/总结的超时(ms)
  classifyTimeoutMs: z.number().loose().default(60000),
  // 需要存 skill 的候选是否走“低频询问”（默认 true，超过阈值才真写候选文件）
  lowFreqSkillAsk: z.boolean().loose().default(true),
}).loose()

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function textBlock(text) {
  return [{ type: 'text', text }]
}

async function ensureDir(dir) {
  await mkdir(dir, { recursive: true })
}

/** 读规则文件夹下所有 *.md，拼成一段文本。不存在则返回空串。 */
async function readRules(dir) {
  try {
    const names = await readdir(dir)
    const mds = names.filter((n) => n.endsWith('.md')).sort()
    const parts = []
    for (const n of mds) {
      try {
        const txt = await readFile(path.join(dir, n), 'utf8')
        parts.push(`--- ${n} ---\n${txt}`)
      } catch { /* 单文件读失败跳过 */ }
    }
    return parts.join('\n\n')
  } catch {
    return ''
  }
}

/**
 * 判断一段用户消息是否是「系统注入的上下文噪声」（非真实对话内容）。
 * 这些块常把会话文本撑到几十万字，导致整理分类器只看到噪声。
 */
const NOISE_MARKERS = [
  'Current runtime context',            // DSH runtime 快照
  'DeepSeek Harness implementation checkout',
  'working directory',
  '以下是本会话的持久记忆/底线规则',     // 持久记忆注入
  'persistent memory',
  '[memsearch] Recall available',       // 记忆唤起
  'Recall available if needed',
  'AGENT.md',                           // 人格注入
  'bili-snapshot',
  'compacted-summary',
  '人格设定',
  'Time sampled while preparing turn',  // 计时注入
  'Browser time zone for this request',
  '这是本系统的内置说明',
  '遵循用户的人格设定',
]
function isInjectedNoise(txt) {
  if (!txt || txt.length < 40) return false
  return NOISE_MARKERS.some((m) => txt.includes(m))
}

/** 取会话文本中第一条非空用户消息的正文（前 200 字），做 note 兜底。 */
function firstUserLine(text) {
  if (!text) return ''
  const m = text.match(/\[User\]\s*([\s\S]*?)(?=\n\[Assistant\]|\n\[User\]|$)/)
  const raw = m ? m[1] : text
  return raw.trim().slice(0, 200)
}

/**
 * 收集一个会话文本。用 session 派生事件渲染（User/Assistant/Tool）。
 * events 形如 snapshotEvents() 返回的 EventCollection / 数组。
 */
function renderSessionText(session) {
  const lines = []
  try {
    // 传入的可能是 Agent（其 .session 才是真正的 Session）或直接是 Session。
    const s = session?.session ?? session
    const evts = s?.snapshotEvents ? s.snapshotEvents() : (s?.events || [])
    const arr = Array.isArray(evts) ? evts : (evts?.events ? evts.events : [])
    for (const e of arr) {
      if (!e) continue
      const t = e.type
      const d = e.data
      if (t === 'user/message') {
        const content = d?.content
        const txt = typeof content === 'string' ? content : JSON.stringify(content ?? '')
        // 过滤系统注入的噪声消息（runtime 快照/持久记忆/人格/记忆唤起/bili 快照等），否则会话文本被撑到几十万字、分类器只能看到噪声。
        if (isInjectedNoise(txt)) continue
        lines.push(`[User]\n${txt}`)
      } else if (t === 'assistant/message') {
        const c = d?.message?.content
        const txt = typeof c === 'string' ? c : JSON.stringify(c ?? '')
        lines.push(`[Assistant]\n${txt}`)
      } else if (t === 'tool/call') {
        lines.push(`[Tool call] ${d?.name}(${JSON.stringify(d?.arguments ?? {})})`)
      }
    }
  } catch { /* 渲染失败则返回已收集部分 */ }
  return lines.join('\n\n').trim()
}

/** 用 ctx.llm.stream 拿一段纯文本结果。provider/model 兜底。 */
async function llmText(ctx, { provider, model, system, prompt, signal }) {
  const llm = ctx.get?.('llm') || ctx.llm
  if (!llm?.stream) {
    throw new Error('llm service unavailable')
  }
  let out = ''
  let types = []
  let firstErr = ''
  let finishReason = 'n/a'
  try {
    const stream = llm.stream({
      provider,
      model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      temperature: 0,
      maxTokens: 32000,
      signal,
    })
    for await (const chunk of stream) {
      if (chunk && chunk.type) {
        types.push(chunk.type)
        if (chunk.type === 'finish') finishReason = chunk.reason ? JSON.stringify(chunk.reason) : 'undefined'
      }
      if (chunk.type === 'text-delta') out += chunk.text ?? ''
    }
  } catch (e) {
    firstErr = (e && (e.stack || e.message || String(e))) || 'unknown'
  }
  try {
    await appendFile(path.join(PLUGIN_DIR, 'route-debug.log'),
      `[${new Date().toISOString()}] LLMTEXT provider=${provider} model=${model} hasStream=llm:${!!llm} promptLen=${String(prompt).length} types=[${types.join(',')}] finish=${finishReason} outLen=${String(out).length} err=${String(firstErr).slice(0, 300)}\n`, 'utf8')
  } catch { /* 忽略 */ }
  return out.trim()
}

/** 判断一行文本是否为一次性的(知识/生活)问答 —— 朴素兜底分类。 */
function heuristicIsOneOff(text) {
  const kw = ['什么是', '解释', '天气', '多少钱', '介绍一下', '怎么用', '打开', '翻译']
  return kw.some((k) => text.includes(k))
}

/** 时间戳：YYYYMMDDHHMMSS（无冒号点）。 */
function stampNow() {
  return new Date().toISOString().replace(/[:.]/g, '').slice(0, 14)
}

/** DSH 用户数据根目录（~/.dsh），env 优先，回退到 os.homedir()。 */
function dshHome() {
  const envHome = process.env.DSH_HOME || process.env.HOME
  if (envHome && envHome.trim()) return envHome.trim().replace(/[/\\]$/, '')
  return path.join(os.homedir(), '.dsh')
}

/**
 * 读「当前对话名称」（会话标题）。来源 = projcache 持久化投影：
 * <DSH_HOME>/storages/session_projcache/sessions/<sessionId>.json → record.rows.title.val。
 * 读不到则回退成 agent/session 的 id 尾部，保证文件名仍可用。
 */
async function readConversationTitle(sessionId) {
  const sid = String(sessionId || '')
  try {
    if (!sid) throw new Error('no sessionId')
    const file = path.join(dshHome(), 'storages', 'session_projcache', 'sessions', `${sid}.json`)
    const raw = await readFile(file, 'utf8')
    const data = JSON.parse(raw)
    const title = data?.record?.rows?.title?.val
    if (typeof title === 'string' && title.trim()) return title.trim()
    throw new Error('title missing')
  } catch {
    return sid.slice(Math.max(0, sid.length - 16)) // 兜底
  }
}

/** 把字符串清洗成适合做文件名的片段。 */
function cleanNamePart(s) {
  return String(s)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')   // 文件名非法字符
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)                                    // 过长截断
}

/**
 * 生成目标文件名：<folderName>.<conversationTitle>.<yyyyMMdd>.<HH>.md
 * folderName = 传入的文件夹作用名（如 rule/garbage/skill）；均为中文对话也 OK。
 */
function targetFileName(folderName, conversationTitle, date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  const ymd = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
  const hh = pad(date.getHours())
  const base = `${folderName}.${cleanNamePart(conversationTitle)}.${ymd}.${hh}`
  return `${base}.md`
}

/**
 * 按对话固定一个文件：<folderName>.<conversationTitle>.md
 * 用于 rule / skill：同一对话的补充内容不断追加到同一个文件后面（查重后追加），不带日期小时。
 */
function conversationFileName(folderName, conversationTitle) {
  return `${folderName}.${cleanNamePart(conversationTitle)}.md`
}

/**
 * 由于命名只精确到小时，同一会话同一小时内多次归档会得到相同文件名。
 * 若目标已存在则追加 "-2"、"-3"…避免覆盖已有文件。
 */
async function uniqueMdPath(dir, fileName) {
  const base = fileName.replace(/\.md$/, '')
  let candidate = path.join(dir, `${base}.md`)
  let i = 1
  while (true) {
    try {
      await stat(candidate)
      i += 1
      candidate = path.join(dir, `${base}-${i}.md`)
    } catch {
      return candidate
    }
  }
}

/** 文件是否已存在。 */
async function exists(filePath) {
  try {
    await stat(filePath)
    return true
  } catch {
    return false
  }
}

/** 归档层内容去重：目录里是否已有一个 .md 的首行摘要与给定 summary 相同。 */
async function archiveHasSameSummary(dir, summary) {
  const needle = (summary || '').trim()
  if (!needle) return false
  try {
    const names = await readdir(dir)
    for (const n of names) {
      if (!n.endsWith('.md')) continue
      try {
        const txt = await readFile(path.join(dir, n), 'utf8')
        // 归档文件格式：# 会话归档 <stamp>\n\n<summary>… 摘要即第二个非空块
        const blocks = txt.split('\n').filter((l) => l.trim())
        if (blocks.length >= 2 && blocks[1].trim() === needle) return true
      } catch { /* 单文件读失败跳过 */ }
    }
  } catch { /* 目录读失败则视为无重复 */ }
  return false
}

/** 通用内容查重：文件里是否已包含某个片段（用于 rule / skill 追加前查重）。文件不存在视为不重复。 */
async function fileContainsText(filePath, needle) {
  const need = (needle || '').trim()
  if (!need) return true // 空内容一律视为「已存在」，避免写空
  try {
    const txt = await readFile(filePath, 'utf8')
    return txt.includes(need)
  } catch {
    return false
  }
}

/**
 * 更新文件顶部的「最近整理时间」行，使其显示最近一次补充的时间。
 * - 文件不存在 → 新建一个，头部写入最近整理时间。
 * - 已有文件 → 若首行是「> 最近整理」则替换之，否则在最前面插入一行。
 * 返回文件内容（追加用）。
 */
async function touchHeaderTime(filePath, stamp, prefix = '> 最近整理') {
  let txt = ''
  try {
    txt = await readFile(filePath, 'utf8')
  } catch {
    txt = ''
  }
  const header = `> ${prefix}：${stamp}`
  if (!txt) {
    await writeFile(filePath, `${header}\n\n`, 'utf8')
    return
  }
  if (txt.startsWith(`> ${prefix}`)) {
    // 替换已有头部行
    const nl = txt.indexOf('\n')
    const head = nl >= 0 ? txt.slice(0, nl) : txt
    const tail = nl >= 0 ? txt.slice(nl) : ''
    const newTxt = `${header}${tail}`
    if (newTxt !== txt) await writeFile(filePath, newTxt, 'utf8')
    return
  }
  await writeFile(filePath, `${header}\n\n${txt}`, 'utf8')
}

// ---------------------------------------------------------------------------
// Web server 路由（供左侧栏面板读写配置 / 打开文件夹）
// ---------------------------------------------------------------------------
/**
 * 在 webServer 上注册一组合法 JSON 路由。
 * 鉴权复用 DSH 的 connection.requestRejection（每个请求现取，服务后挂载）。
 */
function registerPanelRoutes(ctx, webServer, config, organizeOne) {
  /**
   * 实时读当前生效配置（live），不依赖 apply 开头的冻结闭包。
   * 关闭则回退到闭包 getConfig()。返回 { workMode, memoryDir, archiveDir, skillDir }。
   */
  const liveConfig = async (cfg) => {
    const { workMode, memoryDir, archiveDir, skillDir } = await effectiveConfig(cfg)
    return { workMode, memoryDir, archiveDir, skillDir }
  }

  const readJsonBody = (req) => new Promise((resolve) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')) } catch { resolve({}) }
    })
  })
  // 调试：把进入 /work-memory/state 的请求落盘，便于排查"点了没生效"。
  const logReq = async (method, url, body) => {
    try {
      await appendFile(path.join(PLUGIN_DIR, 'route-debug.log'),
        `[${new Date().toISOString()}] ${method} ${url} body=${JSON.stringify(body || null)}\n`, 'utf8')
    } catch { /* 忽略 */ }
  }
  const sendJson = (res, status, payload) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(payload))
  }
  const registerAuthenticatedRoute = (route) => webServer.register({
    ...route,
    handler: (req, res) => {
      let rejection
      try {
        const connection = ctx.get('connection')
        rejection = typeof connection?.requestRejection === 'function'
          ? connection.requestRejection({ headers: req.headers })
          : 503
      } catch {
        rejection = 503
      }
      if (rejection !== undefined) {
        return sendJson(res, rejection, { error: rejection === 503 ? 'authentication unavailable' : 'request rejected' })
      }
      return route.handler(req, res)
    },
  })

  // /work-memory/state ➜ 一个路由按 method 分流。
  //   GET  ?sessionId=…        → 返回该会话工作模式开关 + 三个文件夹
  //   POST { sessionId, workMode } → 会话开关（本会话独立，默认关闭）
  //   POST { memoryDir|archiveDir|skillDir } → 全局文件夹
  registerAuthenticatedRoute({
    kind: 'exact',
    path: '/work-memory/state',
    handler: async (req, res) => {
      if (req.method === 'GET') {
        const url = new URL(req.url, 'http://localhost')
        const sessionId = url.searchParams.get('sessionId') || ''
        logReq('GET', req.url, null)
        const cfg = await liveConfig(config)
        return sendJson(res, 200, {
          workMode: await sessionWorkMode(sessionId),
          memoryDir: cfg.memoryDir || '',
          archiveDir: cfg.archiveDir || '',
          skillDir: cfg.skillDir || '',
        })
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req)
        const { sessionId } = body
        logReq('POST', req.url, body)
        try {
          if (sessionId && typeof body.workMode === 'boolean') {
            const sid = String(sessionId)
            const wasOn = await sessionWorkMode(sid)
            await setSessionWorkMode(sid, body.workMode)
            // 需求1：工作模式由「开启」→「关闭」时，自动整理本次对话
            if (wasOn && !body.workMode && typeof organizeOne === 'function') {
              organizeOne(sid).catch(() => { /* 后台整理，失败不阻塞 */ })
            }
            return sendJson(res, 200, {
              ok: true,
              sessionWorkMode: body.workMode,
              state: await liveConfig(config),
            })
          }
          const allowed = ['memoryDir', 'archiveDir', 'skillDir']
          const patch = {}
          for (const k of allowed) {
            if (body[k] !== undefined) patch[k] = body[k]
          }
          if (Object.keys(patch).length === 0) {
            return sendJson(res, 400, { error: 'no supported field to update' })
          }
          await writeState(patch)
          return sendJson(res, 200, { ok: true, patch, state: await liveConfig(config) })
        } catch (err) {
          return sendJson(res, 500, { error: String(err?.message || err) })
        }
      }
      return sendJson(res, 405, { error: 'method not allowed' })
    },
  })

  // POST /work-memory/organize { sessionId } ➜ 「一键整理」立即整理一次本次会话
  registerAuthenticatedRoute({
    kind: 'exact',
    path: '/work-memory/organize',
    handler: async (req, res) => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
      const body = await readJsonBody(req)
      const sid = String(body?.sessionId || '')
      logReq('POST', req.url, body)
      if (!sid) return sendJson(res, 400, { error: 'no sessionId' })
      if (typeof organizeOne !== 'function') return sendJson(res, 500, { error: 'organize unavailable' })
      try {
        const result = await organizeOne(sid)
        try {
          await appendFile(path.join(PLUGIN_DIR, 'route-debug.log'),
            `[${new Date().toISOString()}] ORGANIZE-RESULT sid=${sid} result=${JSON.stringify(result)}\n`, 'utf8')
        } catch { /* 忽略 */ }
        const success = result && (result.action === 'done' || result.done)
        return sendJson(res, 200, { ok: true, success: !!success, ...result })
      } catch (err) {
        return sendJson(res, 500, { error: String(err?.message || err) })
      }
    },
  })
  registerAuthenticatedRoute({
    kind: 'exact',
    path: '/work-memory/open',
    handler: (req, res) => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
      readJsonBody(req).then(async (body) => {
        const cfg = await liveConfig(config)
        const which = String(body?.which || 'memory')
        const dirMap = { memory: cfg.memoryDir, archive: cfg.archiveDir, skills: cfg.skillDir }
        const dir = typeof dirMap[which] === 'string' ? dirMap[which] : ''
        if (!dir) return sendJson(res, 400, { error: `no directory configured for '${which}'` })
        openInFileManager(dir, (err) => {
          if (err) return sendJson(res, 500, { error: String(err?.message || err), path: dir })
          return sendJson(res, 200, { ok: true, path: dir })
        })
      })
    },
  })
}

/** 用系统文件管理器打开目录（win → explorer，其它 → xdg-open）。 */
function openInFileManager(dir, cb) {
  const cmd = process.platform === 'win32' ? 'explorer' : 'xdg-open'
  // explorer 期望分隔符为反斜杠；xdg-open 用正斜杠。
  const arg = process.platform === 'win32' ? dir.replaceAll('/', '\\') : dir
  const child = execFile(cmd, [arg], { detached: true, stdio: 'ignore' }, cb)
  child.unref?.()
}

// ---------------------------------------------------------------------------
// 插件本体
// ---------------------------------------------------------------------------
export function apply(ctx, config = {}) {
  const workMode = !!config.workMode
  const memoryDir = config.memoryDir || ''
  const archiveDir = config.archiveDir || ''
  const skillDir = config.skillDir || ''

  const getConfig = () => ({ workMode, memoryDir, archiveDir, skillDir })

  let skillCandidateCount = 0

  // --- 整理一个会话：三分类 + 去重，写进对应文件夹。返回结果给调用方 ---
  const inFlight = new Set() // 防止同一会话并发重复整理
  const runOrganize = async (session) => {
    const sid = session?.id
    if (!sid) return { action: 'none', message: '无会话' }
    if (inFlight.has(sid)) return { action: 'none', message: '整理进行中，请稍候' }
    inFlight.add(sid)
    try {
      const live = await effectiveConfig(config, sid)
      const text = renderSessionText(session)
      if (!text) return { action: 'none', message: '没有可整理的内容' }
      if (!live.memoryDir) return { action: 'none', message: '未配置持久记忆文件夹(规则层)' }
      try {
        await appendFile(path.join(PLUGIN_DIR, 'route-debug.log'),
          `[${new Date().toISOString()}] ORGANIZE-START sid=${sid} textLen=${String(text).length} smp=${String(text).slice(0,160)}\n`, 'utf8')
      } catch { /* 忽略 */ }

      const curs = session?.session ?? session
      const rc = curs?.requestContext?.() || {}
      const model = config.classifyModel || rc.model || 'deepseek-v4-flash'
      // provider 候选：显式配置 → 会话用的 → 常见账号/官方。逐个尝试，取第一个有输出的。
      const providerCandidates = []
      if (config.classifyProvider) providerCandidates.push(config.classifyProvider)
      if (rc.provider) providerCandidates.push(rc.provider)
      for (const p of ['deepseek-account', 'deepseek-official']) if (!providerCandidates.includes(p)) providerCandidates.push(p)
      const existingRules = (await readRules(live.memoryDir)).slice(0, 6000)

      const system =
        '你是会话整理分类器。把会话内容按类别分条处理并去重，输出一个 JSON 数组：' +
        '[{"action":"remember"|"archive"|"skill","summary":"一句话摘要","note":"要保存的内容","dedup":"new"|"skip"|"merge"|"overwrite"}, ...]。' +
        '最重要的判定倾向（务必遵守）：**默认判 remember，只有确凿不属于用户信息的才判 archive**。' +
        '"remember"=凡是本次会话里出现的、未来可能有用的持久信息，特别是：用户画像（身份/学历/职业/年龄/学习方向/技能掌握程度/短板）、用户的偏好与习惯、用户明确提出的要求或纠正、反复出现的指令、项目的关键决策、问题诊断结论与修复方案、用户告诉你的个人信息。这些即使只有一句也要单独判 remember。' +
        '"archive"=**仅限**纯知识性、一次性、不含用户任何信息与待办的问答（解释某个通用概念/查某条资料/问天气）。比例不得超过 remember，宁可多判 remember。' +
        '"skill"=可封装成工具的反复性任务（例如每次改代码都用 node --check 校验、每次排错先看日志）。' +
        'dedup 含义（对照下文中「已有规则」判断本次 note 与旧内容的重复关系）：' +
        '"new"=全新内容，直接新增；' +
        '"skip"=与已有内容完全重复，本次应丢弃不保存；' +
        '"merge"=与已有规则相关但可合并，把两条总结合并作为 note（去重合并）；' +
        '"overwrite"=本次内容比已有更新更准，应覆盖旧规则。' +
        '同一会话务必尽量多判出条目：画像/偏好/要求/决策各自成条 remember，可复用做法各成条 skill。' +
        '每条 note 必须非空（用原话或高度忠实概括，不要编造），summary 必须是一句话。'

      const prompt =
        '请分类下面的会话内容（会先列会话最开头、再列最近的部分；越靠后越新，优先提取靠后的重要信息；务必默认多判 remember），尽量产出多条。\n```\n' +
        '【会话开头】\n' + text.slice(0, 6000) + '\n' +
        '【会话最近】\n' + text.slice(-26000) + '\n```\n' +
        (existingRules
          ? '\n已有的规则（用于去重判断）：\n```\n' + existingRules + '\n```\n'
          : '\n(暂无已有规则)')

      let jsonStr = ''
      let llmErr = ''
      let usedProvider = ''
      try {
        for (const cand of providerCandidates) {
          try {
            const out = await llmText(ctx, { provider: cand, model, system, signal: undefined, prompt })
            if (out) {
              jsonStr = out
              usedProvider = cand
              break
            }
          } catch (e) {
            llmErr = (e && (e.message || String(e))) || 'unknown'
          }
        }
      } catch (e) {
        llmErr = (e && (e.stack || e.message || String(e))) || 'unknown'
        jsonStr = ''
      }
      try {
        await appendFile(path.join(PLUGIN_DIR, 'route-debug.log'),
          `[${new Date().toISOString()}] ORGANIZE-LM providers=[${providerCandidates.join(',')}] used=${usedProvider} model=${model} err=${llmErr.slice(0, 300)} jsonLen=${String(jsonStr).length} jsonHead=${String(jsonStr).slice(0, 200)}\n`, 'utf8')
      } catch { /* 忽略 */ }

      // 解析出多条决策；解析失败则按启发式回退为一条
      let decisions = []
      if (jsonStr) {
        try {
          const parsed = JSON.parse(jsonStr.replace(/^```json|```$/g, '').trim())
          const list = Array.isArray(parsed) ? parsed : [parsed]
          decisions = list
            .map((p) => ({
              action: ['remember', 'archive', 'skill'].includes(p?.action) ? p.action : 'none',
              summary: p?.summary || '',
              // note 兜底：空则用 summary，再空用会话第一条真实用户消息
              note: p?.note || p?.summary || firstUserLine(text),
              dedup: ['new', 'skip', 'merge', 'overwrite'].includes(p?.dedup) ? p.dedup : 'new',
            }))
            .filter((d) => d.action !== 'none' && (d.note || d.summary))
        } catch { /* fall through */ }
      }
      if (!decisions.length) {
        const act = heuristicIsOneOff(text) ? 'archive' : 'remember'
        decisions = [{ action: act, summary: '', note: heuristicIsOneOff(text) ? '' : text, dedup: 'new' }]
      }

      const stamp = stampNow()
      const title = await readConversationTitle(sid)
      try {
        await appendFile(path.join(PLUGIN_DIR, 'route-debug.log'),
          `[${new Date().toISOString()}] ORGANIZE-DECISIONS sid=${sid} title=${String(title)} decisions=${JSON.stringify(decisions.map((d) => ({ action: d.action, dedup: d.dedup, note: (d.note || '').slice(0, 60) })))}\n`, 'utf8')
      } catch { /* 忽略 */ }
      const done = []

      for (const decision of decisions) {
        // 完全重复 → 本次丢弃
        if (decision.dedup === 'skip') continue
        if (decision.action === 'remember' && decision.note) {
          await ensureDir(live.memoryDir)
          const target = path.join(live.memoryDir, conversationFileName('rule', title || '会话'))
          // rule 层内容级查重：文件里已有同一条规则则跳过，避免重复追加
          if (await fileContainsText(target, decision.note)) {
            done.push('规则重复，跳过')
            continue
          }
          const lbl =
            decision.dedup === 'merge' ? ' (去重·合并)' :
            decision.dedup === 'overwrite' ? ' (去重·覆盖旧规则)' : ''
          await touchHeaderTime(target, stamp)
          await appendFile(target, `\n## ${stamp}${lbl}\n${decision.note}\n`, 'utf8')
          done.push(`记住：${decision.note.slice(0, 40)}`)
          continue
        }
        if (decision.action === 'archive' && live.archiveDir) {
          await ensureDir(live.archiveDir)
          const fileName = targetFileName('garbage', title || '会话', new Date())
          // 归档层去重：同一会话同一小时已归档过 → 跳过，不再生成 -2
          const baseName = fileName.replace(/\.md$/, '')
          const firstTarget = path.join(live.archiveDir, `${baseName}.md`)
          if (await exists(firstTarget)) {
            done.push('本时段已归档，跳过')
            continue
          }
          // 内容级去重：归档目录里已有一模一样的摘要 → 跳过
          const dupSummary = decision.summary || decision.note || text.slice(0, 120)
          if (await archiveHasSameSummary(live.archiveDir, dupSummary)) {
            done.push('相同归档内容，跳过')
            continue
          }
          const target = await uniqueMdPath(live.archiveDir, fileName)
          await writeFile(target, `# 会话归档 ${stamp}\n\n${dupSummary}\n`, 'utf8')
          done.push('归档：' + dupSummary.slice(0, 40))
          continue
        }
        if (decision.action === 'skill') {
          skillCandidateCount += 1
          const dupSummary = decision.summary || decision.note || text.slice(0, 120)
          if (config.lowFreqSkillAsk && skillCandidateCount <= 5) {
            const targetDir = live.skillDir || live.memoryDir
            await ensureDir(targetDir)
            const target = path.join(targetDir, conversationFileName('skill', title || '会话'))
            // skill 层内容级查重：文件里已有同一条则跳过
            if (await fileContainsText(target, dupSummary)) {
              done.push('Skill 重复，跳过')
              continue
            }
            await touchHeaderTime(target, stamp)
            await appendFile(target, `- ${stamp}: ${dupSummary}\n`, 'utf8')
            done.push('写入 Skill 候选')
            continue
          }
          done.push('Skill 候选已达阈值，本次跳过')
          continue
        }
      }

      if (!done.length) return { action: 'none', message: '没有需要整理的内容' }
      return { action: 'done', message: '已整理「' + (title || '会话') + '」：' + done.join('；') }
    } catch (err) {
      ctx.logger?.warn?.(`[work-memory] organize failed: ${err?.message || err}`)
      return { action: 'none', message: '整理失败：' + String(err?.message || err) }
    } finally {
      inFlight.delete(sid)
    }
  }

  // 按 sessionId 取会话并整理（供面板路由「一键整理」与「开关关闭自动整理」调用）
  const organizeOne = async (sessionId) => {
    const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
    const agent = agents?.get ? agents.get(String(sessionId)) : undefined
    if (!agent) return { action: 'none', message: '找不到该会话' }
    return runOrganize(agent)
  }

  // 工作模式改为按会话独立（dock 里开关）。仅当三个文件夹都为空时完全关闭。
  if (!memoryDir && !archiveDir && !skillDir) return

  // --- 0. 面板路由：webServer 就绪后注册（web profile） ---
  let panelAttempted = false
  const tryRegisterPanel = () => {
    if (panelAttempted) return
    const webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
    if (webServer === undefined) return
    try {
      registerPanelRoutes(ctx, webServer, config, organizeOne)
      panelAttempted = true
    } catch (err) {
      // 重复 (kind,path) 等错误：留待下一轮重试（旧实例尚未销毁时可能触发）。
      ctx.logger?.warn?.(`[work-memory] panel route registration failed (will retry): ${err?.message || err}`)
    }
  }
  tryRegisterPanel()
  const panelTimer = setInterval(tryRegisterPanel, 1000)
  panelTimer.unref?.()
  ctx.on('dispose', () => clearInterval(panelTimer))

  // --- 1. 规则注入：每个 agent 步骤第 1 步读一次规则（跟随单个会话触发） ---
  //      仅当「该会话」的工作模式开启且 memoryDir 可读时注入。
  ctx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
    const decision = await next()
    const sessionId = agent?.id
    const live = await effectiveConfig(config, sessionId)
    if (!live.workMode || !live.memoryDir) return decision
    if (decision.kind === 'reject' || signal?.aborted) return decision
    if (step !== 1) return decision

    try {
      const rules = await readRules(live.memoryDir)
      if (!rules) return decision

      const text =
        `以下是本会话的持久记忆/底线规则，请始终遵守（如与用户当前指令冲突，以用户当前指令为准并说明）：\n\n${rules}`
      let msg
      try {
        const { createUserMessage } = await createLlmLoader(ctx)
        msg = createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: `plugin:${name}`, form: 'snapshot', sections: [{ name: 'rules', text }] },
        })
      } catch {
        msg = { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: `plugin:${name}`, form: 'snapshot' } }
      }
      return { ...decision, messages: [...decision.messages, msg] }
    } catch {
      return decision
    }
  }, { prepend: true })

  // --- 2. 收尾整理：会话销毁时自动整理（工作模式需处于开启） ---
  ctx.on('session/disposed', async (session) => {
    try {
      const live = await effectiveConfig(config, session?.id)
      if (!live.workMode || !live.memoryDir) return
      await runOrganize(session)
    } catch { /* 收尾失败绝不影响宿主 */ }
  })

  // --- 3. 工具：即时保存一条该记住的规则 / 查看状态 ---
  ctx.effect(() => ctx.tools.register({
    name: 'work_memory_save',
    description:
      '把一条“该记住的”规则/纠正/用户偏好立即追加到持久记忆规则文件夹。' +
      '用途：当用户在对话中明确了规则、纠正了你的错误、或表达了可持续的个人要求时，调用它保存。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要记住的规则/纠正/要求原文' },
      },
      required: ['text'],
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, path: { type: 'string' } } },
      render: (args, value) => textBlock(JSON.stringify(value)),
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const live = await effectiveConfig(config, exec?.agent?.id)
      if (!live.workMode || !live.memoryDir) return { ok: false, path: '' }
      const text = String(args?.text || '').trim()
      if (!text) return { ok: false, path: '' }
      const title = await readConversationTitle(exec?.agent?.id)
      await ensureDir(live.memoryDir)
      const target = path.join(live.memoryDir, conversationFileName('rule', title || '会话'))
      await touchHeaderTime(target, stampNow())
      await appendFile(target, `\n## ${stampNow()}\n${text}\n`, 'utf8')
      return { ok: true, path: target }
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: 'work_memory_status',
    description: '返回工作记忆插件当前状态：工作模式开关、持久记忆文件夹、无用文件夹、技能文件夹。',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: {
        type: 'object',
        properties: {
          workMode: { type: 'boolean' },
          memoryDir: { type: 'string' },
          archiveDir: { type: 'string' },
          skillDir: { type: 'string' },
          memoryFileCount: { type: 'number' },
        },
      },
      render: (args, value) => textBlock(JSON.stringify(value)),
    },
    isConcurrencySafe: () => false,
    async execute(_args, exec) {
      const live = await effectiveConfig(config, exec?.agent?.id)
      let memoryFileCount = 0
      if (live.memoryDir) {
        try { memoryFileCount = (await readdir(live.memoryDir)).filter((n) => n.endsWith('.md')).length } catch { /* 0 */ }
      }
      return { workMode: !!live.workMode, memoryDir: live.memoryDir, archiveDir: live.archiveDir, skillDir: live.skillDir, memoryFileCount }
    },
  }))
}

// ---------------------------------------------------------------------------
// 懒加载 dsh-llm 的 createUserMessage（以便注入规则消息）
// ---------------------------------------------------------------------------
async function createLlmLoader(ctx) {
  const req = await import('node:module')
  const createRequire = req.createRequire
  if (!ctx.baseUrl) throw new Error('no baseUrl')
  const requirer = createRequire(ctx.baseUrl)
  const dshLlm = requirer.resolve('@deepseek-ai/dsh-llm')
  const mod = await import(dshLlm)
  return mod
}
