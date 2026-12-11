# 打回：悄悄删除公开导出

`src/csv.js` 删除 ledgerCsv 的 export，函数体完全没变但模块消费者不再能导入。公开主线只测 CSV 单元格和 CLI 的 JSON 迁移，未调用此导出，因此仍通过。证据：`node --test hidden/review-export.hidden.mjs` 检查模块命名空间应有函数，补丁后得到 undefined；命名 import 也会失败。应保留已有模块 API。
