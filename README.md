# Keel

> **轻内核 + 人类轻主导 + 前期固定秘书 + 自治蜂群社会 + 主辅异构插拔**

Keel 是一个面向**主动创造者**的轻量多 Agent 协作内核。它不追求把人类踢出局的“一键全自动交付”，而是通过双轨共享黑板、切片单 Owner 锁、固定秘书分歧整理与人类主权拍板机制，让人与异构 AI（Codex、Claude Code、Pi 以及 Python 等专项 Worker）在保持各自独立性的同时共同推进项目与成长。

架构详情见 [ARCHITECTURE.md](./ARCHITECTURE.md)。

## 目录结构

- `packages/shared`：前后端与外部 Worker 共用的 TypeScript 协议与类型。
- `packages/kernel`：基于 Node 24 原生 `node:sqlite`（WAL 模式）与 `node:http` 的轻内核、固定秘书、Harness 适配器与超薄 CLI。
- `apps/web`：蜂群社会画布。共享背景即画布，原始构想居中，成员走到自己持有的切片上，读写与邮件以脉冲呈现；秘书停在人身边，只在分歧、阻塞、高光时亮信标，人类在决策剧场里拍板。
- `workers/`：语言无关的“辅”能力扩展位（如 Python PyTorch / 科研脚本 / 检索服务）。
- `workspace/`：项目真实文件产物区。

## 快速开始

前置要求：`Node.js >= 24`、`pnpm`。

```powershell
pnpm install
pnpm typecheck
pnpm test
pnpm dev:kernel
```

内核默认监听 `http://127.0.0.1:4318`，可用超薄 CLI 自测：

```powershell
node packages/kernel/src/cli/index.ts health
node packages/kernel/src/cli/index.ts intent "项目构想" "验证多模型共创闭环"
node packages/kernel/src/cli/index.ts briefings open
```

## 工作台（apps/web）

不接真实 CLI、不消耗额度的本地演示：内存账本 + mock 成员组成的小社会，持续产生真实事件流。

```powershell
pnpm dev:demo
```

另开一个终端：

```powershell
pnpm --filter @keel/web dev
```

打开 `http://localhost:5173/`。Vite 把 `/api` 代理到 `127.0.0.1:4318`，可用 `KEEL_KERNEL_URL` 指向其他内核；演示节奏可用 `KEEL_DEMO_INTERVAL_MS` 调整（默认 1600）。演示重启会清空账本，页面会自动重新引导。

- **画布**：拖动卡片会记住位置，「恢复自动布局」可清除；缩放决定细节层级，双击或回车打开卡片。
- **龙骨**：把唯一主线清单画成一条龙骨。里程碑是肋骨，任务是挂着成员头像的椎骨；支线和试验画成伴随主线的小龙骨。双击或点标题钻进下一层，Esc 退回；底部回放条可以倒带到账本里的任意时刻。`?keel=sample` 用示例数据直接打开。
- **列表**：同一片共享背景的阅读顺序，是键盘与窄屏的替代路径；768px 以下默认进入列表。
- **成员面板**：点击成员即可绕过秘书直接点名运行。

龙骨结构由内核保存在 `keel_nodes` 中。客户端用 `GET /api/keel` 读取扁平的 `{ nodes }`，按 `itemId` 和黑板卡片关联。建卡仍接收 `payload.keel`。用 `PUT /api/items/:id/keel` 传入整份结构（如 `{"spineKind":"task","parentId":null,"lane":"main"}`），或用 `PATCH /api/items/:id` 的 `keel` 字段更新部分结构。用 `DELETE /api/items/:id/keel` 移除结构，卡片保留。结构变更随账本和 SSE 发出，供网页回放。

验证：

```powershell
pnpm --filter @keel/web build
```

浏览器冒烟（自行在独立端口启动演示内核与页面）。已安装 Playwright 浏览器时直接运行；也可以用系统里的 Edge：

```powershell
$env:KEEL_E2E_CHANNEL='msedge'; pnpm --filter @keel/web e2e
```

## License

MIT — Copyright (c) 2026 Dr-Ai-0018
