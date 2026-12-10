import { access } from "node:fs/promises";
import { test } from "node:test";

test("the CLI entry point exists", async () => {
  await access(new URL("../src/cli.js", import.meta.url));
});
