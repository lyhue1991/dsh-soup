/**
 * Linux「移到废纸篓」原生实现 —— freedesktop.org Trash 规范 1.0。
 * 零外部命令依赖（不 spawn gio / trash-cli）：rename 进 Trash 目录 + 写 .trashinfo 元数据，
 * Server / 最小容器 / 桌面全场景可用，回收站可被 Nautilus 等文件管理器识别与还原。
 * 规范: https://specifications.freedesktop.org/trash-spec/trashspec-latest.html
 *
 * 上游（lib/index.js 的 confine()）已完成路径围栏，本模块不重复做围栏、不放宽检查。
 * 依赖注入（env/uid/home/statDev/rename）仅为单测模拟跨设备、失败回滚等场景。
 */
import fsp from 'node:fs/promises'
import path from 'node:path'

const describe = (error) => String((error && error.message) || error)

/** trashinfo 的 DeletionDate：本地时间 YYYY-MM-DDThh:mm:ss，无时区后缀 */
function deletionDate(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return now.getFullYear() + '-' + p(now.getMonth() + 1) + '-' + p(now.getDate()) +
    'T' + p(now.getHours()) + ':' + p(now.getMinutes()) + ':' + p(now.getSeconds())
}

/** Path 字段编码：RFC 2396 百分号编码，但保留 `/` */
const encodeTrashPath = (p) => encodeURIComponent(p).replace(/%2F/gi, '/')

export function createLinuxTrash({
  env = process.env,
  uid = typeof process.getuid === 'function' ? process.getuid() : 0,
  home = env.HOME,
  statDev = async (p) => (await fsp.stat(p)).dev,
  rename = fsp.rename,
} = {}) {
  /** 新建目录用 0700；recursive 对已存在目录不改权限 */
  const ensureTrashDirs = async (root) => {
    await fsp.mkdir(path.join(root, 'files'), { recursive: true, mode: 0o700 })
    await fsp.mkdir(path.join(root, 'info'), { recursive: true, mode: 0o700 })
    return root
  }

  const homeTrashDir = () => {
    const dataHome = env.XDG_DATA_HOME || (home ? path.join(home, '.local', 'share') : '')
    return dataHome ? path.join(dataHome, 'Trash') : ''
  }

  /** lstat 检查：符号链接一律视为不可用（防劫持），返回 stat 或 null */
  const lstatOrNull = async (p) => {
    try { return await fsp.lstat(p) } catch { return null }
  }

  /**
   * 求 target 所在文件系统的挂载点 topdir：从其目录逐级向上，
   * 直到某级目录的 dev 与其父目录 dev 不同。找不到返回 null。
   */
  async function findTopdir(target) {
    let dir = path.dirname(target)
    while (true) {
      const parent = path.dirname(dir)
      if (parent === dir) return null // 到达 fs 根仍未跨设备
      if ((await statDev(dir)) !== (await statDev(parent))) return dir
      dir = parent
    }
  }

  /**
   * topdir 回收站候选（规范 §"trash directories at the top directory of a volume"）：
   * a. $topdir/.Trash（真实目录、非符号链接、带 sticky 位）下的 $uid 子目录；
   * b. $topdir/.Trash-$uid。
   * 任何候选为符号链接均视为不可用。都不可用返回 null（回退 home trash）。
   */
  async function chooseTopdirTrash(topdir) {
    const shared = path.join(topdir, '.Trash')
    const sharedStat = await lstatOrNull(shared)
    if (sharedStat && sharedStat.isDirectory() && !sharedStat.isSymbolicLink() && (sharedStat.mode & 0o1000)) {
      const mine = path.join(shared, String(uid))
      const mineStat = await lstatOrNull(mine)
      // $uid 子目录为符号链接 → 候选 a 不可用（防劫持），继续尝试候选 b
      if (!mineStat || !mineStat.isSymbolicLink()) {
        try {
          if (!mineStat) await fsp.mkdir(mine, { mode: 0o700 })
          return await ensureTrashDirs(mine)
        } catch { /* 不可写等：继续尝试 b */ }
      }
    }
    const own = path.join(topdir, '.Trash-' + uid)
    const ownStat = await lstatOrNull(own)
    if (ownStat && ownStat.isSymbolicLink()) return null
    try {
      if (!ownStat) await fsp.mkdir(own, { mode: 0o700 })
      return await ensureTrashDirs(own)
    } catch { return null }
  }

  /**
   * 唯一名 + trashinfo 原子占名（wx 写入，EEXIST 试下一个：name、name.2、name.3…）。
   * trashinfo 先于移动写入，占名即 reservation；移动失败由调用方回滚。
   */
  async function reserve(trashRoot, base, recordedPath) {
    const infoDir = path.join(trashRoot, 'info')
    const filesDir = path.join(trashRoot, 'files')
    const content = '[Trash Info]\nPath=' + encodeTrashPath(recordedPath) + '\nDeletionDate=' + deletionDate() + '\n'
    for (let n = 1; n <= 10000; n++) {
      const name = n === 1 ? base : base + '.' + n
      const infoPath = path.join(infoDir, name + '.trashinfo')
      const dest = path.join(filesDir, name)
      // files 侧已有同名孤儿条目时同样跳过，避免 rename 覆盖
      if (await lstatOrNull(dest)) continue
      try {
        await fsp.writeFile(infoPath, content, { flag: 'wx' })
        return { name, dest, infoPath }
      } catch (error) {
        if (error && error.code === 'EEXIST') continue
        throw error
      }
    }
    throw new Error('废纸篓同名条目过多，无法分配唯一名')
  }

  return async function trashPath(target) {
    try {
      if (!target) return { ok: false, error: '缺少路径' }
      // 不跟随符号链接：链接本身按普通条目回收，不动其目标
      try { await fsp.lstat(target) } catch (error) {
        if (error && error.code === 'ENOENT') return { ok: false, error: '路径不存在: ' + target }
        throw error
      }

      const homeTrash = homeTrashDir()
      if (!homeTrash) return { ok: false, error: '无法确定废纸篓位置：HOME 未设置', hint: '请设置 HOME 或 XDG_DATA_HOME 环境变量' }
      await ensureTrashDirs(homeTrash)

      // 选回收站：同设备 → home trash（绝对路径）；跨设备 → topdir trash（相对路径），
      // topdir 不可用则回退 home trash 并强制「复制 + 删除」。
      let trashRoot = homeTrash
      let recordedPath = target
      let forceCopy = false
      const sameDev = (await statDev(target)) === (await statDev(homeTrash))
      if (!sameDev) {
        let topdirTrash = null
        try {
          const topdir = await findTopdir(target)
          if (topdir) {
            topdirTrash = await chooseTopdirTrash(topdir)
            if (topdirTrash) recordedPath = path.relative(topdir, target)
          }
        } catch { topdirTrash = null /* 探测失败：回退 home trash */ }
        if (topdirTrash) trashRoot = topdirTrash
        else forceCopy = true
      }

      const { dest, infoPath } = await reserve(trashRoot, path.basename(target), recordedPath)

      // 移动：同设备 rename；EXDEV 或已判定跨设备回退 → 复制 + 删除
      if (!forceCopy) {
        try {
          await rename(target, dest)
          return { ok: true }
        } catch (error) {
          if (!error || error.code !== 'EXDEV') {
            await fsp.rm(infoPath, { force: true }).catch(() => {})
            return { ok: false, error: '移入废纸篓失败: ' + describe(error) }
          }
          // EXDEV：继续走复制 + 删除
        }
      }
      try {
        await fsp.cp(target, dest, { recursive: true, verbatimSymlinks: true, errorOnExist: true })
      } catch (error) {
        await fsp.rm(dest, { recursive: true, force: true }).catch(() => {})
        await fsp.rm(infoPath, { force: true }).catch(() => {})
        return { ok: false, error: '跨设备移入废纸篓失败: ' + describe(error) }
      }
      try {
        await fsp.rm(target, { recursive: true, force: true })
      } catch (error) {
        return { ok: false, error: '已移入废纸篓，但原路径删除失败（原路径仍有残留）: ' + describe(error) }
      }
      return { ok: true }
    } catch (error) {
      return { ok: false, error: describe(error) }
    }
  }
}