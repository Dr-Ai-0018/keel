import assert from "node:assert/strict";
import test from "node:test";
import { findEnvironmentProblem } from "../src/services/autonomy/acceptance-environment.ts";

test("machine problems in check output are recognised with the line they appear on", () => {
  assert.deepEqual(findEnvironmentProblem("ok\n'tsc' 不是内部或外部命令，也不是可运行的程序\n"), {
    label: "命令不存在", line: "'tsc' 不是内部或外部命令，也不是可运行的程序",
  });
  assert.equal(findEnvironmentProblem("Error: ENAMETOOLONG: name too long, open 'a'")?.label, "路径太长");
  assert.equal(findEnvironmentProblem(" ERR_PNPM_NO_OFFLINE_TARBALL  A package is missing")?.label, "装依赖失败");
  assert.equal(findEnvironmentProblem("Error: ENOSPC: no space left on device")?.label, "磁盘空间不足");
});

test("ordinary code failures are not treated as machine problems", () => {
  assert.equal(findEnvironmentProblem("AssertionError [ERR_ASSERTION]: Expected values to be strictly equal"), null);
  assert.equal(findEnvironmentProblem("Error [ERR_MODULE_NOT_FOUND]: Cannot find module './missing.ts'"), null);
  assert.equal(findEnvironmentProblem("src/a.ts(3,1): error TS2304: Cannot find name 'x'."), null);
  assert.equal(findEnvironmentProblem("Error: ENOENT: no such file or directory, open 'fixtures/a.json'"), null);
});
