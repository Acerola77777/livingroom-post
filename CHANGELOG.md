# Changelog

## v0.1.1 (2026-12-05)

常驻守望可靠性与性能热修版本 —— 针对真机高密度运行中暴露的常驻漏投、长时间 `busy` 阻塞与防抖饥饿风险完成四项根治修复。

### 修复与优化
- **全量兜底扫描冷文件快路径（性能大幅提升）**：`processTargetBatch` 在全量兜底扫描（`candidateRelPaths === null`）时，对已入账（`state.seen`）且 `stat(size, mtimeMs)` 未变的冷文件直接秒过，不再对几十上百个历史文件逐个串行 `sleep(stabilityDelayMs)`，避免 `fallback_poll_seconds` 周期内长时间占据 `busy = true`；实时 `fs.watch` 批次仍完整执行稳定性与 `sha256` 校验。
- **常驻模式补齐防吞队列与不稳定重试**：修复 `runWatchForever` 忙时直接 `return` 静默丢弃新到批次的隐患，补齐 `queuedPaths` 与 `queuedFullScan` 补跑队列；并将启动或扫描瞬间遇到正在写入（`unstablePaths`）的文件自动回塞 `debouncer` 重试。
- **过滤作者自写自扰**：常驻 `watcher` 仅在目标成员中存在非作者收件人时才入队，避免作者保存自己的条子反复重置防抖计时器。
- **防滑动防抖饥饿与无阻塞兜底轮询**：为 `SlidingBatchDebouncer` 增加 `maxWaitMs` 硬上限（默认 `max(graceMs * 3, 25000)`）；移除 `fallbackTimer` 中 `debouncer.pending.size === 0` 的死锁门禁，改为透传 `excludeRelPaths` 仅跳过此刻正在宽限期倒计时的新文件，其他历史漏网文件不再被阻断。

### 测试
- 新增 3 条离线回归单测（`Test 15` 全量快路径、`Test 16` `maxWaitMs` 防防抖饥饿、`Test 17` 常驻模式忙时防吞与作者自写隔离），全部 **`17/17`** 全绿。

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
