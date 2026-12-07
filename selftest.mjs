/**
 * 离线自测：用假的 ctx / 假的 NapCat，跑通「QQ 私聊 → agent → 回复发回 QQ」和群聊只读策略。
 * 运行：ELECTRON_RUN_AS_NODE=1 "<DeepSeek Harness.exe>" selftest.mjs
 */
import http from 'node:http'
import { apply } from './index.js'

const PORT = 18765
const handlers = new Map()
const appended = []
const outbound = []
const followups = []
let agentRecord

function makeSession(id) {
  return {
    id,
    append(type, data) { appended.push({ id, type, data }) },
  }
}

const ctx = {
  logger: { info: (...a) => console.log('[info]', ...a), warn: (...a) => console.log('[warn]', ...a) },
  on(name, fn) { handlers.set(name, fn); return () => handlers.delete(name) },
  effect(fn) { const d = fn(); return () => d?.() },
  agents: {
    get: () => undefined,
    async resume() {
      const error = new Error('SESSION_PERSISTENCE_NOT_FOUND: no stored session')
      error.name = 'SessionPersistenceNotFoundError'
      throw error
    },
    async create(options) {
      agentRecord = {
        session: makeSession(options.sessionId),
        followup(message) { followups.push(message) },
      }
      options.setup?.(undefined, agentRecord)
      return { agent: agentRecord, dispose: async () => {} }
    },
  },
  approval: {},
}

globalThis.fetch = async (url, init) => {
  outbound.push({ url: String(url), body: JSON.parse(init.body), headers: init.headers })
  return { ok: true, status: 200, text: async () => '{}', json: async () => ({ status: 'ok', retcode: 0 }) }
}

const control = apply(ctx, { port: PORT, debug: true, workspace: process.cwd() })

function post(event) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(event)
    const req = http.request({
      host: '127.0.0.1', port: PORT, path: '/onebot', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, (res) => { res.resume(); res.on('end', resolve) })
    req.on('error', reject)
    req.end(body)
  })
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms))
let failures = 0
function check(label, condition, extra) {
  if (condition) { console.log(`  PASS ${label}`) }
  else { failures++; console.log(`  FAIL ${label}`, extra ?? '') }
}

const emit = (session, event) => handlers.get('session/event')?.(session, event)

async function main() {
  await sleep(300)

  console.log('\n[1] 私聊消息')
  await post({
    post_type: 'message', message_type: 'private', self_id: 10000, user_id: 20000,
    message_id: 9001, raw_message: '你好',
    message: [{ type: 'text', data: { text: '你好' } }],
    sender: { nickname: '主人' },
  })
  await sleep(300)
  check('创建了一个 session', agentRecord?.session.id === 'qq_10000_p_20000', agentRecord?.session.id)
  check('followup 收到用户文本', followups[0]?.content?.[0]?.text === '你好', JSON.stringify(followups[0]))
  const modes = appended.filter(a => a.type === 'sandbox/mode').map(a => a.data.mode)
  const policies = appended.filter(a => a.type === 'approval/policy').map(a => a.data.policy)
  check('私聊 sandbox=workspace-write', modes.at(-1) === 'workspace-write', JSON.stringify(modes))
  check('私聊 approval=ask', policies.at(-1) === 'ask', JSON.stringify(policies))

  const approval = handlers.get('approval/request')
  check('私聊审批自动放行', approval({ agent: { session: agentRecord.session }, toolName: 'bash' }, () => 'unavailable') === 'allowed-once')

  console.log('\n[2] agent 回合结束 → 发回 QQ')
  emit(agentRecord.session, {
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '我是大肥鱼，很高兴认识你。' }] } },
  })
  emit(agentRecord.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await sleep(200)
  check('调用 send_private_msg', outbound[0]?.url?.endsWith('/send_private_msg'), outbound[0]?.url)
  check('回复内容正确', outbound[0]?.body?.message?.[0]?.data?.text === '我是大肥鱼，很高兴认识你。', JSON.stringify(outbound[0]?.body))
  check('目标 QQ 正确', outbound[0]?.body?.user_id === 20000, String(outbound[0]?.body?.user_id))

  console.log('\n[3] 重复投递去重')
  await post({
    post_type: 'message', message_type: 'private', self_id: 10000, user_id: 20000,
    message_id: 9001, raw_message: '你好', message: [{ type: 'text', data: { text: '你好' } }],
  })
  await sleep(200)
  check('同一 message_id 不再触发', followups.length === 1, String(followups.length))

  console.log('\n[4] 群聊：@机器人 才响应，且只读')
  await post({
    post_type: 'message', message_type: 'group', self_id: 10000, user_id: 30000, group_id: 40000,
    message_id: 9002, raw_message: '随便聊聊',
    message: [{ type: 'text', data: { text: '随便聊聊' } }],
  })
  await sleep(200)
  check('未 @ 机器人时不响应', followups.length === 1, String(followups.length))

  await post({
    post_type: 'message', message_type: 'group', self_id: 10000, user_id: 30000, group_id: 40000,
    message_id: 9003, raw_message: '@大肥鱼 讲个笑话',
    message: [
      { type: 'at', data: { qq: '10000' } },
      { type: 'text', data: { text: ' 讲个笑话' } },
    ],
  })
  await sleep(300)
  check('@ 之后触发', followups.length === 2, String(followups.length))
  const gmodes = appended.filter(a => a.id === 'qq_10000_g_40000' && a.type === 'sandbox/mode').map(a => a.data.mode)
  const gpol = appended.filter(a => a.id === 'qq_10000_g_40000' && a.type === 'approval/policy').map(a => a.data.policy)
  check('群聊 sandbox=read-only', gmodes.at(-1) === 'read-only', JSON.stringify(gmodes))
  check('群聊 approval=never', gpol.at(-1) === 'never', JSON.stringify(gpol))
  const groupAgent = { session: { id: 'qq_10000_g_40000' } }
  check('群聊审批直接拒绝', handlers.get('approval/request')({ agent: groupAgent, toolName: 'bash' }, () => 'unavailable') === 'rejected')

  console.log('\n[5] 长回复分片')
  outbound.length = 0
  emit(agentRecord.session, {
    type: 'assistant/message',
    data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: 'A'.repeat(1200) }] } },
  })
  emit(agentRecord.session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  await sleep(200)
  check('600 字上限切成两片', outbound.length === 2, String(outbound.length))

  console.log('\n[6] 报错回合')
  outbound.length = 0
  emit(agentRecord.session, {
    type: 'turn/end',
    data: { turn: 3, reason: { kind: 'error', error: { message: '模型额度不足' } } },
  })
  await sleep(200)
  check('错误被回报到 QQ', String(outbound[0]?.body?.message?.[0]?.data?.text ?? '').includes('模型额度不足'), JSON.stringify(outbound[0]?.body))

  console.log('\n[7] string 格式上报（CQ 码）')
  const before = followups.length
  await post({
    post_type: 'message', message_type: 'group', self_id: 10000, user_id: 30000, group_id: 40000,
    message_id: 9004, raw_message: '[CQ:at,qq=10000] 讲个笑话',
    message: '[CQ:at,qq=10000] 讲个笑话',
  })
  await sleep(300)
  check('string 格式也能识别 @', followups.length === before + 1, String(followups.length))
  check('CQ 码已从文本里去掉', followups.at(-1)?.content?.[0]?.text === '讲个笑话', JSON.stringify(followups.at(-1)))

  control?.dispose?.()
  await sleep(100)
  console.log(failures === 0 ? '\n全部通过 ✓' : `\n${failures} 项失败 ✗`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((error) => { console.error(error); process.exit(1) })
