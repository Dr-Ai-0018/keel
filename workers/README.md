# Workers（辅语言扩展位）

这里用于放置非 TypeScript 的专项 Worker、科研脚本或本地能力服务（例如 Python 的 PyTorch 训练、遥感影像处理、`chat_archaeology` 检索包装，或 Go/Rust 独立工具）。

## 接入约定

所有 Worker 与 `Keel Kernel` 之间保持语言无关，统一通过本地 HTTP API（默认 `http://127.0.0.1:4318`）或 `keel` CLI 交互：

- 读取共享黑板快照：`GET /api/board?zone=intent`
- 写入产出卡片或分歧：`POST /api/board/items`
- 订阅实时事件流：`GET /api/events/stream`（SSE）
- 长文档/代码/实验日志直接写入项目 `workspace/`，在卡片的 `filePath` 字段中登记相对路径。
