# Changelog

## v0.1.0 (2026-12-03)

首个公开发布版本 —— 已在 **Windows + Node.js 20+ + 双端（AGY / DSH）** 环境完成离线单测与真机双向闭环验收。

### 新增
- **零外部依赖核心引擎**：内置 `.ini` 解析器、脚本目录锚定与强制同目录 `livingroom-post.ini` 校验（方案 A：默认盯脚本目录，可选相对 `scriptDir` 覆盖 `room_dir`，彻底不受 `cwd` 影响）。
- **按收件成员隔离的持久化账本**：`.post-state/state-<id>.json` 固定落在 `scriptDir/.post-state/`，支持 `baseline_on_start = true` 首次建基线不刷屏、`room_dir` 变更安全重建、以及投递失败零丢信保护。
- **8 秒滑动宽限期 + 同批合并**：每次文件变动重置倒计时并二次核验非空稳定，避开半截写入，并将连续落盘的多份条子合并为 1 条通知。
- **规范顶部信封头（仅扫前 20 行）与写信模板**：支持 `> 状态：需要看` / `> 状态：仅归档` / `> 状态：紧急`（兼容 Markdown 粗体与 `urgent-` 文件名前缀），并提供独立 `NOTE_TEMPLATE.md` 及含正反例的写信模板。
- **静默期 / 一键暂停 / 熔断限流**：支持跨午夜静默期、客厅放置 `PAUSE_WATCHER` 暂停、小时/日上限熔断，以及恢复后自带「文件名 + 时间」清单补报（`backlog_report = filenames | count`）。
- **双向正门适配器与扩展口**：
  - `DSH`：同目录 `.tmp + rename` 无锁原子写入 `dsh_companion_dir/state/pending.json`（严格按 `ts / text / sessionId` 字段）；
  - `AGY`：`watch-once --for <id>` 一次性守望模式（含断线重挂补扫），经真机实测验证搭配 `IsDaemon: true` 既不卡聊天输入框、退出码 `0` 又可自动高优先级唤醒主窗；
  - `createAdapterRegistry`：预留自定义客户端扩展接口。
- **完整隔离离线测试**：`14/14` 测试全绿（纯 `os.tmpdir()` 隔离，含真实 `fs.watch` 与 CLI 子进程跨 `cwd` 实测）。
