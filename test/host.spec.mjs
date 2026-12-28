import { apply } from '../lib/index.js'
import { mkdir, writeFile, rename, readFile, readdir, rm, stat, symlink } from 'node:fs/promises'
import { PassThrough } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 临时工作区：真实 node:fs 验证 move/create/upload + 路径围栏
const WORK = join(tmpdir(), 'dsh-soup-smoke-' + process.pid + '-' + Date.now())
await mkdir(WORK, { recursive: true })
// Linux 废纸篓为原生实现：把 XDG_DATA_HOME 指到临时目录，避免污染真实回收站（mac/win 无影响）
process.env.XDG_DATA_HOME = join(WORK, '.xdg-data')

let captured = null
let dlCaptured = null
let imgCaptured = null
let streamListener = null
let spawned = []
// 会话表：s1 指向 WORK；后续用例可动态加入其他 cwd，验证「会话目录成为允许基」
const sessionHeaders = new Map([['s1', WORK]])
// 模拟注册滞后：出现在 get 但暂不在 list 里的会话
const hiddenFromList = new Set()
// 持久化层：活注册表查不到时的冷会话 header 兜底（sessionHeaders 有 → 冷态模拟用 delete + 这里 put）
const persistedHeaders = new Map()
const ctx = {
  effect: (fn) => { const d = fn(); return () => { if (d) d() } },
  on: (name, fn) => { if (name === 'llm/stream') streamListener = fn; return () => { if (name === 'llm/stream') streamListener = null } },
  webServer: { register: (route) => {
    if (route.path === '/api/dsh-soup/dl') { dlCaptured = route.handler; return () => {} }
    if (route.path === '/api/dsh-soup/img') { imgCaptured = route.handler; return () => {} }
    captured = route
    return () => { captured = null }
  } },
  fs: {
    resolve: async (p) => ({ displayPath: p }),
    listDir: async (t) => (await readdir(t.displayPath)).map((name) => {
      const target = { displayPath: join(t.displayPath, name) }
      return { name, type: 'file', target }
    }),
  },
  subprocess: {
    spawn: (spec) => { spawned.push(spec.argv); return { done: Promise.resolve({ exitCode: 0 }) } },
  },
  sandboxPolicy: { workspaceRoot: WORK },
  sessions: {
    get: (id) => sessionHeaders.has(id) ? { header: { cwd: sessionHeaders.get(id) } } : undefined,
    list: () => Array.from(sessionHeaders.entries())
      .filter(([id]) => !hiddenFromList.has(id))
      .map(([id, cwd]) => ({ id, header: { cwd } })),
  },
  get: (key) => key === 'sessionPersistence'
    ? { stat: async (id) => persistedHeaders.has(id) ? { header: { cwd: persistedHeaders.get(id) } } : undefined }
    : key === 'std:timer'
      ? { interval: () => () => {} }
      : undefined,
}
apply(ctx)
if (!captured) throw new Error('route not registered')
if (captured.path !== '/api/dsh-soup') throw new Error('bad path')

// 合法请求头（与 lib/client.js 的 rpc 一致）
const GOOD_HEADERS = {
  host: '127.0.0.1:3080',
  origin: 'http://127.0.0.1:3080',
  'content-type': 'application/json',
  'x-dsh-soup': '1',
}

function call(body, opts = {}) {
  return new Promise((resolve, reject) => {
    const res = {
      writeHead: (c, h) => { res.code = c; res.headers = h },
      setHeader: (k, v) => { res.headers = Object.assign({}, res.headers, { [k]: v }) },
      end: (b) => { res.body = JSON.parse(b); resolve(res) },
    }
    const payload = JSON.stringify(body)
    captured.handler({
      method: opts.method || 'POST',
      headers: opts.headers || GOOD_HEADERS,
      on: (ev, fn) => {
        if (ev === 'data') setTimeout(() => fn(Buffer.from(payload)), 0)
        if (ev === 'end') setTimeout(() => fn(), 1)
      },
    }, res)
    setTimeout(() => reject(new Error('handler timeout')), 1000)
  })
}

const r1 = await call({ action: 'root', args: {} })
if (!r1.body.ok || r1.body.root !== WORK) throw new Error('root fail: ' + JSON.stringify(r1.body))
const r2 = await call({ action: 'sessionCwd', args: { sessionId: 's1' } })
if (!r2.body.ok || r2.body.cwd !== WORK) throw new Error('cwd fail')
const r3 = await call({ action: 'sessionCwd', args: { sessionId: 'nope' } })
if (r3.body.ok) throw new Error('cwd should fail')

// ---- create：真实建目录 / 建文件 ----
const c1 = await call({ action: 'create', args: { dir: WORK, name: 'subdir', isDir: true } })
if (!c1.body.ok) throw new Error('mkdir fail: ' + JSON.stringify(c1.body))
const c2 = await call({ action: 'create', args: { dir: WORK, name: 'hello.txt', isDir: false } })
if (!c2.body.ok) throw new Error('touch fail: ' + JSON.stringify(c2.body))
if ((await stat(join(WORK, 'hello.txt'))).isFile() !== true) throw new Error('hello.txt not created')
const c3 = await call({ action: 'create', args: { dir: WORK, name: 'x/y', isDir: true } })
if (c3.body.ok) throw new Error('create should reject bad name')

// ---- upload：base64 解码真实写盘 ----
const b64 = Buffer.from('hello world 你好').toString('base64')
const u1 = await call({ action: 'upload', args: { dir: WORK, name: 'bin.dat', data: b64 } })
if (!u1.body.ok) throw new Error('upload fail: ' + JSON.stringify(u1.body))
const up = await readFile(join(WORK, 'bin.dat'), 'utf8')
if (up !== 'hello world 你好') throw new Error('upload content mismatch: ' + JSON.stringify(up))
const uConflict = await call({ action: 'upload', args: { dir: WORK, name: 'bin.dat', data: Buffer.from('replacement').toString('base64') } })
if (uConflict.body.ok || !uConflict.body.conflict) throw new Error('upload should report existing file conflict: ' + JSON.stringify(uConflict.body))
const uOverwrite = await call({ action: 'upload', args: { dir: WORK, name: 'bin.dat', data: Buffer.from('replacement').toString('base64'), overwrite: true } })
if (!uOverwrite.body.ok || (await readFile(join(WORK, 'bin.dat'), 'utf8')) !== 'replacement') throw new Error('confirmed upload should overwrite existing file')

// ---- move：真实改名 ----
const m1 = await call({ action: 'move', args: { from: join(WORK, 'hello.txt'), to: join(WORK, 'renamed.txt') } })
if (!m1.body.ok) throw new Error('move fail: ' + JSON.stringify(m1.body))
if ((await stat(join(WORK, 'renamed.txt'))).isFile() !== true) throw new Error('renamed.txt missing')
if (spawned.some((a) => a.join(' ').includes('mv'))) throw new Error('move must NOT shell out to mv')

// ---- list：读到真实文件 ----
const l1 = await call({ action: 'list', args: { path: WORK } })
if (!l1.body.ok) throw new Error('list fail: ' + JSON.stringify(l1.body))
const names = l1.body.entries.map((e) => e.name).sort()
if (names.join(',') !== 'bin.dat,renamed.txt,subdir') throw new Error('list mismatch: ' + names.join(','))

// ---- open 走 subprocess；trash：Linux 原生实现（不 spawn），win/mac 走 subprocess ----
const o1 = await call({ action: 'open', args: { path: join(WORK, 'renamed.txt') } })
if (!o1.body.ok) throw new Error('open fail: ' + JSON.stringify(o1.body))
if (spawned.length === 0) throw new Error('open should spawn a command')
const spawnsBeforeTrash = spawned.length
const t1 = await call({ action: 'trash', args: { path: join(WORK, 'renamed.txt') } })
if (!t1.body.ok) throw new Error('trash fail: ' + JSON.stringify(t1.body))
if (process.platform === 'linux') {
  if (spawned.length !== spawnsBeforeTrash) throw new Error('linux trash must NOT shell out to gio/trash')
  if (await stat(join(WORK, 'renamed.txt')).then(() => true, () => false)) throw new Error('linux trash must remove the original')
  const info = await readFile(join(WORK, '.xdg-data', 'Trash', 'info', 'renamed.txt.trashinfo'), 'utf8')
  if (!info.startsWith('[Trash Info]\nPath=')) throw new Error('linux trash must write a trashinfo')
}

// ---- 请求门：跨源 Origin / 非 JSON content-type / 缺自定义头 / 方法 ----
const gOrigin = await call({ action: 'root', args: {} }, {
  headers: Object.assign({}, GOOD_HEADERS, { origin: 'http://evil.example' }),
})
if (gOrigin.code !== 403 || gOrigin.body.ok !== false) throw new Error('cross-origin must 403: ' + JSON.stringify(gOrigin.body))
const gPlain = await call({ action: 'root', args: {} }, {
  headers: Object.assign({}, GOOD_HEADERS, { 'content-type': 'text/plain' }),
})
if (gPlain.code !== 403) throw new Error('text/plain simple request must 403: ' + JSON.stringify(gPlain.body))
const gNoHdr = await call({ action: 'root', args: {} }, {
  headers: { host: GOOD_HEADERS.host, origin: GOOD_HEADERS.origin, 'content-type': 'application/json' },
})
if (gNoHdr.code !== 403) throw new Error('missing x-dsh-soup must 403: ' + JSON.stringify(gNoHdr.body))
const gGet = await call({ action: 'root', args: {} }, { method: 'GET' })
if (gGet.code !== 405) throw new Error('GET must 405, got ' + String(gGet.code))
const gOpt = await call({}, { method: 'OPTIONS' })
if (gOpt.code !== 403) throw new Error('OPTIONS preflight must 403, got ' + String(gOpt.code))

// ---- 路径围栏：越界读写开删全部 403，文件保持原样 ----
const OUT = join(tmpdir(), 'dsh-soup-out-' + process.pid + '-' + Date.now())
await mkdir(OUT, { recursive: true })
const secretPath = join(OUT, 'secret.txt')
await writeFile(secretPath, 'top secret', 'utf8')

const fRead = await call({ action: 'read', args: { path: secretPath } })
if (fRead.body.ok || fRead.code !== 403) throw new Error('out-of-root read must 403: ' + JSON.stringify(fRead.body))
const fWrite = await call({ action: 'write', args: { path: join(OUT, 'pwned.txt'), content: 'x' } })
if (fWrite.body.ok || fWrite.code !== 403) throw new Error('out-of-root write must 403: ' + JSON.stringify(fWrite.body))
const fCreate = await call({ action: 'create', args: { dir: OUT, name: 'x.txt' } })
if (fCreate.body.ok || fCreate.code !== 403) throw new Error('out-of-root create must 403')
const fTrash = await call({ action: 'trash', args: { path: secretPath } })
if (fTrash.body.ok || fTrash.code !== 403) throw new Error('out-of-root trash must 403')
if ((await stat(secretPath)).isFile() !== true) throw new Error('out-of-root file must be untouched')
const fOpen = await call({ action: 'open', args: { path: secretPath } })
if (fOpen.body.ok || fOpen.code !== 403) throw new Error('out-of-root open must 403')

// upload：文件名穿越（../、..\）与越界目录
const fTrav = await call({ action: 'upload', args: { dir: WORK, name: '../escape.txt', data: '' } })
if (fTrav.body.ok) throw new Error('upload ../ traversal must be rejected: ' + JSON.stringify(fTrav.body))
const fTravBsl = await call({ action: 'upload', args: { dir: WORK, name: '..\\escape.txt', data: '' } })
if (fTravBsl.body.ok) throw new Error('upload backslash traversal must be rejected')
const fUpOut = await call({ action: 'upload', args: { dir: OUT, name: 'ok-name.txt', data: '' } })
if (fUpOut.body.ok || fUpOut.code !== 403) throw new Error('upload into out-of-root dir must 403')

// move：目标越界 / 源越界
const inFile = join(WORK, 'mover.txt')
await writeFile(inFile, 'm', 'utf8')
const fMvOut = await call({ action: 'move', args: { from: inFile, to: join(OUT, 'stolen.txt') } })
if (fMvOut.body.ok || fMvOut.code !== 403) throw new Error('move out must 403')
if ((await stat(inFile)).isFile() !== true) throw new Error('source must survive failed move')
const fMvIn = await call({ action: 'move', args: { from: secretPath, to: join(WORK, 'smuggled.txt') } })
if (fMvIn.body.ok || fMvIn.code !== 403) throw new Error('move in from outside must 403')

// 符号链接逃逸（posix）：workspace 内链接指向外部文件，read 必须拒绝
if (process.platform !== 'win32') {
  const link = join(WORK, 'leak-link')
  await symlink(OUT, link)
  const fLink = await call({ action: 'read', args: { path: join(link, 'secret.txt') } })
  if (fLink.body.ok || fLink.code !== 403) throw new Error('symlink escape must 403: ' + JSON.stringify(fLink.body))
}

// 会话 cwd 成为允许基：s2 指向 OUT 后其子树可读可列，移除后立即收窄
sessionHeaders.set('s2', OUT)
const okList = await call({ action: 'list', args: { path: OUT } })
if (!okList.body.ok) throw new Error('session-cwd subtree should be listable: ' + JSON.stringify(okList.body))
const okRead = await call({ action: 'read', args: { path: secretPath } })
if (!okRead.body.ok || okRead.body.content !== 'top secret') throw new Error('session-cwd subtree should be readable: ' + JSON.stringify(okRead.body))
sessionHeaders.delete('s2')
const deniedAgain = await call({ action: 'read', args: { path: secretPath } })
if (deniedAgain.body.ok || deniedAgain.code !== 403) throw new Error('removing session must re-confine')

// 切换竞态：新会话仅 get 可见（list 尚未纳入）时，凭 sessionId 直查 cwd 放行
sessionHeaders.set('s9', OUT)
hiddenFromList.add('s9')
const raceNoId = await call({ action: 'list', args: { path: OUT } })
if (raceNoId.body.ok || raceNoId.code !== 403) throw new Error('without sessionId must stay confined')
const raceWithId = await call({ action: 'list', args: { path: OUT, sessionId: 's9' } })
if (!raceWithId.body.ok) throw new Error('sessionId direct-lookup must allow: ' + JSON.stringify(raceWithId.body))
hiddenFromList.delete('s9')
sessionHeaders.delete('s9')

// 冷会话兜底：活注册表与 get 均查不到，但持久化层有 header → 凭 sessionId 放行
persistedHeaders.set('s10', OUT)
const coldNoId = await call({ action: 'list', args: { path: OUT } })
if (coldNoId.body.ok || coldNoId.code !== 403) throw new Error('cold session without sessionId must stay confined')
const coldWithId = await call({ action: 'list', args: { path: OUT, sessionId: 's10' } })
if (!coldWithId.body.ok) throw new Error('cold session persistence fallback must allow: ' + JSON.stringify(coldWithId.body))
const coldUnknown = await call({ action: 'list', args: { path: OUT, sessionId: 'ghost' } })
if (coldUnknown.body.ok || coldUnknown.code !== 403) throw new Error('unknown session must stay confined')
persistedHeaders.delete('s10')
const coldRevoked = await call({ action: 'list', args: { path: OUT, sessionId: 's10' } })
if (coldRevoked.body.ok || coldRevoked.code !== 403) throw new Error('removed cold session must re-confine')

const r7 = await call({ action: 'unknown', args: {} })
if (r7.body.ok) throw new Error('unknown should fail')

// ---- speed-status：无流时 idle；有流后按 chunk 累计 ----
const s0 = await call({ action: 'speed-status', args: { sessionId: 's9' } })
if (s0.body.phase !== 'idle') throw new Error('speed should be idle: ' + JSON.stringify(s0.body))

// 模拟 llm/stream：waiting → streaming（首 chunk）→ done
const options = { sessionId: 's9' }
const nextStream = (async function* () {
  yield { delta: { content: '你' } }
  yield { delta: { content: '好，世界' } }
  yield { usage: { outputTokens: 5 } }
})()
const wrapped = streamListener(options, () => Promise.resolve(nextStream))
// 消费前先查一次：应处于 waiting
const w1 = await call({ action: 'speed-status', args: { sessionId: 's9' } })
if (w1.body.phase !== 'waiting') throw new Error('expected waiting, got ' + w1.body.phase)

// 消费整个流
for await (const _c of wrapped) { /* drain */ }
const w2 = await call({ action: 'speed-status', args: { sessionId: 's9' } })
if (w2.body.phase !== 'done') throw new Error('expected done, got ' + w2.body.phase)
if (typeof w2.body.tokens !== 'number' || w2.body.tokens < 0) throw new Error('bad tokens: ' + JSON.stringify(w2.body))
if (w2.body.tps !== 0) throw new Error('tps should be 0 after done: ' + JSON.stringify(w2.body))

// ---- 流中：滑动窗口瞬时速率（首 chunk 后等 >500ms 再来一个 chunk，tps 应 > 0） ----
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const options2 = { sessionId: 's10' }
let releaseSecond = null
const gate = new Promise((r) => { releaseSecond = r })
const gatedStream = (async function* () {
  yield { delta: { content: 'a' } }
  await gate
  yield { delta: { content: 'bcdef' } }
})()
const wrapped2 = streamListener(options2, () => Promise.resolve(gatedStream))
const it2 = wrapped2[Symbol.asyncIterator]()
await it2.next() // 首 chunk
await sleep(700) // 让窗口跨度超过 RATE_MIN_SPAN_MS
releaseSecond()
await it2.next() // 第二个 chunk
const mid = await call({ action: 'speed-status', args: { sessionId: 's10' } })
if (mid.body.phase !== 'streaming') throw new Error('expected streaming, got ' + mid.body.phase)
if (!(mid.body.tps > 0)) throw new Error('expected windowed tps > 0: ' + JSON.stringify(mid.body))
try { await it2.return() } catch {}
const afterBreak = await call({ action: 'speed-status', args: { sessionId: 's10' } })
if (afterBreak.body.phase !== 'done') throw new Error('expected done after break, got ' + afterBreak.body.phase)

// 思考流字段也必须计入吞吐：不同适配器可能放在 reasoning_content/reasoningContent。
const reasoningOptions = { sessionId: 's10-reasoning' }
const reasoningStream = (async function* () {
  yield { delta: { reasoning_content: '先分析，再回答' } }
})()
const wrappedReasoning = streamListener(reasoningOptions, () => Promise.resolve(reasoningStream))
const reasoningIt = wrappedReasoning[Symbol.asyncIterator]()
await reasoningIt.next()
const reasoningStatus = await call({ action: 'speed-status', args: { sessionId: 's10-reasoning' } })
if (reasoningStatus.body.phase !== 'streaming' || !(reasoningStatus.body.tokens > 0)) {
  throw new Error('reasoning chunks must count as streaming output: ' + JSON.stringify(reasoningStatus.body))
}
try { await reasoningIt.return() } catch {}

// 工具调用参数流（写文件）：DSH 抽象 StreamChunk 用 tool-call-delta /
// argumentsDelta 承载文件正文。它同样是模型输出，必须刷新内容时钟并计入
// 吞吐；否则写文件全程只收到 argumentsDelta，徽标会一直停在「正在等待模型」。
const toolOptions = { sessionId: 's10-tool' }
let releaseToolArgs = null
const toolGate = new Promise((resolve) => { releaseToolArgs = resolve })
const toolStream = (async function* () {
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'write', argumentsDelta: '{"path":"a.md","content":"# 标题' }
  await toolGate
  yield { type: 'tool-call-delta', index: 0, id: 'call-1', argumentsDelta: '\n\n' + '正文内容'.repeat(200) + '"}' }
  yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 812 } }
})()
const wrappedTool = streamListener(toolOptions, () => Promise.resolve(toolStream))
const toolIt = wrappedTool[Symbol.asyncIterator]()
await toolIt.next() // block-start
await toolIt.next() // 首个参数增量
await sleep(700) // 让速率窗口跨度超过 RATE_MIN_SPAN_MS
releaseToolArgs()
await toolIt.next() // 第二个参数增量
const toolStatus = await call({ action: 'speed-status', args: { sessionId: 's10-tool' } })
if (toolStatus.body.phase !== 'streaming') {
  throw new Error('tool-call deltas must keep the badge streaming: ' + JSON.stringify(toolStatus.body))
}
if (!(toolStatus.body.tokens > 0)) {
  throw new Error('tool-call arguments must count as generated output: ' + JSON.stringify(toolStatus.body))
}
if (!(toolStatus.body.tps > 0)) {
  throw new Error('tool-call arguments must produce a throughput reading: ' + JSON.stringify(toolStatus.body))
}
await toolIt.next() // usage 收尾
await toolIt.next() // 触发流结束（finally 标记 done）
const toolDone = await call({ action: 'speed-status', args: { sessionId: 's10-tool' } })
if (toolDone.body.phase !== 'done') throw new Error('tool-call stream should settle: ' + JSON.stringify(toolDone.body))
if (toolDone.body.tokens !== 812) throw new Error('usage outputTokens should win over char estimate: ' + JSON.stringify(toolDone.body))
try { await toolIt.return() } catch {}

// 同一 session 的重叠流：旧流结束不能把新流误标成 done。
const overlapOptions = { sessionId: 's10-overlap' }
let releaseOld = null
const oldGate = new Promise((resolve) => { releaseOld = resolve })
const oldStream = (async function* () {
  yield { delta: { reasoning_content: '旧流' } }
  await oldGate
})()
const oldWrapped = streamListener(overlapOptions, () => Promise.resolve(oldStream))
const oldIt = oldWrapped[Symbol.asyncIterator]()
await oldIt.next()
const newStream = (async function* () {
  yield { delta: { reasoning_content: '新流持续思考' } }
  await new Promise(() => {})
})()
const newWrapped = streamListener(overlapOptions, () => Promise.resolve(newStream))
const newIt = newWrapped[Symbol.asyncIterator]()
await newIt.next()
releaseOld()
await oldIt.return()
const overlapStatus = await call({ action: 'speed-status', args: { sessionId: 's10-overlap' } })
if (overlapStatus.body.phase !== 'streaming') {
  throw new Error('old overlapping stream must not finish the new stream: ' + JSON.stringify(overlapStatus.body))
}
try { await newIt.return() } catch {}

// 并发流（同一 session）：后台任务的短流先结束，主回复流继续 —— 结束的
// 后台流不得把主回复拖成 done（徽标消失的根因）。
const concurrentOptions = { sessionId: 's10-concurrent' }
const mainStream = (async function* () {
  yield { delta: { content: '主回复' } }
  await new Promise(() => {})
})()
const mainWrapped = streamListener(concurrentOptions, () => Promise.resolve(mainStream))
const mainIt = mainWrapped[Symbol.asyncIterator]()
await mainIt.next()
const bgStream = (async function* () {
  yield { delta: { content: '后台' } }
})()
const bgWrapped = streamListener(concurrentOptions, () => Promise.resolve(bgStream))
const bgIt = bgWrapped[Symbol.asyncIterator]()
await bgIt.next()
await bgIt.return() // 后台流完成
const concurrentStatus = await call({ action: 'speed-status', args: { sessionId: 's10-concurrent' } })
if (concurrentStatus.body.phase !== 'streaming') {
  throw new Error('settled background stream must not hide the live main reply: ' + JSON.stringify(concurrentStatus.body))
}
try { await mainIt.return() } catch {}

// 会话隔离：A 会话有活跃流时，查询其他会话（或未知会话）必须 idle，
// 不得把 A 的状态漏给 B（跨会话徽标串扰的根因）。
const isoOptions = { sessionId: 's10-iso-a' }
const isoStream = (async function* () {
  yield { delta: { content: 'A 会话输出' } }
  await new Promise(() => {})
})()
const isoWrapped = streamListener(isoOptions, () => Promise.resolve(isoStream))
const isoIt = isoWrapped[Symbol.asyncIterator]()
await isoIt.next()
const otherStatus = await call({ action: 'speed-status', args: { sessionId: 's10-iso-b' } })
if (otherStatus.body.phase !== 'idle') {
  throw new Error('another session must not see session A traffic: ' + JSON.stringify(otherStatus.body))
}
try { await isoIt.return() } catch {}

// ---- 停顿检测：流中超过 STALL_MS 无新 chunk 应回到 waiting，而不是衰减的 t/s ----
const options3 = { sessionId: 's11' }
const stalledStream = (async function* () {
  yield { delta: { content: 'hello' } }
  await sleep(2300)
  yield { delta: { content: 'world' } }
})()
const wrapped3 = streamListener(options3, () => Promise.resolve(stalledStream))
const it3 = wrapped3[Symbol.asyncIterator]()
await it3.next() // 首 chunk
await sleep(2200) // 停顿超过 STALL_MS(2000)
const stalled = await call({ action: 'speed-status', args: { sessionId: 's11' } })
if (stalled.body.phase !== 'waiting') throw new Error('expected waiting on stall, got ' + JSON.stringify(stalled.body))
if (stalled.body.tps !== 0) throw new Error('stall should zero tps: ' + JSON.stringify(stalled.body))
try { await it3.return() } catch {}

// ---- read/write：文本读取（含截断/目录拒绝）、图片 base64、二进制嗅探、写回保存 ----
const txtPath = join(WORK, 'readme.txt')
await writeFile(txtPath, 'hello dsh-soup\n第二行', 'utf8')
const rd1 = await call({ action: 'read', args: { path: txtPath } })
if (!rd1.body.ok || rd1.body.kind !== 'text') throw new Error('read text fail: ' + JSON.stringify(rd1.body))
if (rd1.body.content !== 'hello dsh-soup\n第二行') throw new Error('read text content mismatch')
if (rd1.body.truncated) throw new Error('small file must not be truncated')

// ---- read-related：HTML 预览只能读根文档同目录内的静态依赖 ----
const htmlDir = join(WORK, 'html-preview')
await mkdir(join(htmlDir, 'assets'), { recursive: true })
const htmlRoot = join(htmlDir, 'index.html')
await writeFile(htmlRoot, '<link rel="stylesheet" href="assets/site.css">', 'utf8')
await writeFile(join(htmlDir, 'assets', 'site.css'), 'body{color:green}', 'utf8')
const relOk = await call({ action: 'read-related', args: { path: htmlRoot, relativePath: 'assets/site.css', sessionId: 's1' } })
if (!relOk.body.ok || Buffer.from(relOk.body.data, 'base64').toString('utf8') !== 'body{color:green}') {
  throw new Error('read-related must return same-directory asset: ' + JSON.stringify(relOk.body))
}
const relUp = await call({ action: 'read-related', args: { path: htmlRoot, relativePath: '../bin.dat', sessionId: 's1' } })
if (relUp.body.ok) throw new Error('read-related must reject parent traversal: ' + JSON.stringify(relUp.body))
const relAbs = await call({ action: 'read-related', args: { path: htmlRoot, relativePath: txtPath, sessionId: 's1' } })
if (relAbs.body.ok) throw new Error('read-related must reject absolute paths: ' + JSON.stringify(relAbs.body))
const tooLargeAsset = join(htmlDir, 'large.js')
await writeFile(tooLargeAsset, Buffer.alloc(4 * 1024 * 1024 + 1))
const relLarge = await call({ action: 'read-related', args: { path: htmlRoot, relativePath: 'large.js', sessionId: 's1' } })
if (relLarge.body.ok) throw new Error('read-related must cap a single asset at 4 MB: ' + JSON.stringify(relLarge.body))

const pngPath = join(WORK, 'pixel.png')
await writeFile(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03]))
const rd2 = await call({ action: 'read', args: { path: pngPath } })
if (!rd2.body.ok || rd2.body.kind !== 'image' || rd2.body.mime !== 'image/png') throw new Error('read image fail: ' + JSON.stringify(rd2.body))
if (Buffer.from(rd2.body.data, 'base64').length !== 7) throw new Error('image base64 mismatch')

const binPath = join(WORK, 'blob.dat')
await writeFile(binPath, Buffer.concat([Buffer.alloc(100, 0x41), Buffer.from([0x00]), Buffer.alloc(10, 0x42)]))
const rd3 = await call({ action: 'read', args: { path: binPath } })
if (!rd3.body.ok || rd3.body.kind !== 'binary') throw new Error('binary sniff fail: ' + JSON.stringify(rd3.body))

const pdfPath = join(WORK, 'probe.pdf')
await writeFile(pdfPath, Buffer.from('%PDF-1.4\n1 0 obj\n<</Type/Catalog>>\nendobj\ntrailer\n<</Root 1 0 R>>\n%%EOF', 'latin1'))
const rdPdf = await call({ action: 'read', args: { path: pdfPath } })
if (!rdPdf.body.ok || rdPdf.body.kind !== 'pdf') throw new Error('pdf read must be kind=pdf: ' + JSON.stringify(rdPdf.body))
if (!String(rdPdf.body.data).startsWith('JVBER')) throw new Error('pdf base64 must round-trip')

const dlPath = join(WORK, 'dl.bin')
await writeFile(dlPath, Buffer.from([0x01, 0x02, 0x03, 0xff]))
const dl = await call({ action: 'download', args: { path: dlPath } })
if (!dl.body.ok || dl.body.name !== 'dl.bin' || !String(dl.body.url).includes('/api/dsh-soup/dl?t=')) {
  throw new Error('download ticket fail: ' + JSON.stringify(dl.body))
}
// 凭票据流式取回字节
const token = new URL(dl.body.url, 'http://local').searchParams.get('t')
const dlRes = (() => { const pt = new PassThrough(); const chunks = []
  pt.writeHead = (code, headers) => { pt.code = code; pt.headers = headers }
  pt.on('data', (c) => chunks.push(c)); pt.__chunks = chunks; return pt })()
dlRes.code = 0
dlCaptured({ url: '/api/dsh-soup/dl?t=' + token, on: () => {} }, dlRes)
await new Promise((r) => setTimeout(r, 30))
if (dlRes.code !== 200) throw new Error('dl status must 200, got ' + dlRes.code)
if (!dlRes.headers || dlRes.headers['content-length'] !== '4') throw new Error('content-length mismatch: ' + JSON.stringify(dlRes.headers))
if (Buffer.concat(dlRes.__chunks).toString('hex') !== '010203ff') throw new Error('streamed bytes mismatch')
if (!dlRes.headers['content-disposition'].includes("filename*=UTF-8''")) throw new Error('rfc5987 filename missing')
// 票据一次性：复用与伪造均 404
for (const t of [token, 'deadbeef']) {
  const rr = (() => { const pt = new PassThrough(); pt.writeHead = (c) => { pt.code = c }; pt.on = () => {}; return pt })()
  await dlCaptured({ url: '/api/dsh-soup/dl?t=' + t, on: () => {} }, rr)
  await new Promise((r) => setTimeout(r, 20))
  if (rr.code !== 404) throw new Error('ticket ' + (t === token ? 'reuse' : 'forge') + ' must 404, got ' + rr.code)
}
const dlDir = await call({ action: 'download', args: { path: join(WORK, 'subdir') } })
if (dlDir.body.ok) throw new Error('directory download must fail')
const dlOut = await call({ action: 'download', args: { path: secretPath } })
if (dlOut.body.ok || dlOut.code !== 403) throw new Error('out-of-root download must 403')

// 分块上传：首块冲突需确认覆盖，chunk>=2 追加
const cPath = join(WORK, 'chunked.bin')
await writeFile(cPath, 'stale-must-be-replaced')
const ck1 = await call({ action: 'upload', args: { dir: WORK, name: 'chunked.bin', data: Buffer.from('AAAA').toString('base64'), chunk: 1 } })
if (ck1.body.ok || !ck1.body.conflict) throw new Error('chunk1 should report stale file conflict')
const ck1Overwrite = await call({ action: 'upload', args: { dir: WORK, name: 'chunked.bin', data: Buffer.from('AAAA').toString('base64'), chunk: 1, overwrite: true } })
if (!ck1Overwrite.body.ok || (await readFile(cPath, 'utf8')) !== 'AAAA') throw new Error('confirmed chunk1 must overwrite stale file')
const ck2 = await call({ action: 'upload', args: { dir: WORK, name: 'chunked.bin', data: Buffer.from('BBBB').toString('base64'), chunk: 2 } })
if (!ck2.body.ok) throw new Error('chunk2 fail: ' + JSON.stringify(ck2.body))
if ((await readFile(cPath, 'utf8')) !== 'AAAABBBB') throw new Error('chunk2 must append')

const dirRead = await call({ action: 'read', args: { path: WORK } })
if (dirRead.body.ok) throw new Error('directory read should fail')

const txtStat = await stat(txtPath)
const wr1 = await call({ action: 'write', args: {
  path: txtPath,
  content: 'saved by editor',
  expectedMtime: txtStat.mtimeMs,
  expectedSize: txtStat.size,
} })
if (!wr1.body.ok) throw new Error('write should save editor content: ' + JSON.stringify(wr1.body))
if ((await readFile(txtPath, 'utf8')) !== 'saved by editor') throw new Error('write content mismatch')
const wrConflict = await call({ action: 'write', args: {
  path: txtPath,
  content: 'stale overwrite',
  expectedMtime: txtStat.mtimeMs,
  expectedSize: txtStat.size,
} })
if (wrConflict.body.ok || !wrConflict.body.conflict) throw new Error('stale write must report conflict')
if ((await readFile(txtPath, 'utf8')) !== 'saved by editor') throw new Error('conflicting write must preserve content')
const rd4 = await call({ action: 'read', args: { path: txtPath } })
if (!rd4.body.ok || rd4.body.content !== 'saved by editor') throw new Error('read after write must return saved content')

const missingRead = await call({ action: 'read', args: { path: join(WORK, 'nope.txt') } })
if (missingRead.body.ok) throw new Error('missing read should fail')

// ---- 空包滴漏护栏：等待期无文本的 keepalive delta 不能伪装成慢速流式 ----
const options4 = { sessionId: 's12' }
let releaseTrickle = null
const trickleGate = new Promise((r) => { releaseTrickle = r })
const trickledStream = (async function* () {
  yield { delta: { content: '一二三四五六七八九十' } } // 内容 burst（10 个 CJK 估算 token）
  for (let i = 0; i < 6; i++) {
    await sleep(300)
    yield { delta: {} } // 无文本空包：只刷新 chunk 时钟，不刷新内容时钟
    if (i === 2) await trickleGate
  }
})()
const wrapped4 = streamListener(options4, () => Promise.resolve(trickledStream))
const it4 = wrapped4[Symbol.asyncIterator]()
await it4.next() // 内容 burst
await it4.next(); await it4.next(); await it4.next() // 三个空包 ≈ 900ms
const trickleStatus = await call({ action: 'speed-status', args: { sessionId: 's12' } })
if (trickleStatus.body.phase !== 'waiting' || trickleStatus.body.tps !== 0) {
  throw new Error('empty-delta trickle must read waiting, got ' + JSON.stringify(trickleStatus.body))
}
releaseTrickle()
try { await it4.return() } catch {}

// ---- 分母稀释修复：内容脉冲后的静默期不得把速率摊薄成 0.x t/s ----
const options5 = { sessionId: 's13' }
let releaseBurst = null
const burstGate = new Promise((r) => { releaseBurst = r })
const burstStream = (async function* () {
  yield { delta: { content: 'hello world this is a steady burst of text tokens' } }
  await burstGate // 静默期挂起（< STALL_MS）
  yield { delta: { content: 'more' } }
})()
const wrapped5 = streamListener(options5, () => Promise.resolve(burstStream))
const it5 = wrapped5[Symbol.asyncIterator]()
await it5.next() // burst
await sleep(1200) // 静默 1.2s（超过 RATE_MIN_SPAN_MS，未到 STALL_MS）
const decayed = await call({ action: 'speed-status', args: { sessionId: 's13' } })
// 内容停顿 ≥500ms 后，任何低于真实生成下限的读数都判等待，而不是衰减的小数速率
if (decayed.body.phase !== 'waiting' || decayed.body.tps !== 0) {
  throw new Error('post-burst silence must read waiting, got ' + JSON.stringify(decayed.body))
}
releaseBurst()
try { await it5.return() } catch {}

// ---- markdown 内联图片路由：GET /api/dsh-soup/img ----
if (!imgCaptured) throw new Error('img route not registered')
function callImg(p, extraHeaders = {}) {
  const res = {
    writeHead: (c, h) => { res.code = c; res.headers = h },
    setHeader: (k, v) => { res.headers = Object.assign({}, res.headers, { [k]: v }) },
    end: (b) => { res.body = b },
  }
  imgCaptured({
    method: 'GET',
    url: '/api/dsh-soup/img?p=' + encodeURIComponent(p),
    headers: Object.assign({ host: GOOD_HEADERS.host }, extraHeaders),
  }, res)
  return new Promise((r) => setTimeout(() => r(res), 20))
}
const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
await writeFile(join(WORK, 'tiny.png'), pngBuf)
const imgOk = await callImg(join(WORK, 'tiny.png'))
if (imgOk.code !== 200) throw new Error('img expected 200, got ' + imgOk.code)
if (imgOk.headers['content-type'] !== 'image/png') throw new Error('img content-type: ' + imgOk.headers['content-type'])
if (!Buffer.isBuffer(imgOk.body) || !imgOk.body.equals(pngBuf)) throw new Error('img body mismatch, got ' + String(imgOk.body && imgOk.body.length))
const imgOut = await callImg(secretPath)
if (imgOut.code !== 403) throw new Error('img out-of-root must 403, got ' + imgOut.code)
const imgTxt = await callImg(join(WORK, 'bin.dat'))
if (imgTxt.code !== 415) throw new Error('img non-image must 415, got ' + imgTxt.code)
const imgCross = await callImg(join(WORK, 'tiny.png'), { 'sec-fetch-site': 'cross-site' })
if (imgCross.code !== 403) throw new Error('img cross-site must 403, got ' + imgCross.code)

// ---- mtime：自动刷新用的轻量变更探测 ----
const mProbe = join(WORK, 'probe.txt')
await writeFile(mProbe, 'v1', 'utf8')
const mt1 = await call({ action: 'mtime', args: { paths: [WORK, mProbe, secretPath] } })
if (!mt1.body.ok) throw new Error('mtime fail: ' + JSON.stringify(mt1.body))
const mWork = mt1.body.mtimes[WORK]
const mFile = mt1.body.mtimes[mProbe]
if (!mWork || !mWork.d) throw new Error('mtime dir must carry d flag: ' + JSON.stringify(mWork))
if (!mFile || typeof mFile.m !== 'number' || mFile.s !== 2) throw new Error('mtime file must carry m+s: ' + JSON.stringify(mFile))
if (mt1.body.mtimes[secretPath] !== null) throw new Error('mtime out-of-root must be null: ' + JSON.stringify(mt1.body.mtimes[secretPath]))
await new Promise((r) => setTimeout(r, 20))
await writeFile(mProbe, 'v2-longer', 'utf8')
const mt2 = await call({ action: 'mtime', args: { paths: [mProbe] } })
const mFile2 = mt2.body.mtimes[mProbe]
if (!mFile2 || (mFile2.m === mFile.m && mFile2.s === mFile.s)) throw new Error('mtime must change after write: ' + JSON.stringify(mFile2))
if (mFile2.s !== 9) throw new Error('mtime size must track content: ' + JSON.stringify(mFile2))
const mtMissing = await call({ action: 'mtime', args: { paths: [join(WORK, 'nope.txt')] } })
if (mtMissing.body.mtimes[join(WORK, 'nope.txt')] !== null) throw new Error('mtime missing file must be null')

await rm(WORK, { recursive: true, force: true })
await rm(OUT, { recursive: true, force: true })
console.log('SMOKE OK: root, sessionCwd, create, upload, move(no-shell), list, open, trash, guard, read/write(text/image/binary/dir-miss), write-conflict, speed idle/waiting/streaming-tps/done/stall, gate(origin/header/method), confine(out-of-root/traversal/symlink/session-base/cold-fallback), img(200/png-bytes/out-403/non-image-415/cross-site-403), mtime(dir-flag/size/out-null/changed/missing-null)')
