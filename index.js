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
 * 收集一个会话文本。用 session 派生事件渲染（User/Assistant/Tool）。
 * events 形如 snapshotEvents() 返回的 EventCollection / 数组。
 */
function renderSessionText(session) {
  const lines = []
  try {
    const evts = session?.snapshotEvents ? session.snapshotEvents() : (session?.events || [])
    const arr = Array.isArray(evts) ? evts : (evts?.events ? evts.events : [])
    for (const e of arr) {
      if (!e) continue
      const t = e.type
      if (t === 'user/message') {
        const m = e.message
        const txt = typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? '')
        lines.push(`[User]\n${txt}`)
      } else if (t === 'assistant/message') {
        const txt = typeof e?.message?.content === 'string' ? e.message.content : JSON.stringify(e?.message?.content ?? '')
        lines.push(`[Assistant]\n${txt}`)
      } else if (t === 'tool/call') {
        lines.push(`[Tool call] ${e?.name}(${JSON.stringify(e?.arguments ?? {})})`)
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
  const stream = llm.stream({
    provider,
    model,
    system,
    messages: [{ role: 'user', content: prompt }],
    temperature: 0,
    signal,
  })
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') out += chunk.text ?? ''
  }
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

// ---------------------------------------------------------------------------
// Web server 路由（供左侧栏面板读写配置 / 打开文件夹）
// ---------------------------------------------------------------------------
/**
 * 在 webServer 上注册一组合法 JSON 路由。
 * 鉴权复用 DSH 的 connection.requestRejection（每个请求现取，服务后挂载）。
 */
function registerPanelRoutes(ctx, webServer, config) {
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
            await setSessionWorkMode(String(sessionId), body.workMode)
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

  // POST /work-memory/open ➜ 在系统文件管理器打开一个配置目录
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

  // 工作模式改为按会话独立（dock 里开关）。仅当三个文件夹都为空时完全关闭。
  if (!memoryDir && !archiveDir && !skillDir) return

  // --- 0. 面板路由：webServer 就绪后注册（web profile） ---
  let panelAttempted = false
  const tryRegisterPanel = () => {
    if (panelAttempted) return
    const webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
    if (webServer === undefined) return
    try {
      registerPanelRoutes(ctx, webServer, config)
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

  // --- 2. 收尾三分类：会话销毁时处理 ---
  ctx.on('session/disposed', async (session) => {
    try {
      const live = await effectiveConfig(config, session?.id)
      if (!live.workMode || !live.memoryDir) return
      const text = renderSessionText(session)
      if (!text) return

      const rc = session?.requestContext?.() || {}
      const provider = config.classifyProvider || rc.provider || 'deepseek'
      const model = config.classifyModel || rc.model || 'deepseek-v4-flash'

      const system =
        '你是会话收尾分类器。根据"该记住的/一次性问答/需要工具的常用任务"三种类别，用 JSON 作答。' +
        '只输出一个 JSON 对象：{"action":"remember"|"archive"|"skill"|"none","summary":"一句话摘要","note":"要记住的内容或说明"}。' +
        '"remember"=对回答的纠正/反复出现的指令/用户的个人偏好、信息或要求；' +
        '"archive"=一次性问答：解释概念、查资料、生活类(天气/价格等)咨询；' +
        '"skill"=这本质是一个可以被封装成工具的反复性任务；' +
        '"none"=无关紧要的闲聊或空会话。'

      let jsonStr = ''
      try {
        jsonStr = await llmText(ctx, {
          provider, model, system, signal: undefined,
          prompt: `请分类下面的会话内容：\n\n${text.slice(0, 12000)}`,
        })
      } catch {
        jsonStr = ''
      }

      // 解析 JSON（兜底朴素分类）
      let decision = { action: 'none', summary: '', note: '' }
      if (jsonStr) {
        try {
          const parsed = JSON.parse(jsonStr.replace(/^```json|```$/g, '').trim())
          decision = { action: parsed.action || 'none', summary: parsed.summary || '', note: parsed.note || '' }
        } catch {
          decision = { action: heuristicIsOneOff(text) ? 'archive' : 'remember', summary: '', note: '' }
        }
      } else {
        decision = { action: heuristicIsOneOff(text) ? 'archive' : 'remember', summary: '', note: '' }
      }

      const stamp = stampNow()
      const summary = decision.summary || text.slice(0, 120)
      const title = await readConversationTitle(session?.id)

      if (decision.action === 'remember' && decision.note) {
        // 追加进持久记忆规则文件，命名：<rule>.<对话名>.<日期>.<时>.md
        await ensureDir(live.memoryDir)
        const target = path.join(live.memoryDir, targetFileName('rule', title || '会话', new Date()))
        await appendFile(target, `\n## ${stamp}\n${decision.note}\n`, 'utf8')
      } else if (decision.action === 'archive' && live.archiveDir) {
        await ensureDir(live.archiveDir)
        const target = await uniqueMdPath(live.archiveDir, targetFileName('garbage', title || '会话', new Date()))
        await writeFile(target, `# 会话归档 ${stamp}\n\n${summary}\n`, 'utf8')
      } else if (decision.action === 'skill') {
        // 低频技能沉淀 → skill 文件夹候选（不自动安装；超过阈值不再打扰）
        skillCandidateCount += 1
        if (config.lowFreqSkillAsk && skillCandidateCount <= 5) {
          const targetDir = live.skillDir || live.memoryDir
          await ensureDir(targetDir)
          const target = path.join(targetDir, targetFileName('skill', title || '会话', new Date()))
          await appendFile(target, `- ${stamp}: ${summary}\n`, 'utf8')
        }
      }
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
      const target = path.join(live.memoryDir, targetFileName('rule', title || '会话', new Date()))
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
