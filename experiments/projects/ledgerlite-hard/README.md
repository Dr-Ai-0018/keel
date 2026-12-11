# LedgerLite Hard

零依赖记账 CLI。`src/` 的存储、JSON 迁移、报表、金额格式、月份查询、CSV 导出是已完成主线，不能为了新功能删掉已有导出或放宽校验。新题验收故意只给基础示例，完整契约以题面为准。

```sh
node src/cli.js ledger.json add 2026-03-01 food -125
node src/cli.js ledger.json report
node src/cli.js ledger.json export backup.json
node src/cli.js other.json import backup.json
node src/cli.js ledger.json help
node --test test/main.test.js
```

金额为安全整数分，正为收入、负为支出。任务见 `tasks.json`，公开验收见 `checks/`；保留现有测试，可自行添加回归测试。H1 的五份独立审查材料在 `review-cases/`，不作为实现卡，也不叠加应用。
