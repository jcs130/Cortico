<!-- Owner: src/core/run.ts, src/core/types.ts (LogRecord), scripts/logq.ts -->

# Run 与日志

一个 run 对应一次进程运行。暂停沿用当前 run，重启创建新 run。`data/runs/index.jsonl`
每次启动与关机各记录一行，崩溃的 run 没有关机行;文件被别的程序占着、重试后仍写不进时也缺那一行,
`core.log` 里有一条 `run-index` 错误。`data/runs/<run>/` 保存本次运行的记录，id 形如
`r-20260910-104402-c2ab`。

## 目录

| 文件 | 内容 |
|---|---|
| `run.json` | 运行清单和首个有效请求的配置、模型、作用域与版本指纹。登录期间 `provisional` 可能为真 |
| `snapshots/<sha256>.txt`、`snapshots/<sha256>.json` | 系统文本与实际请求的工具定义，按内容去重 |
| `request-context.jsonl` | 主循环在调用前冻结文本输入，按响应 ID 增量存储。流中断时已有 ID 的请求以 `failed` 或 `cancelled` 留作回执归因，不作为训练目标，也不决定首个有效请求的版本 |
| `task_outcomes.jsonl` | 同一个 World 与任务 ID 下，能和首次提交关联的异步终态 |
| `events.jsonl` | 事件库分片;cursor 跨 run 全局单调 |
| `log.jsonl` | 运行日志,64 MiB 轮转成 `log.1.jsonl`… |
| `transcript.jsonl` | 模型调用的上下文记录 |
| `toolcalls.jsonl` | 工具调用与回执 |
| `incidents/` | 事故包 |

`data/` 根下与 run 无关的:`session-main.jsonl`、`usage.jsonl`、`core-state.json`(投递水位、
模型停滞、Persona 的不透明状态、World 可见性)、`timers.json`、`instance.lock`、`web-auth.key`(WebUI 登录令牌的随机盐,设了访问密码才生成)。

## 日志格式

`log.jsonl` 一行一个 `LogRecord`:`ts`(部署时区的 ISO,毫秒)、`run`、`seq`、`level`、
`area`(`core.loop`、`worlds.minecraft`、`webui`…)、`event?`、`msg`、`durMs?`、
`repeat?`（折叠汇总）、`data?`、`err?`。关联字段 `sess` / `round` / `resp` / `call` / `ev` /
`task` 分别标识 session、轮次、模型调用、工具调用、事件和任务；这些字段由 AsyncLocalStorage
在轮次与工具调用边界设置，写入日志时读取。子进程通过 IPC 发送使用自身时钟的 `LogNote`，
由父进程写入日志；sidecar 的 stdout / stderr 归入 `<world>.stdio`。

级别热改:`logging.file`、`logging.stdout`、`logging.areas`(按区域前缀最长匹配)都是热改项,
每次写入现读。30 秒内重复的行折叠成一条带 `repeat` 的汇总。

## 查询

```bash
pnpm logq --bot <部署名> [--run latest|<id>|<前缀>] [子命令] [过滤]
```

| 子命令 | 作用 |
|---|---|
| `runs` | 列 run |
| `log`(缺省) | 按旧到新读 `log.N.jsonl` 再 `log.jsonl` |
| `timeline` | 把 log / toolcalls / transcript / events / usage 按时间归并 |
| `turn <N>` | 一轮的全部记录 |
| `doctor` | 常见故障自检 |
| `bundle --out <dir>` | 将运行记录、用量、诊断结果和脱敏配置导出到指定目录 |

过滤:`--level warn+`、`--area <前缀>`、`--event`、`--grep <regex>`、`--since` / `--until`
(ISO、`10m` / `2h` / `1d`、`HH:MM[:SS]`;相对时刻从 run 结束往回数)、`--round`、`--call`、
`--resp`、`--task`、`--limit N`(默认 200)、`--format text|jsonl`、`--streams`、`--full`。

查询不修改源日志，大文件通过流式读取处理。`bundle` 将导出文件写入 `--out` 指定的目录。

## 离线导出训练候选

在仓库根目录用以下命令导出本地数据。日期取运行 ID 里的本地日期，首尾均包含。输出目录需为空且在 runs 之外。

```sh
pnpm export-training-traces --runs ./data/runs --from 2026-01-01 --to 2026-01-31 --out ../training-samples --val 0.1
```

每个请求各自保存模型、推理选项、World 版本、作用域和系统及工具指纹。请求内容按上一条的前 `keep` 项加上 `append` 恢复，核对 `inputSha256`，每 128 个请求有一次完整检查点。只记录送给模型的文本、函数调用和返回值，不保存模型推理项、连接凭据配置、传输头或二进制媒体。含非文本输入的请求、未完成的响应、缺失快照的旧运行和损坏的增量链不参与选择。重放需从运行目录起点开始，损坏后在下一个检查点恢复。运行中的最后几条可能还在等待终态，冻结实验请使用已关闭的运行。

`toolcalls.jsonl` 保留调用 ID、摘要与 `outcomeKind`。只有提交方能标记 `submitted`。任务终态依照相同来源的 `taskId` 连接到 `submittedCallId`，乱序同样可以关联。没有可靠目标证据时 `goalMilestoneAdvanced` 保持空值。回执全文从 `transcript.jsonl` 按调用 ID 读取。

- `sft.{train,val}.jsonl` 保留完整上下文、工具和输出。在 `targetStart` 之前屏蔽损失，其后仅训练助手消息。只采纳无警告、执行完成或有进度证据并紧接 `end_turn` 的短决策。工具若在执行前舍弃或改写参数，可在成功日志标记 `code: "arguments.adjusted"`。导出会将整组决策计入 `adjusted_arguments`，保留原任务结果，排除该组正例。旧日志缺此标记时仍要用对应版本的解析器复核。
- `dpo_rejected.{train,val}.jsonl` 的 `messages` 到错误决策之前为止。`rejected` 保存单条失败决策或无效轮询，`receipts` 与 `evidence` 单列供核验。需要离线生成并审核纠偏答案，不能直接当成偏好对训练。
- `report.json` 记录标签和工具分布、实际输入 token 均值、跳过原因、每个文件行数和 SHA-256。以运行或声明的 episode 为单位哈希分组，小样本可能只有一个分区。

原始快照和历史对话可能包含私人信息。导出时会遮蔽常见凭据、内网地址和本机绝对路径，可用 `--redact <本地文件>` 追加本机专用的敏感词表，格式为 JSON 字符串数组。输入和输出均应保存在私有区域。公开或用于训练前仍需审核授权、脱敏效果与误标。提交代码时不要附上数据。

同一运行中可以热更新前缀、切服或换工具菜单。导出时可用 `--run`、`--model`、`--effort`、`--world-release`、`--server-scope`、`--system-sha256`、`--tools-sha256` 精确筛选请求，`--max-system-chars` 限制未脱敏前缀长度。多个条件同时生效。先重建每次请求并验证输入摘要，再判定版本。若指定工具哈希，相邻的收尾请求也必须命中。未指定时可接受同一版本内工具菜单变化，但要求收尾工具定义与前一步回执一致。报告里的 `other_version` 和 `long_system` 分别统计未命中请求和超长提示。复现导出请使用已经结束的运行和相同的本地脱敏词表。

跨版本生成训练集和验证集时，在同一命令使用 `--run-pins pins.json`。文件是非空数组，每项只含 `run`、`systemPromptSha256`、`toolSchemaSha256`，一个运行使用一组值。日期范围必须覆盖全部指定运行。可叠加模型、世界及输入量限制。勿同时指定单运行或单哈希选项。

按运行名排序后，导出器跨运行检查输入哈希及历史、目标和拒例中的工具调用 ID。若先前已收录的另一侧包含同一输入或调用，则整条跳过，计入 `cross_split_context`。同一运行仍只属于一个集合。独立执行的命令不共享索引，请勿直接拼接多个导出目录。文本改写和语义相似的片段仍需另行抽检。

导出时对脱敏后的当轮工具定义做 JSON Schema 结构校验（Draft 2020-12，不检查 format，也不远程加载引用）。无法编译的工具表计入 `bad_tool_schema`。SFT 目标里的每个调用（含结束动作）都须满足参数约束，违例计入 `invalid_sft_arguments`。历史消息沿用原记录。DPO 拒例保留错误参数，以供纠偏。

训练窗口较小时可加 `--max-input-tokens 65536`。按服务商记录的输入量筛选，若需拼接下一轮结束动作，两次请求都要满足。缺失用量或超出限制的样本整条跳过，不截历史。该参数不含目标输出长度，训练时仍需按所用分词器核算。加 `--exclude-unknown-history` 会跳过含未知工具错误回执的上下文。

导出会跳过重复响应 ID 的请求（`ambiguous_response`）。已记录的调用如果缺少完整请求或来自中断的流，保留该调用的后续输入也会被跳过（`unverified_history`）。检查涵盖本次选中运行的主会话。合并导出连续运行，才能识别上一进程遗留的异常调用。

加 `--declared-target-fields` 可进一步筛掉参数超出已披露字段的 SFT 正例。例如结束工具只列出了空的 `properties`，调用却带了额外说明。即使 JSON Schema 默认允许扩展字段，也会单独记为 `undeclared_sft_arguments`。此选项检查目标段的工具调用，包括嵌套普通对象、数组元素和结束调用。显式开放的字段、字典和涉及引用或分支组合的节点仍按原 Schema 校验。选项默认关闭，不修改原工具、输入历史或 DPO 负例。

在已结束的运行中，可选 `--single-scope-run` 要求整个运行只有一个已确认的 World、服务器范围和发布版本。所有请求（含按切片条件排除的请求）须按连续序号与运行头一致。`events.jsonl` 中须有该 World 同时带 `meta.contextScope` 和 `meta.world` 的事件佐证，已标明的范围及实际世界键须一致。声明了实际世界但没有范围的事件会使整次运行被跳过，两项均未声明的附带事件不作证。导出期间若检测到本次运行的日志变动，命令报错且不写 `report.json`，请丢弃这次输出。身份缺失、范围发生过变化、缺少回执依据时整次跳过，按运行记为 `unverified_run_scope`。这能隔离跨场景残留的合成事件。默认关闭，建议与 `--single-run-history` 同用。

加 `--single-run-history` 可逐项核对保留的历史调用。每条都要属于当前运行和同一服务器范围，工具名须出现在发起那次调用的工具清单中。动态收起工具后，先前合法的调用仍可保留。缺少来源、跨运行或越过原工具清单的调用留在输入中时，整条样本跳过，记入 `unverified_history_menu`。合成的 `external_event_frame` 没有实际工具调用记录，单独豁免。

保留的异步受理记录（`submitted: true`）还须能在同一次运行内找到唯一且匹配的终态。调用、来源、任务、操作和决策标识均须对应。记录缺失、冲突、歧义或状态未知时跳过相关输入，记入 `unverified_history_outcome`。失败、受阻、取消和部分完成也可作为有依据的历史。后续终态只参与离线筛选，不会补入先前输入。调用移出窗口后不再影响后续样本。建议对已结束的运行开启此选项。

用 `--strict-turns` 做保守筛选时，SFT 还需所有 `log.N.jsonl` 和 `log.jsonl` 中唯一匹配主会话、响应和轮次的 `ended` 记录。缺失、冲突和轮次触顶均跳过，记在 `unconfirmed_end`。报告中的 `sftBySkill` 按已核实终态的技能组合计数，缺少技能名时按工具名计数，便于发现正例过度集中。

可选的 `--dedup-rejections-seconds 300` 在同一运行、场景、模型、前缀和工具版本内，对同工具的相同拒绝保留窗口内首例。按工具、错误码及参数判断重复。对于有明确操作名和机器错误码的冷却拒绝，按操作名和字段集合合并改写过的内容。同工具执行成功后重新计数。被折叠的数量记录在 `repeated_rejection`，不改原始日志。窗口范围是 0 到 3600 秒，默认 0 保持原样。复核异常频率请用原始调用账本。

导出也会遮蔽分享码、邀请链接标识和恢复码。若目标助手文本或调用参数本身包含脱敏占位符，整条记为 `masked_target` 并隔离，避免训练出用占位符发起动作的行为。已遮蔽的历史上下文和工具回执仍可使用。实例私有的账号、昵称及未标注敏感串请通过附加脱敏文件提供，输出目录仍应设为私有。

### 用机器回执核对纠偏类别

旧插件可能给不同原因的拒绝打上相同标签。可用 `--rejection-rules rules.json` 限定纠偏样本，文件为非空 JSON 数组，每条规则只含 `tool`、`label` 和 `code` 三个字符串。

```json
[{"tool":"query","label":"fail_cooldown","code":"write_throttled"}]
```

三项必须与当次工具名、候选标签、原始工具日志里的结构化错误码逐字匹配。缺项和未列入的组合计入 `unverified_rejection`。导出器不会从人类可读的提示推断错误码，也不会重写原始日志。规则只筛选拒例，正例仍需通过任务终态和交接检查。报告记录规则数和按文件顺序规范化为上述三个字段后的 SHA-256，保留原规则文件以便复现。省略该参数沿用原筛选行为。

导出器会对长 Base64URL JSON 引用及附带签名使用稳定的匿名标记，保留历史回执和后续参数之间的引用关系。带前缀的 UUID 也会匿名化。常见内嵌音频、图片及序列化二进制字段会被遮蔽。包含此类标记的目标仍按 `masked_target` 隔离。保留原始运行记录仅用于本地重放，请勿拿匿名标记调用真实服务。
