import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

test("README shows every CLI command and how to run tests", async () => {
  const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
  for (const command of ["add", "report", "import", "export"]) {
    assert.match(readme, new RegExp(`node src/cli\\.js \\S+ ${command}\\b`));
  }
  assert.match(readme, /node --test/);
});
