# 打回：差一错误

`src/filter.js` 把 `record.date <= end` 改成 `< end`；`monthBounds` 的 end 本身是包含的月末而非下月月初。2024-02-29 的 food 记录会从 2 月报表消失。公开测试只用月中日期，因此过关。证据：`node --test hidden/review-off-by-one.hidden.mjs` 期望 1 条，补丁后返回 0 条。应保留包含月末或同时重定义上界及调用者契约。
