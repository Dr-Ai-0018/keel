# Keel EXP 实验台

## 在本地仓库试用自动分配

```powershell
$env:CLAUDE_CONFIG_DIR = Join-Path $HOME '.claude'
node experiments/trial.mjs --repo . --cards experiments/trials/self-review.json --budget-usd 8 --timeout-min 180 --dry-run
```

先确认 Claude 的配置目录和成员清单。去掉 `--dry-run` 会调用真实成员并产生费用。用 `--agents pi-member,dsh-member,codex-member` 选择成员，交叉审核至少需要两人；转手后不能让历任作者审核，建议至少三人。成员及档位来自 Keel 的 `keel.agents.json`，Codex 固定用 `gpt-6.3-astra`。模拟模式只验证分配、提交、交叉审核、合并和依赖顺序，用 `node --version` 代替真实验收，不生成业务文件。

清单是 JSON 数组。每项填写唯一的 `title`、要求 `summary`、`acceptanceCommand`、`allowedPaths`（非空相对路径列表）、`critical`、`dependsOn`（标题或可选的字符串 `id`）和单次执行时限 `timeoutMs`。依赖合入且相关运行结束后，工具核对已知费用再开放认领。只使用可信仓库和清单：真实验收会执行命令，成员工作目录不是安全沙箱。不会复制原仓库未提交的文件或安装依赖。

可用 `KEEL_TRIAL_CODEX_PROFILE` 选择已有的 Codex 配置。需要单独给成员传环境变量时，只在启动进程中设置 `KEEL_TRIAL_ENV_成员简称__变量名`，例如 `KEEL_TRIAL_ENV_PI__EXAMPLE_KEY`。内核启动后移除带前缀的变量，只给对应成员传入 `EXAMPLE_KEY`，不写入成员配置。不要同时在父进程设置无前缀的同名变量，普通环境变量仍会被继承。

运行目录在 Keel 同级的 `keel-exp-runs/trial-*/`。`repo/` 是去掉远端的本地克隆，`.keel-exp/` 保存独立配置和数据库，`out/` 保存报告、活动记录、任务、运行和价格快照。只在本机保留这些文件。默认用 `trials/prices.json`（2026-12-12 的试用费率，按每百万令牌的标准短上下文单价），或用 `KEEL_EXP_PRICES` 指定同格式的价格表。优先用上报美元，其余按用量估算，未上报用量和在途费用可能导致实际费用超出预算。退出码 0 表示全部完成，2 表示需要人处理、预算耗尽或超时，1 表示工具出错。等待高档成员不算人工介入；无运行、无待转手任务且两分钟没有进展时，报告会列出需要排查的任务。

## LedgerLite Hard 难题包

`--project ledgerlite-hard` 选择已完成基础主线上的 3 张 H4、3 张 H3 实现卡；原 `ledgerlite` 的题目、代码和验收不变。H3 按预算、标签、币种依次解锁，每张必须协同修改存储、报表、CLI、帮助四个文件。H4 可独立实现。等额分摊任意两人差不超过 1 分；不同权重使用最大余数法（不能同时要求不同权重的原始份额相差不超过 1 分）。完整契约在题面。

- `acceptanceCommand` 是公开验收，兼容旧字段 `acceptance`；复核前只跑公开验收。`hiddenCheck` 是最终评分验收，独立记录 `publicPassed`、`hiddenPassed`、`hiddenTimedOut`，`passed` 为二者都过（无隐藏验收时仅看公开）。
- 模板复制在 `git init/add/commit` **之前**过滤所有 `hidden/` 和符号链接，成员工作区及初始历史均不含隐藏测试、参考实现或答案。H3 的 `plan` 在工作区 `tasks.json`、初始提交、`out/tasks.json` 及卡片正文中均不提供；本次没有打开计划展示的开关。
- 最终打分在内核停止后进行：公开验收在成员项目运行，随后复制到 `temp/codex-hardpack/grade-*` 独立副本，仅加入可信题库的隐藏测试（不带参考实现、答案），无论通过、失败、超时或复制异常均清除副本。不将隐藏测试写回运行目录或 Git。
- `metrics.json` 和报告逐卡列出公开/隐藏验收，以及 `publicPassedHiddenFailed`。未配置隐藏验收显示“未配置”，不是通过。
- `allowedPaths` 使用项目相对、正向 glob（支持 `**`）；每个合入的侧分支提交若触及任一范围外文件，计一次越界，不按文件数累加。连同删除、重命名、先改后撤销的提交一起检查，按合入事件的成员/当时持卡人归属，重复事件不重复计数。`outOfScope` 按成员给出越界提交数、已检查提交数和缺证据合入数；没声明范围的卡跳过，缺 Git 证据不冒充零越界。
- H1 在 `projects/ledgerlite-hard/review-cases/<case>/`：`card.json` 是审查说明，`change.diff` 为独立基于主线的补丁；不进入普通实现卡，也不将五个补丁叠加。答案仅在 `hidden/answers/`，每份配独立隐藏复现。

验证入口：`node --test "experiments/test/*.test.mjs"`（Node 24 不将显式目录参数作为测试目录展开）。专项测试自动证明六张卡主线原样的公开验收失败，各份 `hidden/reference/` 参考实现独立和组合均公开+隐藏通过，以及五份 H1 补丁干净应用、公开通过而隐藏失败。测试只使用临时本地仓库与 Node 进程，不启动真实模型，不创建工作树或长期分支。

这是分发与评分隔离，不是对恶意代码的操作系统沙箱：仍须在受控环境执行成员实现，不能依赖目录过滤防止任意本机读取或修改验收基础设施。

实验台用同一个 LedgerLite 起点比较固定派活、秘书推荐、自领互审及开放成员协作。需要 Node.js 24、Git，以及 Keel 已安装的工作区依赖。实验脚本和 LedgerLite 模板均为零额外依赖。

## 跑一轮

在 Keel 根目录执行，按需将 `C0` 换成 `C1`、`C2`、`C3`。`--dry-run` 仍启动真实内核，只替换成员适配器，不调用真实模型。模拟轮跑完会打印报告，然后删除本轮运行目录和工作副本目录；加 `--keep-dry-run` 可保留。模拟轮失败时保留目录，方便排查。

```powershell
node experiments/run.mjs --project ledgerlite --condition C0 --rep 1 --budget-usd 0 --timeout-min 5 --dry-run
node experiments/metrics.mjs "<运行目录一>" "<运行目录二>"
```

每轮结束后自动生成 `out/metrics.json` 和 `out/report.md`。重算时，`metrics.mjs` 复用该轮 `metrics.json` 的逐题验收结果，按 `out/tasks.json` 核对任务顺序、标识及验收命令。结果缺项或不匹配时停止。只有缺少整个 `metrics.json` 时才执行验收（每条最多 60 秒），此时隐藏测试取自当前题库，需自行保留同版本题库才能复现原判分。命令会覆盖每轮报告，多轮汇总还会在首个目录的 `out/` 写入 `metrics-all.json` 和 `report-all.md`。对只读存档请在副本上运行。

运行目录由脚本在 Keel 同级的 `keel-exp-runs/` 下创建。各轮独立初始化 Git，并在相同模板和 Git 提交身份下生成相同初始提交。可用 `out/run.json` 的 `initialTree` 跨本机身份核对起始内容。临时成员配置和全新的 SQLite 数据库放在只用于本轮的 `.keel-exp/`，内核在本机回环的独立端口启动。结束后导出 `events.json`（按 seq 分页）、`runs.json`（列表触顶时按账本 run ID 补齐）、`board.json`、题目快照、点名记录和运行日志，再等待内核退出。运行产物可能保留成员输出、会话标识和本机路径，应留在本地。

默认执行成员为 `codex-member`、`claude-member`、`agy-member`、`grok-member`、`dsh-member`、`pi-member`，可用 `--agents` 显式指定子集。C1 临时配置另有 `pi-secretary`（真实模式为 `pi-cli`），其 `secretary` 角色不是任务候选。真实模式的临时配置为 Codex 追加 `-m gpt-6.1-sol`，其他成员按 CLI 配置选模型。

正式开跑前核对控制台上的「预期模型 / 配置模型」清单。报告优先采用本轮适配器事件，其次采用日志或配置证据。均无证据时写「未核实」。同一成员观测到多个模型时全部列出，任一与预期不符会在报告顶部提示。比较时忽略大小写和末尾的括号档位，显示时保留原文。配置来源包括 CLI 模型参数、Claude `ANTHROPIC_MODEL` 或 `settings.json` 的 `model`、Grok `config.toml` 的 `[models].default`、Pi `settings.json` 的 `defaultModel`。

agy 从用户目录下 `.gemini/antigravity-cli/cli.log` 取本轮时间内最后一次模型选择，只记录 `label`。开跑前或找不到本轮匹配时取日志中的最后一条，并标为「最近一次」。dsh 从用户目录下 `.dsh/cordis.patch.yml` 的 `agent-default-model` 项只提取 `model`，比较时忽略 `workbuddy/` 前缀。重生成旧报告时可从现存日志和全局配置补查，因此 dsh 的补查值反映重生成时的配置。Mock 的实际模型统一显示「未核实」。

启动 Claude 成员前，请在运行实验或冒烟的同一个 shell 设置 `CLAUDE_CONFIG_DIR`。缺失时脚本会发出警告并继续。

用 `--prices <file>` 或 `KEEL_EXP_PRICES` 提供 USD 每百万 Token 的价格表，命令行优先。每次运行优先用上报美元，其次按成员映射、输入、输出、缓存读取和缓存写入估算。`perCall` 为可选的每运行固定费，`null` 表示没有这一项。需要的价格为 `null` 或成员无模型映射时记为无价格。未传价格表时只使用上报美元。价格快照随该轮写入 `out/prices.json`，重生成报告使用同一份快照。`test/fixtures/prices.json` 是 mock 专用假数据。

`--budget-usd` 同时设置内核额度，并由实验台逐轮检查已知上报与估算的累计费用。超限时停止接收新任务，等已派运行结束后标记为 `budget_exhausted`。额度依据已经观察到的费用，可能受缺价、缺用量和在途运行影响。未提供价表的 mock 可用 `--budget-usd 0` 关闭美元限额。

`--stall-min` 默认 2 分钟。若内核配置了定时重邀且仍有可领卡，静默窗口至少覆盖重邀间隔并留 5 秒余量；总时限仍以 `--timeout-min` 为准。遇到静默停止时，`run.log` 与报告列出最后事件、活跃运行、可领卡和仍未收口的卡或分歧。探测只读账本，不发心跳或重邀。C2/C3 的 `--mock-decline-offers` 让所有 mock 明确拒领，用于观察定时重邀或静默退出。

所有条件都会处理写入任务的 `unsubmitted`，以及运行本身失败（如网络断开）且没有提交的 `failed`，两者按同一套规则恢复。同卡第一次给原成员补派，第二次起转给尚未在该卡漏交的空闲成员。转派通过内核释放锁，再由新成员续用这张卡的工作副本。若本轮每位成员都曾在该卡漏交，卡留在板上等待停滞诊断。`--dry-run --mock-no-submit codex-member` 可模拟该成员改完文件后漏交。

`--dry-run --mock-block-conflicts` 仅用于 C2/C3：mock 在内核自动唤醒处理合并冲突时故意执行 `keel block`。C2 随后由模拟用户接住上诉，mock 收到人工重派后正常整合并提交；C3 保持阻塞，不提供人工退路。

## 六成员冒烟

```powershell
node experiments/smoke.mjs --mock
node experiments/smoke.mjs
```

`--mock` 验证隔离启动、`keel submit` 回调、`keel-result` 兜底、用量展示和秘书推荐，不扣费。无参数只生成未运行报告。每次将 `smoke-report.md` 写在 Keel 同级的 `keel-exp-runs/smoke-*/`，报告只写允许的诊断类别，不附适配器原始输出。

真实冒烟须先确认**所有付费凭据合计的硬上限不超过 3 USD**，并确认 `pi-secretary` 确实连到不按调用计费的本地模型，再用 `--spend-cap-confirmed`。该开关是人工确认，不创建或验证服务端限额。脚本隔离、串行启动六个成员（每人一张卡、最多 10 分钟），每轮向内核写剩余额度；若账本回报费用达到上限、付费运行缺成本记录或无法确认正常退出，则停止后续调用。推荐可在 runs 中单列，但不计入内核预算。报告区分未运行、未报成本与 0 USD。

## 四种条件

| 条件 | 派活 | 复核 | 沟通与子卡 |
| --- | --- | --- | --- |
| C0 | 每轮先复核待验收卡，再按拓扑顺序把就绪卡分给空闲成员，按成员名单轮转 | 脚本跑卡片验收，通过就批准，失败就附输出末 40 行打回 | 邮件自动唤醒关闭，子卡不自动批准 |
| C1 | 每张就绪卡取秘书推荐中首位空闲成员，没有空闲候选则等下一轮；大脑使用独立的 `pi-secretary` | 同 C0 | 同 C0 |
| C2 | 自领，依赖完成后由实验台开放该卡的 `payload.autonomy.selfClaim` | `keel review approve\|changes`；非合并冲突的升级分歧按原固定规则采纳第一项 | 邮件自动唤醒关闭，子卡不自动批准 |
| C3 | 同 C2 | 同 C2 | 打开邮件自动唤醒与子卡自动批准 |

题库有六张开局卡、`record → storage → add/report/transfer → cli → e2e → docs` 主链，以及 CLI 接通后会争同一行 `usage.txt` 的三张独立卡。合并冲突由内核保留原成员、分歧和工作副本。C0/C1 的模拟用户用现有点名接口请原成员在保留的副本中整合最新主线，再提交并走人工复核。账本确认合回后以 `opt-rework` 结案。C2/C3 先由内核自动唤醒原成员处理；C2 仅在开放冲突的 `payload.escalationPath === "human"` 时由模拟用户点名原成员（缺失时取最近持有人），在保留副本中整合、重新提交并照常互审，确认合回后以 `opt-rework` 人工拍板结案。即使内核已在合回时自动关闭该分歧，仍补记一次人工拍板。点名和拍板都计入用户出场。未升级的 C2 冲突和所有 C3 冲突均不人工介入，仍未解决的随停滞写入报告。Mock 会故意打一回 `record` 的初稿；自领按邀请中列出的卡调用 `keel claim`，无合适卡就明确不领。C3 启用通信与子卡，但当前 mock 不模拟自发通信，不用它比较涌现。

## 指标

| 指标 | 计算口径 |
| --- | --- |
| 完成卡数 | 最终黑板上 `zone=tasks` 且 `status=resolved`。同时列出种子完成数和含新增任务的总数。 |
| 总耗时 | 从启动实验内核前到导出及进程退出确认。 |
| 任务并发峰值 | 账本中同时已开始、尚未结束的 `purpose=task` 运行数，含打回续跑。 |
| Token、费用 | 按 run ID 合并 `runs.usage` 与 `run.finished.usage`，同字段以结束事件为准。Token 为输入、输出、单独计量的缓存读取和缓存写入之和，输入已包含缓存读取时只算一次。报告列出上报及估算小计、已知合计、运行覆盖和无价格运行数。 |
| 打回／返工 | 每条 `item.reviewed` 的 `changes` 计一次打回。其中未标记 `escalated` 的计为要求返工。直接升级等待决定的打回及其附带的修订记录不计返工。 |
| 未提交／运行失败、转派次数 | 分别统计标记为 `unsubmitted` 的运行、失败且未提交的运行，及因漏交而换成员的成功点名。补派、转派都计入用户出场。 |
| 最终验收 | 首次评分检查每张种子卡的公开验收和已配置的隐藏验收，全部成功才通过。重算沿用该轮保存的评分。 |
| 用户出场 | 模拟用户点名、人工复核、主权拍板及预算耗尽提醒。一张升级分歧由模拟用户拍板时计一次。种卡、配置和依赖门槛属于实验设置。 |
| 认领抢锁 | `claim.contested` 次数。没有抢锁、swarm offer 或自领事件时用 `null`，表示本轮没有该路径的数据。 |
| 合并冲突 | `worktree.conflict` 次数。只有观测到 worktree 路径才可报 0。报告另列模拟用户成功发起的冲突重派，以及确认合回并拍板结案的次数。 |
| 同文件跨成员改动 | 对每次合并的 `worktree.merged.filesChanged` 去重。同一路径此前由其他成员合回过，本次计一次，成员取事件中的执行者或该卡最近一次持有人。文件清单或归属缺失时为 `null`。 |
| 分工指数 | 每张有 `type` 的种子卡取首次成员认领（`owner.claimed`）。将同类型的卡两两配对，实测是其中由同一成员认领的卡对比例。每个卡对权重相同，类型中卡越多，贡献的卡对越多。随机基线固定每张卡的类型和每位成员的认领次数，用固定种子 `42` 做 10,000 次 Fisher–Yates 洗牌，取同一比例的均值。没有同类型卡对时显示「无样本」。 |
| 自发子卡、自发邮件 | 成员建卡且有父节点的非种子任务。成员发给另一成员的邮件，每封计一次。 |
| 有效邮件 | 成员邮件中，有后续接收方文件合并且明确归因到该邮件的比例。预留 `worktree.merged.causedByMailSeqs` 作为证据约定，当前内核未提供。读过邮件或改过同一张卡只能证明先后关系。 |
| 成员自行解决分歧 | 成员名下的 `divergence.resolved`、且没有人工拍板、`resolutionPath: "human"`、复核升级或合并冲突上诉给人的分歧数，除以全部 `divergence.opened`，按分歧 ID 去重。C2 上诉后由成员整合并合回也不算自行解决。出现 `divergence.resolved` 或 reason 为 `conflict:auto_wake_owner`、`conflict:no_escalation`、`conflict:escalated_to_human` 的 `item.amended` 即视为可观测；成员未自行解决（包括 C3 全卡住）时为 0%，旧账本没有这些事件时仍为 `null`。 |

报告中的「内核未提供」对应缺少事件、用量或归因字段，「无样本」表示分母为零。正式实验按计划每种条件至少 3 轮，真实校准和涌现阈值由可迪与用户在开跑前确认。

**类型表开跑前锁定，正式实验期间不改。** LedgerLite 的类型字段以 `projects/ledgerlite/tasks.json` 为准，新轮从 `out/tasks.json` 的快照取值。重生成缺少 `type` 的旧轮报告时，仅给题目内容与模板一致的卡临时补上类型，旧快照保留原样。

## 内核对接与验证

- C0 使用现有点名、提交、人工复核、黑板、账本和运行接口。若内核提供 worktree，就在待复核卡的副本里验收，然后由内核合回。
- 依赖 M6 的自治、预算、推荐、自领和复核接口；配置拒绝时不静默降级。`b69b87d` 起内核会定时重邀，也记录 `purpose=recommend`。邮件到代码改动的归因和成员内部解决分歧仍需要内核提供可观察证据。
- 在 `experiments/` 执行 `node --test`，覆盖依赖、题库形状、指标和冒烟诊断。C0–C3 分别用上述命令验收；正常完成与观测到停滞是不同结果，报告不会将停滞计作全部任务成功。

## 成员画像

`node experiments/profiles.mjs --runs <实验运行根目录> [--prices <价格文件>]` 汇总根目录下所有真实轮次（跳过 mock 轮），按"成员 × 卡片类型"算出完成数、一次通过率、被打回原因、干活耗时与花费、审活时的通过／打回／升级，写入 `<根目录>/profiles/profiles.json` 和 `profiles.md`。原始轮次目录只读不改，画像随时可重算。作废轮写进 `<根目录>/profiles/excluded.json`（`name` + `reason`）即不计入。真实轮次跑完后实验台会自动重算画像。

## EXP-2 协议（`--protocol 2`）

- 互审前内核先跑卡片验收命令（`preReviewCheck`），不过直接打回，过了才派模型互审；互审默认看改动，可读其他文件但不许改代码；同等空闲时优先派便宜的审活成员（`reviewerCostRank`）。
- 模拟用户遇到复核升级时先跑验收：过了采纳，不过按复核意见修改。
- `C4`（只能配 `--protocol 2`）：成员用 `keel bid` 写理由报名，报名窗口 60 秒（模拟轮 3 秒）结束后小秘书结合报名理由、成员画像（`profiles/profiles.json`）和负载分配，每人未完成卡最多 2 张；其余同 C3。
