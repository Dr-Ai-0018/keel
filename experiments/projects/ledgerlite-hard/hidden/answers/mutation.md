# 打回：修改调用者对象

`src/storage.js` 给 record.category 原地赋值；validateRecord 约定仅校验、返回原记录，不负责规范化。调用者的 `" Food "` 会悄悄变成 `"Food"`，冻结对象甚至会抛 TypeError。公开样例没有边缘空白且可变，因此通过。证据：`node --test hidden/review-mutation.hidden.mjs` 检查深相等及冻结输入；补丁后失败。应将规范化留在显式的 normalizeCategory 中。
