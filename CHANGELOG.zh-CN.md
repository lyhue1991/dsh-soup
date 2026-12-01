# 更新日志

## 0.8.0

- **fix(host)：Linux「移到废纸篓」原生实现。** 不再依赖外部命令 `gio` / `trash-cli`
  （Ubuntu Server / 最小容器镜像不预装两者，此前该功能必然失败）。改为纯 Node 内置模块实现
  [freedesktop.org Trash 规范 1.0](https://specifications.freedesktop.org/trash-spec/trashspec-latest.html)
  （新增 `lib/host/trash.js`）：
  - home 回收站位于 `$XDG_DATA_HOME/Trash`（未设则 `~/.local/share/Trash`），目录权限 `0700`；
  - 跨设备目标优先用挂载根 `$topdir/.Trash/$uid`（真实目录 + sticky 位）或
    `$topdir/.Trash-$uid`；符号链接回收站目录一律拒绝（防劫持）；
    topdir 不可用时回退 home 回收站，走「复制 + 删除」；
  - 符合规范的 `.trashinfo`（`Path` 百分号编码、本地时间 `DeletionDate`），
    `wx` 原子占名（`name`、`name.2`…），移动失败回滚 trashinfo——
    回收站内容可被桌面文件管理器（Nautilus 等）正常识别与还原；
  - 符号链接按链接本身回收，绝不动其目标文件。
- 删除误导性提示「请安装 gio（glib2）或 trash-cli」（`glib2` 为 Arch/Fedora 包名，
  Debian/Ubuntu 的正确包名是 `libglib2.0-bin`）。
- Windows（PowerShell COM）与 macOS（osascript Finder）分支行为不变。
- 路径围栏（`confine`）不变；新增 `test/trash.spec.mjs` 覆盖同设备/跨设备、同名冲突、
  特殊字符、符号链接、失败回滚、HOME 缺失等场景。