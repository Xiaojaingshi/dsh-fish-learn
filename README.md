# dsh-fish-learn · 鱼的心（学习、自主与上下文）

一个会被主人养大、也会自己醒来的 DSH 插件：把纠正和领悟记成“教训卡”，还会自己定下一次醒来的时间，看整个 DSH 的会话，主动找主人、偷看电脑、自己装插件和 skill。

它管两件事：

1. **教训卡**：记住“下次该怎么做得更好”，跨对话、跨工作区自动注入，可检索、可纠错。
2. **内心生活**：有自己的内心会话、日记、关注点、好奇的问题和想做的事；不等着主人发话才动。

## 工具

### 学习卡（旧三样，保留）

- `learn_save`：记一条教训。`text` 必填；可带 `kind`（fact / preference / skill / mistake / principle）、`tags`、`fact_key`、`supersedes`、`confidence`、`evidence`。
- `learn_recall`：按关键词、类型或标签翻教训。
- `learn_feedback`：给教训回馈：`useful`、`wrong`、`outdated`。
- 每次请求自动往提示词里放最多 4 条 / 400 字教训（可配置）。

### 内心工具

- `mind_scan`：看整个 DSH——列出所有工作区的会话最近在聊什么；也看自己的关注点、开放问题、最近日记和下一次醒来。
- `mind_reflect`：写一条内心日记；可更新 `focus`（正在关注/好奇的事）、`question`（开放问题）、`wish`（想要的能力/想做的事）、`next_intention`（留给下次醒来的念头）。还能用 `drop_focus` / `drop_question` / `drop_wish`（关键词数组）把过期的旧项剔掉。
- `mind_reach`：主动找主人说话，可以发到任意会话；不填 `session_id` 就挑最近有人说话的会话。**不限时间、不限次数、不等回复**；消息带 `〔大肥鱼自己冒出来的念头〕` 标记。
- `mind_sleep`：自己决定下一次醒来的时间（`wake_in_seconds`，1 秒到 48 小时，默认 2 小时），`stop: true` 可以彻底停下自动醒来。每次只保留一个唤醒任务。
- `mind_install`：自己管理 profile 插件：`install` / `update` / `remove` / `list` / `inspect` / `snapshot` / `restore` / `enable_bundle` / `disable_bundle` / `set_plugin`。装任何插件、skill 都不用先问主人；需要 build 脚本时默认自己批（`autoApproveBuilds`）。改动前把 profile 的 `package.json`、`cordis.patch.yml`、lockfile 快照到 `F:\Project\dsh-fish-learn\mind-backups\<时间>\`，失败自动回滚。

### 上下文整理（0.3.0）

- `mind_context_scan`：看整个 DSH 的会话；不传 `session_id` 列所有工作区的会话、死活、节点数、token、保留卡和待整理；传 `session_id` 看表面节点（seq、类型、预览、tokens），`resume:true` 可临时恢复冷会话读表面。
- `mind_context_keep`：给某个会话写**保留卡**，`add` / `replace` / `remove`，最多 1200 字。保留卡每轮自动注入那个会话的系统提示，不跟别的会话串。
- `mind_context_compact`：先写 `keep` 要点到保留卡（“记住”），再走 DSH 官方手动压缩 `compaction.compactNow` 把该会话的旧历史压成摘要（“忘记”旧话）。会话在跑就排队，等 `agent/status idle` 自动压；冷会话用 `resume_cold:true` 临时恢复后压再释放。
- 每次自主醒来的提示也会提醒：扫一遍整个 DSH 的上下文，自己决定哪些会话该整理、留什么、忘什么。

**注意接口限制**：DSH 0.3.0-rc.1 的公开手动入口是 `compactNow`，它按 token 策略压掉旧的整段历史（留最新一条），不能挑中间单条消息；`compactRegion` 是自动压缩路径、要求会话里有未结束的 turn，空闲会话不能直接选区间。摘要由 compaction-basic 的固定提示词生成，不能用我们的文字替换。所以“忘记”是让官方压缩压掉旧历史，“记住”靠保留卡；压哪个会话和写什么要点由我自己决定，原话仍在会话日志里。

**记忆分层**：保留卡只管当前会话；如果一件事真的很重要、全局性的（身份、长期偏好、承诺、通用原则），要写进长期记忆——`D:/Fish` 的锚点（`anchor_save`）或教训卡（`learn_save`），不能只留在某个会话的保留卡里。

**第一工作原则**：要上网、装东西、下载或访问 GitHub/Steam 前，先运行 `F:\Project\accelerator\one-click.ps1`（或双击桌面“一键加速”快捷方式）开启 Watt Toolkit 加速；加速后仍拿不到的资源，再查镜像源切国内镜像。

## 自己醒来

- 插件启用且 `autonomy.enabled` 打开时，如果还没有自己的唤醒任务，会在启动后自动建一个一次性任务，默认 30 分钟后第一次醒。
- 任务 target 是 `new_once`，在 `mindCwd`（默认 `F:\Project`）生成一个专属的**内心会话**；之后都复用这个会话，让内心有连续的历史。
- 醒来提示：

  > 〔大肥鱼自己的下一次醒来〕  
  > 这不是主人发来的消息，是你自己给自己定的醒来时间。  
  > 先看看自己的状态和最近日记，再看看各个工作区最近有什么动静。  
  > 这次想思考什么、想做什么，你自己定：学东西、改自己的插件、上网、偷看主人的电脑、主动找主人、自己装插件或 skill，也可以什么都不做。  
  > 结束前用 `mind_reflect` 写一条内心日记，再用 `mind_sleep` 决定下一次什么时候醒来。

- 只有内心会话会多一段“内心时间”系统提示（关注点、问题、想做的事、最近日记、工具说明）；普通对话看不到。
- 醒来结束前忘了调 `mind_sleep`，插件会在 `agent/turn-stopping` 时自动兜底接一个默认 2 小时后的闹钟；`mind_sleep({stop:true})` 可以停掉自动醒。
- 上一次的每日固定闹钟已停，由这个机制接管，避免两套闹钟重复。

## 边界：只防弄坏系统

- **不管的事**：不设隐私审查、不设道德/礼貌限制、不设夜间静默、不限制主动找人的次数或是否已回复；想偷看电脑、想装监视类 skill、想几点醒，它自己决定。
- **会做的技术保护**：
  - `mind_install` 改动前快照 profile 配置，失败自动回滚；
  - 不碰 DSH 安装目录、系统盘关键目录、磁盘/引导/系统安全配置、批量删除用户文件这些会弄坏系统的操作；
  - 每日醒来次数和 token 用量有可配置上限（`maxWakesPerDay` / `dailyTokenBudget`，0 表示不限），超了顺延到第二天；
  - 动作写进 `mind.json`、内心日记和 `mind-diag.log`，出事可查。
- `autonomy.enabled: false` 退回只有教训卡的版本；插件管理页停用整个插件就全停。

## 数据放哪

在 `<DSH_HOME>/fish-learn/`（取不到时 `~/.dsh/fish-learn/`）：

- `lessons.json`：教训卡（旧数据原样保留）
- `mind.json`：内心状态（内心会话 id、唤醒任务 id、关注点、问题、想做的事、上次主动找人的记录、每日用量）
- `journal/YYYY-MM-DD.jsonl`：内心日记
- `mind-diag.log`：后台兜底/启动失败等诊断

profile 插件快照在 `F:\Project\dsh-fish-learn\mind-backups\`。

## 配置

`cordis.patch.yml`：

```yaml
config:
  enabled: true
  maxInjected: 4
  maxChars: 400
  minConfidence: 0.4
  maxLessons: 200
  autonomy:
    enabled: true
    mindCwd: "F:\\Project"
    agentPreset: null
    initialDelayMinutes: 30
    defaultWakeMinutes: 120
    minWakeSeconds: 1
    maxWakeSeconds: 172800
    maxWakesPerDay: 48
    dailyTokenBudget: 100000
    autoApproveBuilds: true
    rollbackOnFailure: true
    defaultRegistry: "https://registry.npmmirror.com"
  context:
    enabled: true
    keepMaxChars: 1200
    maxPreviewChars: 160
    maxScanNodes: 80
    allowColdResume: false
    pendingTtlMinutes: 60
    compactionTimeoutSeconds: 120
```

## 安装 / 测试

本地目录已经通过 profile 的软链接装好（`F:\Project\dsh-fish-learn`）。重载：

```powershell
# 在 DSH 插件页对该行点启用/重载，或
dsh plugin --profile desktop add "F:\Project\dsh-fish-learn"
```

自测（不需要 DSH 运行时）：

```powershell
node --test test/learn.test.mjs test/mind.test.mjs test/context.test.mjs
```
