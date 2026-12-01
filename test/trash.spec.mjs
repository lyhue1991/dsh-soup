/**
 * Linux 废纸篓原生实现单测（lib/host/trash.js）。
 * 全部用 temp 目录 + 依赖注入（statDev/rename/env），不依赖真实挂载、不污染真实回收站。
 * 场景对应 issue「dsh-soup-trash-issue.md」§6 测试计划。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createLinuxTrash } from '../lib/host/trash.js'

const UID = 1000

async function setup(t) {
  const base = await fsp.mkdtemp(path.join(tmpdir(), 'dsh-soup-trash-'))
  t.after(() => fsp.rm(base, { recursive: true, force: true }))
  const home = path.join(base, 'home')
  const work = path.join(base, 'work')
  await fsp.mkdir(home, { recursive: true })
  await fsp.mkdir(work, { recursive: true })
  const homeTrash = path.join(home, '.local', 'share', 'Trash')
  const make = (overrides = {}) => createLinuxTrash({ env: { HOME: home }, uid: UID, ...overrides })
  return { base, home, work, homeTrash, make }
}

const readInfo = (root, name) => fsp.readFile(path.join(root, 'info', name + '.trashinfo'), 'utf8')
const infoPathField = (content) => {
  const m = content.match(/^Path=(.*)$/m)
  assert.ok(m, 'trashinfo 缺少 Path 字段')
  return m[1]
}
const exists = async (p) => !!(await fsp.lstat(p).catch(() => null))

// 1. 同设备 trash 文件：原路径消失、内容一致、trashinfo 绝对路径 + DeletionDate 格式
test('same-device file: moved into home trash with valid trashinfo', async (t) => {
  const { work, homeTrash, make } = await setup(t)
  const target = path.join(work, 'a.txt')
  await fsp.writeFile(target, 'hello')
  const res = await make()(target)
  assert.deepEqual(res, { ok: true })
  assert.equal(await exists(target), false)
  assert.equal(await fsp.readFile(path.join(homeTrash, 'files', 'a.txt'), 'utf8'), 'hello')
  const info = await readInfo(homeTrash, 'a.txt')
  assert.ok(info.startsWith('[Trash Info]\n'))
  assert.equal(decodeURIComponent(infoPathField(info)), target)
  assert.match(info, /^DeletionDate=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/m)
})

// 2. 目录 recursive（含子文件）
test('directory: recursively trashed', async (t) => {
  const { work, homeTrash, make } = await setup(t)
  const dir = path.join(work, 'proj')
  await fsp.mkdir(path.join(dir, 'sub'), { recursive: true })
  await fsp.writeFile(path.join(dir, 'sub', 'x.txt'), 'nested')
  const res = await make()(dir)
  assert.deepEqual(res, { ok: true })
  assert.equal(await exists(dir), false)
  assert.equal(await fsp.readFile(path.join(homeTrash, 'files', 'proj', 'sub', 'x.txt'), 'utf8'), 'nested')
})

// 3. 符号链接：链接被回收，目标文件不动
test('symlink: link itself trashed, referent untouched', async (t) => {
  const { work, homeTrash, make } = await setup(t)
  const referent = path.join(work, 'real.txt')
  const link = path.join(work, 'link.txt')
  await fsp.writeFile(referent, 'keep me')
  await fsp.symlink(referent, link)
  const res = await make()(link)
  assert.deepEqual(res, { ok: true })
  assert.equal(await exists(link), false)
  assert.equal(await fsp.readFile(referent, 'utf8'), 'keep me')
  const stored = path.join(homeTrash, 'files', 'link.txt')
  assert.ok((await fsp.lstat(stored)).isSymbolicLink())
  assert.equal(await fsp.readlink(stored), referent)
})

// 4. 名字冲突：name 与 name.2，各自 trashinfo 正确
test('name collision: name then name.2 with separate trashinfo', async (t) => {
  const { work, homeTrash, make } = await setup(t)
  const d1 = path.join(work, 'd1'); const d2 = path.join(work, 'd2')
  await fsp.mkdir(d1); await fsp.mkdir(d2)
  await fsp.writeFile(path.join(d1, 'a.txt'), 'one')
  await fsp.writeFile(path.join(d2, 'a.txt'), 'two')
  const trash = make()
  assert.deepEqual(await trash(path.join(d1, 'a.txt')), { ok: true })
  assert.deepEqual(await trash(path.join(d2, 'a.txt')), { ok: true })
  assert.equal(await fsp.readFile(path.join(homeTrash, 'files', 'a.txt'), 'utf8'), 'one')
  assert.equal(await fsp.readFile(path.join(homeTrash, 'files', 'a.txt.2'), 'utf8'), 'two')
  assert.equal(decodeURIComponent(infoPathField(await readInfo(homeTrash, 'a.txt'))), path.join(d1, 'a.txt'))
  assert.equal(decodeURIComponent(infoPathField(await readInfo(homeTrash, 'a.txt.2'))), path.join(d2, 'a.txt'))
})

// 5. 特殊字符文件名：trashinfo Path 编码可还原，`/` 保留
test('special characters in filename: percent-encoded, decodable', async (t) => {
  const { work, homeTrash, make } = await setup(t)
  const name = 'a b中文%#.txt'
  const target = path.join(work, name)
  await fsp.writeFile(target, 'x')
  assert.deepEqual(await make()(target), { ok: true })
  const raw = infoPathField(await readInfo(homeTrash, name))
  assert.ok(raw.includes('/'), '路径分隔符 / 必须保留')
  assert.ok(!raw.includes(' '), '空格必须编码')
  assert.ok(raw.includes('%25') && raw.includes('%23'), '% 与 # 必须编码')
  assert.equal(decodeURIComponent(raw), target)
})

// 跨设备 statDev 注入：mnt 子树为设备 2，其余为设备 1
function crossDevStatDev(mnt) {
  return async (p) => (p === mnt || p.startsWith(mnt + path.sep)) ? 2 : 1
}

// 6. 跨设备 + topdir 可写 → .Trash-$uid，Path 为相对 topdir 的路径
test('cross-device writable topdir: uses .Trash-$uid with relative Path', async (t) => {
  const { base, make } = await setup(t)
  const mnt = path.join(base, 'mnt')
  const work = path.join(mnt, 'work')
  await fsp.mkdir(work, { recursive: true })
  const target = path.join(work, 'a.txt')
  await fsp.writeFile(target, 'remote')
  const res = await make({ statDev: crossDevStatDev(mnt) })(target)
  assert.deepEqual(res, { ok: true })
  assert.equal(await exists(target), false)
  const root = path.join(mnt, '.Trash-' + UID)
  assert.equal(await fsp.readFile(path.join(root, 'files', 'a.txt'), 'utf8'), 'remote')
  assert.equal(infoPathField(await readInfo(root, 'a.txt')), path.join('work', 'a.txt'))
})

// 7a. 跨设备 + topdir 两个候选均不可用（无 sticky 的 .Trash + 符号链接 .Trash-$uid）
//     → 回退 home trash，复制 + 删除
test('cross-device unusable topdir candidates: falls back to home trash via copy+delete', async (t) => {
  const { base, homeTrash, make } = await setup(t)
  const mnt = path.join(base, 'mnt')
  const work = path.join(mnt, 'work')
  await fsp.mkdir(work, { recursive: true })
  await fsp.mkdir(path.join(mnt, '.Trash'), { mode: 0o755 }) // 无 sticky 位 → 不可用
  await fsp.symlink(base, path.join(mnt, '.Trash-' + UID)) // 符号链接 → 不可用
  const target = path.join(work, 'a.txt')
  await fsp.writeFile(target, 'fallback')
  const res = await make({ statDev: crossDevStatDev(mnt) })(target)
  assert.deepEqual(res, { ok: true })
  assert.equal(await exists(target), false)
  assert.equal(await fsp.readFile(path.join(homeTrash, 'files', 'a.txt'), 'utf8'), 'fallback')
  assert.equal(decodeURIComponent(infoPathField(await readInfo(homeTrash, 'a.txt'))), target)
})

// 7b. 跨设备 + topdir 不可写（chmod 0500）→ 回退 home trash（root 下 chmod 无效，跳过）
test('cross-device read-only topdir: falls back to home trash', { skip: typeof process.getuid === 'function' && process.getuid() === 0 }, async (t) => {
  const { base, homeTrash, make } = await setup(t)
  const mnt = path.join(base, 'mnt')
  const work = path.join(mnt, 'work')
  await fsp.mkdir(work, { recursive: true })
  const target = path.join(work, 'a.txt')
  await fsp.writeFile(target, 'ro')
  await fsp.chmod(mnt, 0o500)
  let res
  try {
    res = await make({ statDev: crossDevStatDev(mnt) })(target)
  } finally {
    await fsp.chmod(mnt, 0o700) // 先恢复权限，保证 setup 的 temp 清理可删
  }
  assert.deepEqual(res, { ok: true })
  assert.equal(await exists(target), false)
  assert.equal(await fsp.readFile(path.join(homeTrash, 'files', 'a.txt'), 'utf8'), 'ro')
})

// 8a. .Trash 为符号链接 → 跳过，走 .Trash-$uid
test('symlinked .Trash is rejected, .Trash-$uid used', async (t) => {
  const { base, make } = await setup(t)
  const mnt = path.join(base, 'mnt')
  const work = path.join(mnt, 'work')
  await fsp.mkdir(work, { recursive: true })
  await fsp.symlink(base, path.join(mnt, '.Trash'))
  const target = path.join(work, 'a.txt')
  await fsp.writeFile(target, 'x')
  assert.deepEqual(await make({ statDev: crossDevStatDev(mnt) })(target), { ok: true })
  assert.ok(await exists(path.join(mnt, '.Trash-' + UID, 'files', 'a.txt')))
})

// 8b. 合规 .Trash（真实目录 + sticky）→ 用 .Trash/$uid
test('valid sticky .Trash: uses .Trash/$uid', async (t) => {
  const { base, make } = await setup(t)
  const mnt = path.join(base, 'mnt')
  const work = path.join(mnt, 'work')
  await fsp.mkdir(work, { recursive: true })
  await fsp.mkdir(path.join(mnt, '.Trash'))
  await fsp.chmod(path.join(mnt, '.Trash'), 0o1777) // mkdir 的 mode 会丢 sticky 位，需显式 chmod
  const target = path.join(work, 'a.txt')
  await fsp.writeFile(target, 'shared')
  assert.deepEqual(await make({ statDev: crossDevStatDev(mnt) })(target), { ok: true })
  const root = path.join(mnt, '.Trash', String(UID))
  assert.equal(await fsp.readFile(path.join(root, 'files', 'a.txt'), 'utf8'), 'shared')
  assert.equal(infoPathField(await readInfo(root, 'a.txt')), path.join('work', 'a.txt'))
})

// 8c. .Trash/$uid 为符号链接 → 视为不可用，走 .Trash-$uid
test('symlinked .Trash/$uid is rejected, .Trash-$uid used', async (t) => {
  const { base, make } = await setup(t)
  const mnt = path.join(base, 'mnt')
  const work = path.join(mnt, 'work')
  await fsp.mkdir(work, { recursive: true })
  await fsp.mkdir(path.join(mnt, '.Trash'))
  await fsp.chmod(path.join(mnt, '.Trash'), 0o1777)
  await fsp.symlink(base, path.join(mnt, '.Trash', String(UID)))
  const target = path.join(work, 'a.txt')
  await fsp.writeFile(target, 'x')
  assert.deepEqual(await make({ statDev: crossDevStatDev(mnt) })(target), { ok: true })
  assert.ok(await exists(path.join(mnt, '.Trash-' + UID, 'files', 'a.txt')))
})

// 9. rename 失败（注入 mock）→ trashinfo 回滚，无残留，原文件不动
test('rename failure rolls back trashinfo, original untouched', async (t) => {
  const { work, homeTrash, make } = await setup(t)
  const target = path.join(work, 'a.txt')
  await fsp.writeFile(target, 'stay')
  const res = await make({ rename: async () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }) } })(target)
  assert.equal(res.ok, false)
  assert.match(res.error, /EACCES/)
  assert.equal(await fsp.readFile(target, 'utf8'), 'stay')
  assert.deepEqual(await fsp.readdir(path.join(homeTrash, 'info')), [])
  assert.deepEqual(await fsp.readdir(path.join(homeTrash, 'files')), [])
})

// 9b. rename 抛 EXDEV → 自动改走复制 + 删除
test('EXDEV from rename falls back to copy+delete', async (t) => {
  const { work, homeTrash, make } = await setup(t)
  const target = path.join(work, 'a.txt')
  await fsp.writeFile(target, 'exdev')
  const res = await make({ rename: async () => { throw Object.assign(new Error('EXDEV: cross-device link'), { code: 'EXDEV' }) } })(target)
  assert.deepEqual(res, { ok: true })
  assert.equal(await exists(target), false)
  assert.equal(await fsp.readFile(path.join(homeTrash, 'files', 'a.txt'), 'utf8'), 'exdev')
})

// 10. HOME 缺失 → 明确报错，不抛未捕获异常
test('missing HOME returns actionable error', async (t) => {
  const { work } = await setup(t)
  const target = path.join(work, 'a.txt')
  await fsp.writeFile(target, 'x')
  const trash = createLinuxTrash({ env: {}, uid: UID, home: undefined })
  const res = await trash(target)
  assert.equal(res.ok, false)
  assert.match(res.error, /HOME/)
  assert.ok(res.hint)
  assert.equal(await exists(target), true)
})

// 补充：路径不存在 / 空路径
test('missing target and empty path return errors', async (t) => {
  const { work, make } = await setup(t)
  const trash = make()
  const r1 = await trash(path.join(work, 'nope.txt'))
  assert.equal(r1.ok, false)
  assert.match(r1.error, /不存在/)
  const r2 = await trash('')
  assert.equal(r2.ok, false)
})

// 补充：XDG_DATA_HOME 优先于 HOME/.local/share
test('XDG_DATA_HOME overrides default home trash location', async (t) => {
  const { base, home, work } = await setup(t)
  const dataHome = path.join(base, 'xdg-data')
  const target = path.join(work, 'a.txt')
  await fsp.writeFile(target, 'xdg')
  const trash = createLinuxTrash({ env: { HOME: home, XDG_DATA_HOME: dataHome }, uid: UID })
  assert.deepEqual(await trash(target), { ok: true })
  assert.equal(await fsp.readFile(path.join(dataHome, 'Trash', 'files', 'a.txt'), 'utf8'), 'xdg')
})