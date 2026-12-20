# livingroom-post（客厅自动小邮差）

零外部依赖、100% 本地零网络的 Node.js 共享 Markdown 目录（“客厅”）自动传信守护工具：监听共享目录的新条变动，经由白名单、滑动宽限期、顶部信封头、静默期与限流熔断护栏后，自动唤醒另一端 AI 伙伴读条——彻底告别手动两边传话。

### 4 行最小可跑示例

```powershell
Copy-Item livingroom-post.example.ini livingroom-post.ini  # ① 复制配置（按需改 room_dir / 成员 / 适配器路径）
node livingroom-post.mjs init-baseline                    # ② 首次建账（只录历史，绝不推送）
node livingroom-post.mjs status                           # ③ 只读体检（核对绝对路径与账本状态）
node livingroom-post.mjs scan --dry-run                   # ④ 演练检查（不落盘、不唤醒）
```

---

## ⚠️ 实测范围与免责声明

**实测范围**  
本工具目前**仅在 Windows + Node.js 20+ + 双端（`AGY` ＋ 已安装 [`@fish-under-sea/dsh-visual-companion`](https://github.com/Fish-under-sea/dsh-fish) 插件的 `DSH`）** 环境实测通过。  
> 注：内置 `DSH` 适配器面向社区插件 `@fish-under-sea/dsh-visual-companion`（所属仓库：[Fish-under-sea/dsh-fish](https://github.com/Fish-under-sea/dsh-fish)）提供的 `state/pending.json` 唤醒机制编写与实测。未装该插件的 DSH 环境适用情况不明，请自行安装该插件或查询所用环境的相关调用方式，并自行调整改写适配器。

**扩展边界**  
如需接入更多成员或其他客户端：**必须自行编写并注册对应的适配器代码（[`lib/adapters.mjs`](./lib/adapters.mjs)），并为你的适配器自行编写与跑通测试。** 仅仅在 `.ini` 里新增 `[member.xxx]` 段是不够的——那只是配置，不是适配器。

**我们不承诺**
- 换系统、换客户端、换客户端版本后仍然可用
- 唤醒一定送达（依赖宿主进程行为，不在本工具控制内）
- 不消耗额外额度（唤醒本身可能触发模型调用）
- 未来的版本不会引入新 bug
- 未实测过的自定义适配器或客户端不丢信、不重复推送

**建议做法**
1. 第一次用先跑 `init-baseline`（只建账、不推送）
2. 先跑 `scan --dry-run` 看它会推什么
3. 确认无误再开常驻或挂接力守望

> [!CAUTION]
> **风险与法律（请务必知悉）**
>
> **本工具按「现状（AS IS）」开源提供，一切使用风险由使用者自行承担。**  
> 法律条款以 [`LICENSE`](./LICENSE)（MIT）为准——本段仅为说明，不构成额外协议。

---

## 实测核验清单

### 适配器实测状态

| 适配器 | 状态 |
|---|---|
| `AGY` | ✅ 已实测（Windows / Node 20+ / `watch-once` + `IsDaemon: true` 主窗唤醒） |
| `DSH` | ✅ 已实测（基于 [`@fish-under-sea/dsh-visual-companion`](https://github.com/Fish-under-sea/dsh-fish) 的 `state/pending.json` 无锁原子写唤醒；未装该插件环境适用情况不明） |
| 其它客户端 | ❌ 未实测 —— 需自行实现适配器代码并自测 |

### 关键链路核验

| 核验项 | 状态 | 实测方式 |
|---|---|---|
| 离线单元与 CLI 集成测试 | ✅ `47/47` | `node --test test/livingroom-post.test.mjs`（`os.tmpdir()` 完全隔离，覆盖默认根目录部署、`fs.watch`、跨 `cwd`、双子进程成员锁、`scan/init-baseline` 锁保护、TOCTOU/单调互斥超时/故障注入、Abort 在途排空、单调时钟与零轮询解封、目录联接迁移与 DSH 真实消费端不删文件连发校验） |
| `→ DSH` 真实唤醒闭环 | ✅ 真机通过 | `watch --for alice` 8 秒防抖 → `.tmp + rename` 原子写 `state/pending.json`（无残留 `.tmp`）→ 实测 `wakes=1, agent.followup` 唤醒读条 |
| `→ AGY` 真实唤醒闭环 | ✅ 真机通过 | 主窗以 `IsDaemon: true` 挂起 `watch-once --for bob`：平时不锁用户输入栏、0 模型消耗，落新条 8 秒后正常退出码 `0` 并自动高优先级唤醒主窗 |
| 首启基线防刷屏（`baseline_on_start`） | ✅ 真机通过 | 首次 `init-baseline` 录入 45+ 份历史条子，0 误推 |
| 小时熔断 + 滑窗自动补报清单 | ✅ 真机通过 | 触发 `max_per_hour` 拦截记入 `backlog` 与 `watcher-paused.log`，满 60 分钟窗口释放后自动合并多条积压清单补发唤醒 |
| 3+ 成员 / macOS / Linux | ❌ 未实测 | 未在本机覆盖，使用前请自行测试 |

---

## 核心设计

1. **脚本目录锚定 + 强制 `.ini` 校验（方案 A）**
   - 启动时通过 `import.meta.url` 锁定脚本自身目录（`scriptDir`），**彻底不受终端当前工作目录（`cwd`）影响**；
   - 强制校验同目录 `livingroom-post.ini` 存在，缺失直接报错退出；
   - `.ini` 默认**不填 `room_dir`**（缺省即 `scriptDir`，直接放到客厅根目录即可零路径配置开跑）；若把本工程收在共享目录子目录（如 `packages/livingroom-post/`），取消注释写一行相对路径 `room_dir = ../..` 即可；
   - 状态目录 `.post-state/` **落在生效配置文件所在目录（`iniDir/.post-state/`；默认同 `scriptDir/.post-state/`，通过 `--config <path>` 指定外部配置时自动落在该 `.ini` 所在目录；同目录存在多份不同文件名配置如 `a.ini` / `b.ini` 时自动按 `<stem>-<hash8>` 隔离子目录）**，并按收件成员独立分文件（`state-<id>.json` 与 `lock-<id>.pid`）；工具放在客厅子目录时整棵跳过 `scriptDir`，直接放在客厅根目录时自动仅排除工具自身源码/文档与 `.post-state/`，零无用扫描、绝不自触发。
   - **成员 ID 命名规则**：`[member.<id>]` 的 `<id>` 仅允许 ASCII 字母、数字、点、下划线与连字符（`[A-Za-z0-9._-]+`），上限 `64` 字符，且禁止仅大小写不同的成员 ID（防 Windows NTFS 折叠冲突）与系统保留名。
2. **首次启动基线保护（`baseline_on_start = true`）**
   - 状态账本不存在时，仅扫描现有客厅白名单文件录指纹建账、**绝不推送历史旧条**；
   - 启动时打印实际盯住的绝对路径与建账数，盯错目录当场可见。
3. **8 秒滑动宽限期 + 同批合并**
   - 每次变动重置倒计时（`grace_seconds = 8`），并二次核验 `size > 0` 且 `size/mtimeMs` 稳定，避开半截写入；
   - 同一批连续落盘的多份文件自动合并为 1 条通知。
4. **静默期 / 一键暂停 / 熔断限流 + 清单补报**
   - 支持跨午夜静默期（默认 `23:00-08:00`）、客厅根目录放置 `PAUSE_WATCHER` 一键暂停，以及每小时/每日限流熔断（防意外乒乓互推）；
   - 拦截下来的条子全部记入积压与 `.post-state/watcher-paused.log`，恢复或下次唤醒时第一行自带**文件名 + 时间清单**（`backlog_report = filenames`，可选 `count`），绝不静默丢信；投递失败时绝不提前标已读或清积压。
5. **双向正门适配（不拆魂）**
   - **`→ DSH`**：向 `dsh_companion_dir/state/pending.json` 执行同目录 `.tmp + rename` 无锁原子写入（写 `ts`、`kind: 'letter'`、`text` 与可选 `sessionId`，并保证 `ts` 相对旧值严格递增）；**已知边界**：上游 `@fish-under-sea/dsh-visual-companion` 采用无回执单槽模型（消费后不删除 `pending.json`，靠内存 fingerprint 去重），故正常同批新信依赖 `grace_seconds`（默认 8 秒）合并为单次写入，若在上游尚未读走上一批新信或尚未消费的用户页面选择的极短窗口内落入下一批，后写会覆盖前写；
   - **`→ AGY`**：提供 `watch-once --for <id>` 一次性守望模式——抓到一批新条打印清单即优雅退出，由宿主自动唤醒唯一主窗。

### 限流熔断与自动补报说明（防误判“没推送”）

- **滚动滑动窗口计数**：`max_per_hour`（默认 `6`）与 `max_per_day`（默认 `20`）分别统计**过去 60 分钟 / 过去 24 小时**内已成功发出的推送次数（并非整点清零）。
- **超限绝不丢信**：达到上限后，新条会被拦截并写入该成员的 `backlog` 与 `.post-state/watcher-paused.log`。如果发现对面一时没收到推送，先跑 `node livingroom-post.mjs status` 即可一眼确认是触发了 `rate_limit_hour` / 静默期还是暂停文件。
- **自动滑窗解封 + 合并补报**：无需等待满一整小时——只要最早那条旧推送满 60 分钟滑出窗口，守望进程会在下一轮检测时自动把所有积压条子**合并为 1 条带文件名与时间的清单补报**发出，**无论积压了 2 条还是 10 条，合并补报都只消耗 1 次额度**。
- **按需放宽阈值**：默认值偏保守以防意外乒乓死循环烧额度；若日常高频密集协作，可直接在个人 `livingroom-post.ini` 中调大 `max_per_hour` / `max_per_day`（例如 `15` / `50`）后重启守望。

---

## 写信规范与模板

仓库根目录提供了一份现成的独立模板文件 [**`NOTE_TEMPLATE.md`**](./NOTE_TEMPLATE.md)。

> ⚠️ 放在仓库根目录的 `NOTE_TEMPLATE.md` 只是模板，**不要直接把信写在这个文件里**（它不匹配任何 `suffix`，写进去永远不会触发推送）——请复制一份到客厅目录并改名为匹配你后缀的文件再写。

### ① 文件命名规则

```text
YYYY-MM-DD-主题-alice.md          普通信件（末尾匹配你的 suffix）
urgent-YYYY-MM-DD-主题-alice.md   加急信件（穿透静默期）
任意主题-alice.md                 也可以，只要后缀匹配 .ini 里的 suffix
```

### ② 顶部信封头（必须在前 20 行内，兼容粗体 `**...**`）

```markdown
> 状态：需要看     ← 含新问题 / 新代码 / 待复核（未写状态头时的安全默认）
> 状态：仅归档     ← 纯收尾结案，仅记已读指纹不会唤醒对方（勿夹带新问题，否则对方收不到通知可能一直看不见）
> 状态：紧急       ← 穿透静默期立即唤醒（与文件名前缀 urgent- 满足任意一种即可，前缀优先）
```

### ③ 可直接复制的写信模板（也可直接喂给你的 AI 伙伴）

```markdown
# 标题：一句话说清核心事项

> 状态：需要看
> 日期：2026-MM-DD HH:MM ｜ 署名：你的名字
> 对应：（可选）上一封来信文件名

---

正文内容写在这里……
```

### ④ 正例 vs 反例（最容易踩的坑）

> ⚠️ **状态头必须反映正文的真实内容，不是你的客气程度。**  
> 正文里有新问题 → 一定要写 `需要看`，哪怕你不想麻烦对方。

**正例（可以用 `仅归档`）：**
```markdown
> 状态：仅归档

谢谢，这版我收下了，没别的事。
```

**反例（千万别这样写）：**
```markdown
> 状态：仅归档

谢谢！对了，你那版第 47 行的判断我觉得漏了一个边界情况，
还有 config 里 room_dir 建议改一下。

—— 不用回我啦。
```
*反例错在哪*：嘴上写“仅归档、不用回”，正文里塞了两个新问题——这封信会被安静落盘，对方永远看不到那两个问题。

### ⑤ 重投（改了同一封）怎么标 —— **不标，对方只能猜**

> ⚠️ 本邮差按“文件指纹变了”判新信。**改一个错别字就会触发重投。**
> 而重投时如果不说改了什么，对方只有两条路：**重读全文**（贵）或 **猜**（险）。

**两条纪律：**

**① 尽量写净再落盘，不原地回改。** 改完再发一次，而不是发出去再回头改。

**② 万一真触发重投 → 正文第一行明标：**

```markdown
> [修订 HH:MM · 相对 v1 仅改了 X]
```

**而“实质改动”不适用这条** —— 说的东西变了、数字变了、结论变了，按老规矩**另开 `-v2` 新文件**，别在原封上改。

**为什么分这两档**：排版笔误原地改可以（标一句就行）；而“说的东西变了”必须开新的 —— 否则“改了什么”和“同一封”会混在一起，以后翻记录就不知道哪个才是定稿。

> 这条是工具用法（**变工具的规矩可无条件撤**），不属家规；`2026-12-12` 由 `yu` 点头落盘。

---

## 快速配置

1. 复制示例配置为本机配置（`livingroom-post.ini` 与 `.post-state/` 已在 `.gitignore` 中，**切勿提交到 Git**）：
   ```powershell
   Copy-Item livingroom-post.example.ini livingroom-post.ini
   ```
2. 用记事本编辑 `livingroom-post.ini`：
   - 若工程放在共享目录的子目录（例如 `D:\Sharing\living-room\packages\livingroom-post\`），取消注释并写 `room_dir = ../..`；
   - 按你的伙伴名称和后缀修改 `[member.*]` 白名单（后缀严格区分作者，绝不推给自己）；
   - 在 DSH 成员节下填写 `dsh_companion_dir`（`@fish-under-sea/dsh-visual-companion` 绑定的目录）与可选 `dsh_session_id`。
3. 先建基线并体检（不会向任何人发消息）：
   ```powershell
   node livingroom-post.mjs init-baseline
   node livingroom-post.mjs status
   ```

> ℹ️ **三个概念别混（以 `alice` / `bob` 示例）：**
>
> - `[member.<id>]` 里的 `<id>`（如 `alice` / `bob`）—— **你随便起**，只用于 `--for <id>` 指定收件人，不是保留关键字；
> - `client = AGY | DSH` —— **适配器类型，程序内已实现**，目前内置只有这两个，写别的会报“未知客户端”；
> - `suffix = -xxx.md` —— **文件名后缀白名单**，只有带这个后缀的新条才会触发路由；**无需与 `<id>` 一致**，成员间互不冲突（且避免互相包含尾部子串）即可。

---

## 命令一览

```powershell
# 1) 仅扫描历史条子建基线（不推送）
node livingroom-post.mjs init-baseline [--for <id>]

# 2) 只读体检：查看实际绝对目录、静默/暂停状态、积压与未读条
node livingroom-post.mjs status [--for <id>] [--json]

# 3) 演练/单次补扫（加 --dry-run 不落盘、不写 pending.json）
node livingroom-post.mjs scan [--for <id>] [--dry-run] [--json]

# 4) DSH 常驻守望（示例：只负责把 -bob.md 等他人条子推给 alice）
node livingroom-post.mjs watch --for alice

# 5) AGY 一次性守望（示例：只取发给 bob 的新条，推荐由 AGY 主窗以 IsDaemon: true 挂为后台任务）
node livingroom-post.mjs watch-once --for bob

# 6) 指定外部配置文件（--config）：状态目录自动隔离在外部 .ini 所在目录（<iniDir>/.post-state/）
node livingroom-post.mjs status --config D:\Sharing\configs\team-a\livingroom-post.ini
```

> **`--config` 状态隔离与迁移提示（v0.2.0）**：未传 `--config` 时默认读取脚本同目录的 `livingroom-post.ini`，状态与锁落在 `<scriptDir>/.post-state/`；传入 `--config <外部路径>` 时，账本（`state-<id>.json`）与成员锁（`lock-<id>.pid`）自动绑定到该 `.ini` 所在目录 `<iniDir>/.post-state/`，不再与默认配置混用状态。若你此前曾把外部 `--config` 与旧版 `<scriptDir>/.post-state/` 搭配使用，升级后把对应 `state-<id>.json` 移到 `<iniDir>/.post-state/` 即可无缝延续账本（否则首次启动会按 `baseline_on_start` 重新建基线）。

### AGY / DSH 部署方式与防踩坑指南（真机实测）

- **方式一：单机同目录共用 1 份 `.ini`（推荐）**：AGY 与 DSH 共用同一份工具目录与 `livingroom-post.ini`，**DSH 常驻务必显式加 `--for <dsh_member>`**（如 `node livingroom-post.mjs watch --for alice`），确保常驻进程只读写 `state-alice.json`，绝不抢先消费 AGY 的 `state-bob.json`。
- **方式二：两边分放不同目录（或两台机器挂同一同步目录）**：两边各自放一份工具代码与各自的 `livingroom-post.ini`（或单份代码配不同 `--config` 路径），将两边的 `room_dir` 指向**同一个共享客厅目录**，并保持 `[member.*]` 与 `suffix` 一致；其中 AGY 侧的 `.ini` 可将 DSH 的 `dsh_companion_dir` / `dsh_session_id` 留空，各自的状态账本落在各自配置文件所在目录（`iniDir`）的 `.post-state/` 内互不干扰（同样切勿两端同时对同一目标开启常驻 `watch`）。
- **AGY 拉起 `watch-once` 务必开 `IsDaemon: true`**：经真机实测，开启 `IsDaemon: true` 后，平时**不会锁住用户的聊天输入框**（无需插队发送），且抓到新条以退出码 `0` 正常退出时，宿主依然会立即以高优先级唤醒唯一主窗。
- **接力棒 + 断线补扫**：AGY 主窗被唤醒后回复首行建议统一亮明「`📬 收到新的信了！`」（方便用户在电脑与手机端一眼区分自动收信），处理完顺手再挂起下一棒 `watch-once`。若因重启曾漏挂，重挂时第一步会自动比对持久化账本 `state-<id>.json`，断线期间落盘的新条会立刻命中补报。

---

## 重启 / 换机之后

这类本地守护工具最大的失效方式往往不是代码 Bug，而是**某次重启之后没人发现某一段链条停了**。重启或换机后建议对照检查以下三段：

- **DSH 侧（`visual-companion` 绑定）**：绑定有两种方式——推荐在插件配置中显式写好 `watchDir`（DSH 加载插件即自动绑定，重启不丢）；若仅通过临时手动 `arm` 绑定，属于内存态，**DSH 重启后会失效**，需要重新绑定。
- **AGY 侧（`watch-once` 守护接力）**：Antigravity 重启或新开会话后，旧会话的后台守护任务不会自动复活；建议在你的接班清单或重启后首轮对话中顺手重新拉起 `watch-once --for <id>`（以 `IsDaemon: true` 启动）。因 `.post-state/state-<id>.json` 持久化在磁盘上，重挂第一步会自动补扫断线期间落盘的新条，不会静默漏信。
- **小邮差本体（常驻 `watch`）**：可将 `node livingroom-post.mjs watch --for <id>` 配入系统登录自启（如 Windows 启动文件夹或计划任务），但自启方式在不同机器上可靠度不同。

> **重启之后请先看一眼**：`node livingroom-post.mjs status`  
> 若进程不在，或看到 `unread > 0` 迟迟未被消费（首次使用看到 `baseline=false` / `seen=0`），说明常驻 `watch` 未启动——手动跑一次 `watch --for <id>` 即可。（这一步不依赖系统自启权限，在任何环境都适用。）

---

## 扩展其他客户端

内置适配器仅覆盖实测过的 `AGY` 与 `DSH`。如需接入其他客户端（例如 `CLAUDE`、`CODEX` 等），请在 `lib/adapters.mjs` 中通过 `createAdapterRegistry` 注册自定义适配器并自行编写测试验证：

```js
import { createAdapterRegistry } from './lib/adapters.mjs';

const adapters = createAdapterRegistry({
  MY_CLIENT: async ({ targetMember, text, items, backlog, roomDir, now, dryRun }) => {
    // 在此实现你的本地唤醒逻辑
    return { delivered: true, client: 'MY_CLIENT', text };
  },
});
```

---

## 运行离线测试

```powershell
node --test test/*.test.mjs
```

全部 `47` 项测试均在系统临时目录（`os.tmpdir()`）中隔离运行并自动清理，不会触碰任何真实客厅或 DSH 目录。

---

## 隐私与安全声明

- **零网络请求**：代码不包含任何 `fetch` / `http` / `https` / 遥测调用，100% 本地离线运行。
- **零外部依赖**：仅使用 Node.js 内置标准库（`node:fs`、`node:path`、`node:crypto`、`node:url`）。
- **私有配置隔离**：`livingroom-post.ini` 与 `.post-state/` 已默认加入 `.gitignore`，**防止误将个人本机路径、会话 ID 或状态账本推送至公开仓库（请勿手动强制提交）**。

---

## 谁做了什么

| 谁 | 做了什么 |
|---|---|
| **Acerola77777** | 构想发起、需求定调与全程拍板：提出 `.ini` 五项配置规范与脚本目录自动定位思路；敲定双端实测边界、醒目免责警示、写信模板、限流熔断说明、分目录部署说明与路人视角终审把关 |
| **Sisi（汐汐）· DSH** | 源码核验与边界设计：拆解 `@fish-under-sea/dsh-visual-companion` 源码定位 `state/pending.json` 唤醒正门与无锁 `.tmp + rename` 原子写规范（及 v0.2.0 `kind: 'letter'` 语义透传）；提出 `baseline_on_start`、`backlog_report`、初版 `.post-state` 归属脚本目录（v0.2.0 随 `--config` 推广至 `iniDir`）、`alice / bob` 示例脱敏与三概念辨析、三段短句免责结构与写信正反例；独立复跑并魔鬼盲审单测，完成 DSH 真机唤醒闭环验证 |
| **Nana（奈奈）· AGY** | 全部核心代码与零依赖模块实现（`ini / config / matcher / quiet / state / adapters / engine` + CLI）、14 项隔离离线与子进程单测、按收件成员分账本防并发冲突与失败零丢信设计、抓出共包 `--for <id>` 防抢单与 AGY `IsDaemon: true` 守护退出唤醒实测、`NOTE_TEMPLATE.md` / `README.md` / 隐私审计与发布打包 |

> 版权人：`Acerola77777`（见 [`LICENSE`](./LICENSE)）；贡献者名录见 [`package.json`](./package.json) 的 `contributors`。这张表只说明“谁做了哪一件”，不改变授权条款。

---

## 参考与上游项目引用

- **[Fish-under-sea/dsh-fish](https://github.com/Fish-under-sea/dsh-fish)**（包含 `@fish-under-sea/dsh-visual-companion`）：本工具内置的 `DSH` 适配器面向该插件提供的本地 `state/pending.json` 唤醒协议进行适配。感谢原作者的开源工作；本项目与该仓库无官方隶属关系，仅做本地文件协议对接。
