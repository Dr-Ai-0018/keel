# Keel Architecture (v0.1)

> **轻内核 + 人类轻主导 + 前期固定秘书 + 自治蜂群社会 + 主辅异构插拔**

## 1. 核心定位与五条原则

Keel 不是“一键无人交付”的自动化流水线，而是面向**主动创造者**的多模型协作内核：

1. **人类主权，但不要求人类全程指挥。**
2. **Agent 自治，但不脱离共同目标。**
3. **认知共享，但不强制共享全部思考过程。**
4. **秘书协调，但不垄断信息与决策。**
5. **追求效率，但不以消除人类参与为代价。**

## 2. 技术路线：主 + 辅

- **主（控制面 + 可视化契约）：全栈 TypeScript（Node 24 + pnpm workspace）**
  - `packages/shared`：前后端、CLI、外部 Worker 共用的纯类型与协议定义。
  - `packages/kernel`：轻内核（SQLite WAL 双轨共享黑板、事件总线、切片单 Owner 锁、固定秘书、Harness 适配器运行时、HTTP + SSE 网关、超薄 CLI）。
  - `apps/web`（后置）：可视化三栏工作台，按 `packages/shared` 与网关契约独立接入。
- **辅（执行面 + 专项能力）：语言无关，按统一契约插拔**
  - 原生 CLI Harness：Codex CLI、Claude Code CLI、Pi 等。
  - 专项 Worker（`workers/`）：Python（PyTorch / 遥感科研 / 向量检索）、Go/Rust 工具等，通过同一套 HTTP API 或 CLI 与黑板交互。

## 3. 双轨混合存储

- **SQLite（Node 24 原生 `node:sqlite`，WAL 模式）**
  - `ledger_events`（只追加账本）：永不原地修改或删除，记录自增 `seq`、时间、`actor`、`kind`、`ref_id`、`payload` JSON，完整保留思维与决策演化链。
  - `board_items`（活快照）：按 `zone` 分区（`intent` / `tasks` / `divergences` / `artifacts` / `ideas` / `proposals`），维护切片单 `owner`、`owner_state`（`idle | editing | waiting | reviewing | done`）、`status`（支持 `active | superseded | archived`）、灵活 `payload` JSON 和可选 `file_path`。
  - `agents` / `runs`：记录接入成员、已验证能力标签及受超时保护的运行记录。
- **本地文件系统（`workspace/`）**
  - 长文档、代码、实验日志直接落盘为真实文件，SQLite 仅保存路径与摘要。

## 4. 秘书与人类主权闭环

- 秘书（前期固定角色）订阅三类高价值事件：`divergence.opened`、`task.blocked`、`highlight.flagged`，整理为简报推送给前端/CLI。
- 人类主权抽象为三个一等动作：
  - `adopt`：采纳某方方案；
  - `debate`：提出追问，继续一轮讨论；
  - `override_experiment`：行使主权，理解反对理由后仍决定投入资源验证人类猜想，同时保留原反对记录。
