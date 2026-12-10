# Keel EXP 实验台

实验台用同一个 LedgerLite 起点比较固定派活、秘书推荐、自领互审及开放成员协作。需要 Node.js 24、Git，以及 Keel 已安装的工作区依赖。实验脚本和 LedgerLite 模板均为零额外依赖。

## 跑一轮

在 Keel 根目录执行以下命令，第二条把路径替换为第一条打印的运行目录。

```powershell
node experiments/run.mjs --project ledgerlite --condition C0 --rep 1 --agents claude-member,codex-member --budget-usd 0 --timeout-min 2 --dry-run
node experiments/metrics.mjs "<运行目录>"
```

多个运行目录可一起传给 `metrics.mjs`。每轮的 `out/` 都会生成 `metrics.json` 和 `report.md`，第一个目录的 `out/` 还会生成 `metrics-all.json` 和 `report-all.md`。生成报告时在每个运行目录的主工作区重跑 8 条种子验收，单条最多 60 秒。

运行目录由脚本在 Keel 同级的 `keel-exp-runs/` 下创建。各轮独立初始化 Git，并在相同模板和 Git 提交身份下生成相同初始提交。可用 `out/run.json` 的 `initialTree` 跨本机身份核对起始内容。临时成员配置和全新的 SQLite 数据库放在只用于本轮的 `.keel-exp/`，内核在本机回环的独立端口启动。结束后导出 `events.json`（按 seq 分页）、`runs.json`（列表触顶时按账本 run ID 补齐）、`board.json`、题目快照、点名记录和运行日志，再等待内核退出。运行产物可能保留成员输出、会话标识和本机路径，应留在本地。

`--dry-run` 用运行目录里的临时 mock 成员，通过真实的 Keel HTTP 接口提交任务。LedgerLite mock 的第一张卡先交一份未完成的版本，下一次提交补齐，便于同时验证打回与通过。删掉 `--dry-run` 会使用根目录配置中的真实 CLI，只加载指定的执行成员，另在 C1 加入仅推荐用的 `pi-member`。真实轮传正数预算。内核按适配器实际返回的用量决定何时停止新运行，已启动的运行仍可能产生费用。用量缺失会影响预算和费用统计。

## 四种条件

| 条件 | 派活 | 复核 | 沟通与子卡 |
| --- | --- | --- | --- |
| C0 | 按脚本固定表使用 `--agents` 的前两位，已满足依赖才派，串行推进 | 脚本跑卡片验收，通过就批准，失败就附输出末 40 行打回 | 邮件自动唤醒关闭，子卡不自动批准 |
| C1 | 接受秘书推荐首位，其余同 C0，秘书大脑配置为 `pi-member` + 本地 Qwen | 同 C0 | 同 C0 |
| C2 | 自领，依赖完成后由实验台开放该卡的 `payload.autonomy.selfClaim` | 成员交叉复核，脚本按固定规则对升级分歧采纳第一项 | 邮件自动唤醒关闭，子卡不自动批准 |
| C3 | 同 C2 | 同 C2 | 打开邮件自动唤醒与子卡自动批准 |

C0 的固定表将记录接口、存储、导入导出、README 交给第一位，将新增、汇总、CLI 接线、端到端测试交给第二位。C2、C3 的依赖门槛是实验控制，实际认领人、认领时机和顺序由成员决定。C0–C2 的任务意图要求成员避免主动发邮件或拆子卡，内核当前控制邮件唤醒和子卡审批行为。

## 指标

| 指标 | 计算口径 |
| --- | --- |
| 完成卡数 | 最终黑板上 `zone=tasks` 且 `status=resolved`。同时列出种子完成数和含新增任务的总数。 |
| 总耗时 | 从启动实验内核前到导出及进程退出确认。 |
| Token、费用 | 按 run ID 合并 `runs.usage` 与 `run.finished.usage`，同字段以结束事件为准。Token 为输入、输出、单独计量的缓存读取和缓存写入之和，输入已包含缓存读取时只算一次。费用使用 `totalCostUsd`。统计覆盖不完整时对应总量为 `null`。 |
| 返工 | `item.reviewed` 的 `changes` 次数，加上达到阈值直接升级且仅记录 `peer-review:rejection-threshold` 的打回。 |
| 最终验收 | 在合回后的运行目录重跑每张种子卡的 `acceptance`，全部退出码为 0 才通过。 |
| 用户出场 | 模拟用户点名、人工复核、主权拍板及预算耗尽提醒。一张升级分歧由模拟用户拍板时计一次。种卡、配置和依赖门槛属于实验设置。 |
| 认领抢锁 | `claim.contested` 次数。没有抢锁、swarm offer 或自领事件时用 `null`，表示本轮没有该路径的数据。 |
| 合并冲突 | `worktree.conflict` 次数。只有观测到 worktree 路径才可报 0。 |
| 同文件跨成员改动 | 对每次合并的 `worktree.merged.filesChanged` 去重。同一路径此前由其他成员合回过，本次计一次，成员取事件中的执行者或该卡最近一次持有人。文件清单或归属缺失时为 `null`。 |
| 分工指数 | 按账本顺序取每张卡的首次 `owner.claimed`。相邻两次认领都是同类别时才进入分母，分子是其中由同一成员认领的次数。类别用种子 `payload.keel.tag`，无标签卡会打断相邻关系。随机期望把已观察到的成员标签按原频数无放回重排，即 `Σ nᵢ(nᵢ−1) / [N(N−1)]`。C0 的固定分配也会产生分工值。 |
| 自发子卡、自发邮件 | 成员建卡且有父节点的非种子任务。成员发给另一成员的邮件，每封计一次。 |
| 有效邮件 | 成员邮件中，有后续接收方文件合并且明确归因到该邮件的比例。预留 `worktree.merged.causedByMailSeqs` 作为证据约定，当前内核未提供。读过邮件或改过同一张卡只能证明先后关系。 |
| 成员自行解决分歧 | 成员名下的 `divergence.resolved`、且没有人工拍板或复核升级的分歧数，除以全部 `divergence.opened`。成员解决路径和事件待内核补齐，本轮无法观察时为 `null`。 |

报告中的「内核未提供」对应缺少事件、用量或归因字段，「无样本」表示分母为零。正式实验按计划每种条件至少 3 轮，真实校准和涌现阈值由可迪与用户在开跑前确认。

## 内核对接与验证

- C0 使用现有点名、提交、人工复核、黑板、账本和运行接口。若内核提供 worktree，就在待复核卡的副本里验收，然后由内核合回。
- 各轮通过 `PATCH /api/config/autonomy` 和 `GET/PATCH /api/budget` 配置并监控。当前分支若返回未实现的路由，脚本写日志并跳过对应配置。C2、C3 需要自治配置才能启动。
- C1 的 `GET /api/items/:id/recommend`、C2/C3 的 `swarm.offered`、`POST /api/items/:id/claim`、`POST /api/runs/:runId/review`、`runs.purpose` 及 C3 子卡配置按计划第 3、8 节接入，等接口就绪后实测。
- 目前对接时需确认升级拍板是否会继续处理关联卡，及 cooldown 到期后是否会在没有新事件时重新检查可领卡。C1 还需核对秘书直跑是否记录 `purpose=recommend` 和用量。邮件导致的文件修改及成员内部解决分歧需要可观测的写回接口和账本字段。
- 在 `experiments/` 执行 `node --test`，覆盖依赖排序、指标计算、分工指数和模板冒烟。端到端验收入口是上面的 C0 mock 命令。
