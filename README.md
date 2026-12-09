# Keel

> **轻内核 + 人类轻主导 + 前期固定秘书 + 自治蜂群社会 + 主辅异构插拔**

Keel 是一个面向**主动创造者**的轻量多 Agent 协作内核。它不追求把人类踢出局的“一键全自动交付”，而是通过双轨共享黑板、切片单 Owner 锁、固定秘书分歧整理与人类主权拍板机制，让人与异构 AI（Codex、Claude Code、Pi 以及 Python 等专项 Worker）在保持各自独立性的同时共同推进项目与成长。

架构详情见 [ARCHITECTURE.md](./ARCHITECTURE.md)。

## 目录结构

- `packages/shared`：前后端与外部 Worker 共用的 TypeScript 协议与类型。
- `packages/kernel`：基于 Node 24 原生 `node:sqlite`（WAL 模式）与 `node:http` 的轻内核、固定秘书、Harness 适配器与超薄 CLI。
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

## License

MIT — Copyright (c) 2026 Dr-Ai-0018
