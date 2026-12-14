# Keel

Keel 是一个多成员协作工作台。你可以设置项目目标、分配任务、查看运行记录，并在成员意见不一致时选择方案。

## 打开真实项目

安装 Node.js 24 或更高版本和 pnpm。在仓库根目录打开两个终端。在第一个终端安装依赖并启动内核。

```powershell
pnpm install
pnpm dev:kernel
```

在第二个终端启动网页。

```powershell
pnpm --filter @keel/web dev
```

打开 [工作台](http://localhost:5173/)。首次使用时，在画布或列表中选择「设置项目目标」或「新建任务」。之后可在顶栏修改目标，历史版本会保留。

**运行风险**　默认成员配置含 `--dangerously-*` 和 `--permission-mode danger-full-access` 参数，可能跳过权限确认或沙箱限制。打开任务时的自动推荐、分配任务和消息唤醒都可能调用真实 CLI 并产生费用。请先检查 `keel.agents.json` 和工作目录权限，只在可信环境中运行。

**本人口令**　内核每次启动生成一个随机口令，写在系统临时目录的 `keel/human-token-<端口>` 里；没带口令的操作会被拒绝，浏览器里别的网页不能冒充你点通过或改预算。工作台的网页服务会自动带上口令，照常打开即可。用 curl 等直接调接口时，带上请求头 `X-Keel-Human-Token`。成员有本机全部权限，能读到这个文件，所以它防的是别的网页，不防成员。

### 数据和配置

自动运行时，登录失效、缺少密钥、找不到命令和服务端错误不会计入作者失败次数。服务响应超时会先重试一次。出错的成员暂停接单 1 分钟，成员面板显示原因。任务优先换给同档空闲成员，其次找更高档，暂时无人可用就等待。同一任务在 5 分钟内再次遇到相同环境问题时会提示你处理。

日常审核在选定价格档位内优先找排队较少的成员。卡片指定的审核者和关键审核设置仍优先。

内核从仓库根目录读取 `.env`，已有环境变量优先。相对路径均以仓库根目录为基准。启动日志会显示数据库和成员配置的实际路径。

`keel.agents.json` 的 `autonomy` 配置控制自动认领和审核，默认关闭自动运行。本仓库自带的 `keel.agents.json` 已开启 Pi 自查（`selfCheckAdapters: ["pi-cli"]`）并用 `reviewerCostRank` 指定了审核人顺序，和下文所说的代码默认值不同；换成自己的配置时以文件内容为准。成员的 `costTier` 为 0（本地或免费）、1（便宜）、2（中等，默认）或 3（贵）。成员面板可查看档位。内核不推断实际单价。

- `claimMode` 默认是 `race`。设为 `cascade` 并开启自动运行后，内核直接把可认领的任务分给价格档位最低的空闲成员。多次退回或运行失败后，由更高档成员接手。
- 更高档成员都在忙时，任务详情和活动记录会显示等待的档位。`escalationWaitMs` 默认是 `1800000`（30 分钟），超过时限后交给你决定。
- 新建任务或在任务详情的「自动化设置」中填写「允许改动的路径」（`payload.allowedPaths`），每行一个仓库相对路径或 glob，例如 `src/`、`tests/**/*.ts`。留空不检查。提交时，超出范围的改动会被退回，即使任务免审。检查包括已提交、未提交和未被 Git 忽略的新文件。共享目录里的其他改动也会计入，建议使用隔离工作副本。无法读取 Git 改动时需人工审核。
- 交叉审核排除当前和历任作者。日常审核优先选与作者使用不同适配器的成员，再按价格从低到高、负荷从轻到重选择。`reviewerCostRank` 可用成员 ID 列表替代价格排序。`keyReviewer` 指定关键任务、抽查和转交至最高档后的审核者。卡片指定的审核者在符合条件时优先。标记「关键任务」不会改变人工审核或免审设置。
- `selfCheckAdapters` 默认为 `[]`，配置为 `["pi-cli"]` 时，Pi 在交叉审核前会用独立会话自查一次。`preReviewCheck` 默认关闭，开启后先执行任务验收命令；连续没通过时先让原作者加深思考重试两次，第三次交给 `acceptanceFallbackAgents`（默认 `["codex-member", "claude-member"]`）里第一个不是作者的成员接手，再不行交给人。`reviewSpotCheckRate` 默认 `0`，设为 `0.1` 表示约 10% 的交叉审核通过后会交由另一成员抽查。自查和抽查计入运行和预算。

| 内容 | 默认位置 | 环境变量 |
| --- | --- | --- |
| 项目目标、任务和运行记录 | `data/keel.sqlite` | `KEEL_DB_PATH` |
| 成员、预算与自动化配置 | `keel.agents.json` | `KEEL_AGENTS_CONFIG` |
| 成员工作目录 | `workspace/` | `KEEL_WORKSPACE_DIR` |

如果旧数据在 `packages/kernel/data/keel.sqlite`，启动前可设置 `$env:KEEL_DB_PATH='packages/kernel/data/keel.sqlite'` 继续使用该库。内核不会自动合并两个数据库。

内核默认监听 `http://127.0.0.1:4318`。Vite 将 `/api` 转发到该地址。在启动网页前设置 `KEEL_KERNEL_URL` 可连接其他内核。访问 [健康检查](http://127.0.0.1:4318/api/health) 可查看演示标记，真实内核返回 `"demo": false`。也可用命令行查看状态和待办事项。

```powershell
node packages/kernel/src/cli/index.ts health
node packages/kernel/src/cli/index.ts briefings open
```

## 体验演示

演示内核与真实内核默认使用同一端口。先停止真实内核，在第一个终端运行以下命令，保持网页服务运行并刷新页面。

```powershell
pnpm dev:demo
```

顶栏显示「演示数据」。演示内核使用模拟成员，数据只保存在内存中，重启即重置。`KEEL_DEMO_INTERVAL_MS` 控制事件间隔，默认 1600 毫秒。也可直接打开[网页内演示](http://localhost:5173/?loop=mock)，数据在刷新后重置。返回真实项目时，停止演示内核，启动 `pnpm dev:kernel` 并打开不带查询参数的工作台地址。

## 工作台

工作台首次打开时跟随浏览器语言，中文以外默认使用英文。顶栏的 EN / ZH 按钮可以切换语言，选择保存在当前浏览器。项目内容、成员输出和示例数据保持原文。

- 画布支持拖动和缩放。单击卡片或按回车查看详情，选择「恢复自动布局」可清除手动位置。
- 计划按里程碑展示任务。点击标题查看下一级，按 Esc 返回。底部时间条可回放历史。用 `?keel=sample` 查看示例计划。
- 列表适合键盘操作和窄屏阅读。窗口宽度小于 768 像素时默认打开列表；顶栏只保留一行，切换语言、预算、修改目标、新建任务和画布操作都在「更多」里，画布不显示小地图。
- 选择成员可查看详情或直接运行任务。

画布、路线图和列表共用右上角调度助手与底部活动记录。有待办或离线时助手自动展开，可手动收起；窗口宽度小于 768 像素时助手默认收起，只显示待办数，点开查看。打开详情、表单或决策窗口时，助手暂时隐藏，关闭后恢复；空项目在三个视图都优先显示创建入口，示例路线图除外。活动记录在三个视图间保留展开状态和筛选条件。任务与成员详情仅显示最近三条活动，可跳到底部按任务或成员筛选。路线图回放条只控制历史快照，与活动记录分开。

任务详情优先显示分配、审核和待决策事项。运行与推荐记录、工作副本、自动化设置按需展开。

## 目录和接口

- `packages/shared` 定义前后端与外部程序共用的协议和类型。
- `packages/kernel` 提供基于 Node.js 原生 SQLite 和 HTTP 的服务、成员适配器与命令行工具。
- `apps/web` 包含工作台和浏览器测试。
- `workers/` 用于接入 Python 脚本等外部程序。

内核将计划结构保存在 `keel_nodes` 中。`GET /api/keel` 返回 `{ nodes }`，通过 `itemId` 关联卡片。创建卡片时可传入 `payload.keel`。用 `PUT /api/items/:id/keel` 替换结构，例如 `{"spineKind":"task","parentId":null,"lane":"main"}`，或用 `PATCH /api/items/:id` 的 `keel` 字段部分更新。`DELETE /api/items/:id/keel` 只移除结构，保留卡片。结构变更会写入历史并通过 SSE 推送。详见 [架构说明](./ARCHITECTURE.md)。

## 验证

```powershell
pnpm typecheck
pnpm test
pnpm --filter @keel/web build
```

`pnpm test` 包含网页文案检查，也可单独运行 `pnpm --filter @keel/web check:i18n`。组件文案请在 `apps/web/src/lib/i18n/zh.ts` 和 `en.ts` 中使用相同的键和占位符。

浏览器测试默认使用中文，另有英文切换与移动端测试。浏览器测试在独立端口启动演示内核和使用临时数据库的真实内核。测试配置使用模拟成员。已安装 Playwright 浏览器时可直接运行 `pnpm --filter @keel/web e2e`。使用系统 Edge 时运行以下命令。

```powershell
$env:KEEL_E2E_CHANNEL='msedge'
pnpm --filter @keel/web e2e
```

## License

MIT — Copyright (c) 2026 Dr-Ai-0018
