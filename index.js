/**
 * @local/dsh-napcat-qq — QQ ⇄ DSH 桥。
 *
 * 通过 NapCat（OneBot v11 实现）接收 QQ 消息，喂给 DSH agent，再把回复发回 QQ。
 *
 * 结构：
 *   1. 本地 HTTP 服务器收 NapCat 的「HTTP 客户端上报」（POST /onebot）
 *   2. 每个 QQ 会话映射成一个 DSH session（private / group 各自独立上下文）
 *   3. 用 ctx.agents.create / resume 拿到真 agent，followup 喂消息
 *   4. 监听 session/event，turn/end 时把该轮 assistant 文本发回 QQ
 *   5. 私聊自动放行审批；群聊固定只读 + 不弹审批
 */
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { mkdirSync } from 'node:fs'

export const name = '@local/dsh-napcat-qq'
export const inject = ['agents']

const DEFAULTS = {
  /** 本地 HTTP 服务器监听地址（只给 NapCat 用，保持 127.0.0.1） */
  host: '127.0.0.1',
  /** 上报端口 */
  port: 8765,
  /** 上报校验令牌；NapCat HTTP 客户端里填同名 token。留空则不校验 */
  token: '',
  /** 机器人自己的 QQ 号；留空则用上报事件里的 self_id 自动识别 */
  selfId: '',
  /** NapCat 的 HTTP API 服务器地址（发消息走这里） */
  apiBase: 'http://127.0.0.1:3000',
  /** NapCat HTTP API 的 token；没有就留空 */
  apiToken: '',
  /** QQ 会话的工作目录；留空 = <dsHome>/qq-workspace（自动创建） */
  workspace: '',
  /** 允许私聊的 QQ 号白名单；空数组 = 谁都行 */
  privateAllow: [],
  /** 允许使用的群号白名单；空数组 = 所有群（仍需 @ 或前缀） */
  groupAllow: [],
  /** 群聊触发方式：at=必须 @ 机器人；prefix=以指定前缀开头；all=全部 */
  groupTrigger: 'at',
  /** groupTrigger=prefix 时的前缀 */
  groupPrefix: '#',
  /** 收到消息先回一句「收到」 */
  ack: false,
  /** 私聊里自动批准所有工具审批（= 全权限） */
  privateAutoApprove: true,
  /** 单条回复分片长度（QQ 单条太长会失败） */
  replyChunk: 900,
  /** 打印调试日志 */
  debug: false,
}

const KIND_PRIVATE = 'private'
const KIND_GROUP = 'group'

export function apply(ctx, rawConfig = {}) {
  const config = { ...DEFAULTS, ...(rawConfig ?? {}) }
  const log = (level, message) => {
    const fn = ctx.logger?.[level]
    if (typeof fn === 'function') fn.call(ctx.logger, `[napcat-qq] ${message}`)
    else if (level === 'warn' || level === 'error') console.warn(`[napcat-qq] ${message}`)
  }
  const debug = (...args) => { if (config.debug) log('info', args.join(' ')) }

  /** sessionId -> 会话记录 */
  const chats = new Map()
  /** 正在跑的 followup 串行链（同一 QQ 会话内的消息按序处理） */
  const queues = new Map()
  /** 已处理过的 QQ message_id，防 NapCat 重投 */
  const recentIds = new Set()

  const workspace = resolveWorkspace(ctx, config)
  const apiBase = String(config.apiBase || DEFAULTS.apiBase).replace(/\/+$/, '')
  let selfId = String(config.selfId || '')

  // ── 1. QQ 会话 → DSH session ────────────────────────────────────────────

  function sessionIdFor(kind, peerId, self) {
    // 注意：session id 会落进 Windows 目录名，不能含冒号
    const prefix = kind === KIND_GROUP ? 'g' : 'p'
    return `qq_${self}_${prefix}_${peerId}`
  }

  function chatFromEvent(event) {
    if (!event || typeof event !== 'object') return undefined
    if (event.post_type !== 'message') return undefined
    const kind = event.message_type
    if (kind !== KIND_PRIVATE && kind !== KIND_GROUP) return undefined
    const fromSelf = String(event.self_id ?? '')
    if (fromSelf !== '') selfId = fromSelf

    const userId = String(event.user_id ?? '')
    if (userId === '') return undefined
    if (userId === selfId) return undefined              // 自己的消息，防自激
    if (event.message_sender?.role === 'bot') return undefined

    const peerId = kind === KIND_GROUP ? String(event.group_id ?? '') : userId
    if (peerId === '') return undefined

    if (kind === KIND_PRIVATE) {
      const allow = (config.privateAllow ?? []).map(String)
      if (allow.length > 0 && !allow.includes(userId)) {
        debug(`private from ${userId} ignored (not in privateAllow)`)
        return undefined
      }
    } else {
      const allow = (config.groupAllow ?? []).map(String)
      if (allow.length > 0 && !allow.includes(peerId)) return undefined
    }

    return {
      kind,
      peerId,
      userId,
      messageId: String(event.message_id ?? ''),
      nickname: String(event.sender?.card || event.sender?.nickname || userId),
      sessionId: sessionIdFor(kind, peerId, selfId || '0'),
      event,
    }
  }

  /** 有些协议端上报 string 格式，这里把 CQ 码还原成可读文本 */
  function cqDecode(raw) {
    return String(raw ?? '')
      .replace(/\[CQ:at,qq=all[^\]]*\]/g, '@全体成员')
      .replace(/\[CQ:at,qq=\d+[^\]]*\]/g, '')
      .replace(/\[CQ:image[^\]]*\]/g, '[图片]')
      .replace(/\[CQ:record[^\]]*\]/g, '[语音]')
      .replace(/\[CQ:video[^\]]*\]/g, '[视频]')
      .replace(/\[CQ:file[^\]]*\]/g, '[文件]')
      .replace(/\[CQ:face[^\]]*\]/g, '[表情]')
      .replace(/\[CQ:reply[^\]]*\]/g, '')
      .replace(/\[CQ:[\s\S]*?\]/g, '')
      .trim()
  }

  /** 把 OneBot 消息段数组压成纯文本（保留 @ 与多媒体占位） */
  function messageText(event) {
    const segments = Array.isArray(event?.message) ? event.message : []
    const parts = []
    for (const seg of segments) {
      if (!seg || typeof seg !== 'object') continue
      if (seg.type === 'text') {
        const text = String(seg.data?.text ?? '')
        if (text !== '') parts.push(text)
      } else if (seg.type === 'at') {
        const qq = String(seg.data?.qq ?? '')
        if (qq === 'all') parts.push('@全体成员')
      } else if (seg.type === 'image') parts.push('[图片]')
      else if (seg.type === 'record') parts.push('[语音]')
      else if (seg.type === 'video') parts.push('[视频]')
      else if (seg.type === 'file') parts.push('[文件]')
      else if (seg.type === 'face') parts.push('[表情]')
      else if (seg.type === 'reply') continue
    }
    let text = parts.join('').trim()
    if (text === '' && typeof event?.raw_message === 'string') text = cqDecode(event.raw_message)
    return text
  }

  function isAddressed(chat, text) {
    if (chat.kind !== KIND_GROUP) return true
    if (config.groupTrigger === 'all') return true
    if (config.groupTrigger === 'prefix') return text.startsWith(config.groupPrefix)
    const segments = Array.isArray(chat.event?.message) ? chat.event.message : []
    if (segments.length > 0) {
      return segments.some(seg => seg?.type === 'at' && String(seg?.data?.qq ?? '') === selfId)
    }
    if (chat.event?.atme === true) return true
    const raw = String(chat.event?.raw_message ?? '')
    return raw !== '' && (raw.includes(`[CQ:at,qq=${selfId}]`) || raw.includes('[CQ:at,qq=all]'))
  }

  function cleanText(text) {
    let out = text
    if (config.groupTrigger === 'prefix' && out.startsWith(config.groupPrefix)) {
      out = out.slice(config.groupPrefix.length).trim()
    }
    return out.trim()
  }

  // ── 2. DSH agent 生命周期 ───────────────────────────────────────────────

  const agentOptions = () => ({})
  const meta = () => ({ cwd: workspace })

  async function attachAgent(rec, chat) {
    const existing = ctx.agents.get(rec.sessionId)
    if (existing !== undefined) {
      rec.agent = existing
      rec.handle = undefined
      await applyPermissions(rec, existing.session)
      return existing
    }

    let handle
    try {
      handle = await ctx.agents.resume({
        resumeSessionId: rec.sessionId,
        agentOptions: agentOptions(),
        setup: (_agentCtx, agent) => { rec.agent = agent },
      })
      debug(`resumed ${rec.sessionId}`)
    } catch (error) {
      if (!isNotFound(error)) {
        log('warn', `resume ${rec.sessionId} failed: ${describeError(error)}; creating fresh`)
      }
      handle = await ctx.agents.create({
        sessionId: rec.sessionId,
        meta: meta(),
        agentOptions: agentOptions(),
        setup: (_agentCtx, agent) => { rec.agent = agent },
      })
      debug(`created ${rec.sessionId}`)
    }
    rec.handle = handle
    await applyPermissions(rec, handle.agent.session)
    return handle.agent
  }

  /**
   * 写权限旋钮（log-only 事件，直接 append 即等价于 UI 里切换 preset）：
   *   私聊 → workspace-write + ask（ask 由下面的审批者自动放行）
   *   群聊 → read-only + never（不写文件、不弹审批、工具审批直接拒绝）
   */
  async function applyPermissions(rec, session) {
    const group = rec.kind === KIND_GROUP
    try {
      session.append('sandbox/mode', { mode: group ? 'read-only' : 'workspace-write' })
      session.append('approval/policy', { policy: group ? 'never' : 'ask' })
      debug(`permissions for ${rec.sessionId}: ${group ? 'read-only/never' : 'workspace-write/ask'}`)
    } catch (error) {
      log('warn', `apply permissions failed for ${rec.sessionId}: ${describeError(error)}`)
    }
  }

  async function ensureRecord(chat) {
    let rec = chats.get(chat.sessionId)
    if (rec !== undefined) return rec
    rec = {
      sessionId: chat.sessionId,
      kind: chat.kind,
      peerId: chat.peerId,
      agent: undefined,
      handle: undefined,
      /** turn number -> 该轮的 assistant 文本 */
      texts: new Map(),
      ready: false,
    }
    chats.set(chat.sessionId, rec)
    return rec
  }

  function enqueue(rec, job) {
    const previous = queues.get(rec.sessionId) ?? Promise.resolve()
    const next = previous.then(job, job).catch((error) => {
      log('warn', `queue job failed for ${rec.sessionId}: ${describeError(error)}`)
    })
    queues.set(rec.sessionId, next)
    return next
  }

  // ── 3. 收消息 → 喂 agent ────────────────────────────────────────────────

  async function handleEvent(event) {
    const chat = chatFromEvent(event)
    if (chat === undefined) return

    // NapCat 可能重投同一条消息
    if (chat.messageId !== '' && recentIds.has(chat.messageId)) return
    if (chat.messageId !== '') {
      recentIds.add(chat.messageId)
      if (recentIds.size > 500) {
        const drop = recentIds.size - 400
        let i = 0
        for (const id of recentIds) { recentIds.delete(id); if (++i >= drop) break }
      }
    }

    const raw = messageText(event)
    if (raw === '') {
      debug(`empty text from ${chat.kind}/${chat.peerId}`)
      return
    }
    if (!isAddressed(chat, raw)) {
      debug(`not addressed in group ${chat.peerId}`)
      return
    }
    const text = cleanText(raw)
    if (text === '') return

    const rec = await ensureRecord(chat)
    await enqueue(rec, async () => {
      const agent = await attachAgent(rec, chat)
      if (config.ack) await sendQQ(chat, '收到，我看看…').catch(() => {})
      log('info', `${chat.kind}/${chat.peerId} → ${rec.sessionId}: ${truncate(text, 80)}`)
      agent.followup({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    })
  }

  // ── 4. agent 回合结束 → 发回 QQ ─────────────────────────────────────────
  function onSessionEvent(session, event) {
    const rec = chats.get(session.id)
    if (rec === undefined) return
    try {
      if (event.type === 'assistant/message') {
        const text = assistantText(event.data?.message)
        if (text !== '') rec.texts.set(event.data?.turn, text)
        return
      }
      if (event.type === 'turn/end') {
        const turn = event.data?.turn
        const text = rec.texts.get(turn) ?? ''
        rec.texts.delete(turn)
        const reason = event.data?.reason ?? { kind: 'completed' }
        reportTurn(rec, text, reason)
      }
    } catch (error) {
      log('warn', `session event handler failed: ${describeError(error)}`)
    }
  }

  let lastChat = undefined
  function reportTurn(rec, text, reason) {
    const chat = { kind: rec.kind, peerId: rec.peerId }
    let out = text
    if (reason.kind === 'error') {
      out = text === '' ? `出错了：${reasonText(reason)}` : `${text}\n\n（本轮报错：${reasonText(reason)}）`
    } else if (reason.kind === 'aborted') {
      out = text === '' ? '（已中断）' : `${text}\n\n（已中断）`
    } else if (reason.kind === 'max-tokens' && text !== '') {
      out = `${text}\n\n（输出达到长度上限，可能未说完）`
    }
    if (out.trim() === '') {
      debug(`turn ended with no text for ${rec.sessionId} (${reason.kind})`)
      return
    }
    sendQQ(chat, out).catch((error) => {
      log('warn', `send to ${chat.kind}/${chat.peerId} failed: ${describeError(error)}`)
    })
  }

  // ── 5. 审批：私聊自动放行 / 群聊拒绝 ────────────────────────────────────

  function onApprovalRequest(request, next) {
    const sid = request?.agent?.session?.id
    if (typeof sid !== 'string') return next()
    const rec = chats.get(sid)
    if (rec === undefined) return next()
    if (rec.kind === KIND_GROUP) return 'rejected'          // 群聊一律不放权
    if (!config.privateAutoApprove) return next()
    debug(`auto-approve ${request.toolName ?? 'tool'} for ${sid}`)
    return 'allowed-once'
  }

  // ── 6. NapCat HTTP API 发送 ─────────────────────────────────────────────

  async function sendQQ(chat, text) {
    const chunks = splitText(text, config.replyChunk)
    for (const chunk of chunks) {
      const action = chat.kind === KIND_GROUP ? 'send_group_msg' : 'send_private_msg'
      const payload = chat.kind === KIND_GROUP
        ? { group_id: Number(chat.peerId), message: [{ type: 'text', data: { text: chunk } }] }
        : { user_id: Number(chat.peerId), message: [{ type: 'text', data: { text: chunk } }] }
      const response = await fetch(`${apiBase}/${action}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(config.apiToken ? { authorization: `Bearer ${config.apiToken}` } : {}),
        },
        body: JSON.stringify(payload),
      })
      if (!response.ok) {
        throw new Error(`${action} HTTP ${response.status}: ${truncate(await response.text(), 200)}`)
      }
      const body = await response.json().catch(() => undefined)
      if (body && body.status === 'failed') throw new Error(`${action} failed: ${body.message ?? body.retcode}`)
    }
  }

  // ── 7. 上报服务器 ───────────────────────────────────────────────────────

  const server = http.createServer((req, res) => {
    const url = req.url ?? '/'
    if (req.method === 'GET' && (url === '/health' || url.startsWith('/health'))) {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: true, selfId, chats: chats.size, sessions: [...chats.keys()] }))
      return
    }
    if (req.method !== 'POST' || !(url === '/onebot' || url.startsWith('/onebot'))) {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('not found')
      return
    }
    if (!authorized(req)) {
      res.writeHead(401, { 'content-type': 'text/plain' })
      res.end('unauthorized')
      return
    }
    let size = 0
    const parts = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 4 * 1024 * 1024) { req.destroy(); return }
      parts.push(chunk)
    })
    req.on('end', () => {
      // 先回 200，避免 NapCat 认为上报失败而重投
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ok')
      let event
      try {
        event = JSON.parse(Buffer.concat(parts).toString('utf8'))
      } catch (error) {
        debug(`bad json: ${describeError(error)}`)
        return
      }
      void handleEvent(event).catch((error) => {
        log('warn', `handle event failed: ${describeError(error)}`)
      })
    })
    req.on('error', (error) => debug(`report stream error: ${describeError(error)}`))
  })

  function authorized(req) {
    if (!config.token) return true
    const header = String(req.headers.authorization ?? '')
    if (header === `Bearer ${config.token}`) return true
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      return url.searchParams.get('access_token') === config.token
    } catch { return false }
  }

  server.on('error', (error) => {
    log('warn', `report server error on ${config.host}:${config.port}: ${describeError(error)}`)
  })

  try {
    server.listen(Number(config.port), String(config.host), () => {
      log('info', `listening on http://${config.host}:${config.port}/onebot (NapCat 上报地址)`)
      log('info', `forwarding to NapCat API ${apiBase}; workspace=${workspace}`)
    })
  } catch (error) {
    log('warn', `cannot start report server: ${describeError(error)}`)
  }

  // ── 8. 注册 / 清理 ──────────────────────────────────────────────────────

  ctx.effect(() => ctx.on('session/event', onSessionEvent), 'napcat-qq.session-events')
  ctx.effect(() => ctx.on('approval/request', onApprovalRequest), 'napcat-qq.approval')
  ctx.effect(() => () => {
    try { server.closeAllConnections?.() } catch {}
    try { server.close() } catch {}
    for (const rec of chats.values()) {
      const handle = rec.handle
      rec.handle = undefined
      if (handle !== undefined) void handle.dispose().catch(() => {})
    }
    chats.clear()
  }, 'napcat-qq.dispose')

  return { chats, workspace, config }
}

// ── 工具函数 ─────────────────────────────────────────────────────────────

function resolveWorkspace(ctx, config) {
  const configured = String(config.workspace ?? '').trim()
  if (configured !== '') {
    try { mkdirSync(configured, { recursive: true }) } catch {}
    return configured
  }
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const dir = path.join(home, 'qq-workspace')
  try { mkdirSync(dir, { recursive: true }) } catch {}
  return dir
}

function assistantText(message) {
  if (message === undefined || message === null) return ''
  const blocks = Array.isArray(message.content) ? message.content : []
  const parts = []
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

function reasonText(reason) {
  const error = reason?.error
  if (error === undefined) return String(reason?.kind ?? 'unknown')
  const message = typeof error.message === 'string' ? error.message : String(error)
  return truncate(message, 300)
}

function splitText(text, limit) {
  const max = Math.max(200, Number(limit) || 900)
  if (text.length <= max) return [text]
  const chunks = []
  let rest = text
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max)
    if (cut < max * 0.5) cut = rest.lastIndexOf('。', max)
    if (cut < max * 0.5) cut = max
    chunks.push(rest.slice(0, cut + 1))
    rest = rest.slice(cut + 1)
  }
  if (rest !== '') chunks.push(rest)
  return chunks
}

function isNotFound(error) {
  const text = `${error?.name ?? ''} ${error?.message ?? ''} ${error?.code ?? ''}`
  return /not.?found|ENOENT|does not exist|no such session/i.test(text)
}

function describeError(error) {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}

function truncate(text, limit) {
  const s = String(text ?? '')
  return s.length <= limit ? s : `${s.slice(0, limit)}…`
}
