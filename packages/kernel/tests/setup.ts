import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.KEEL_AGENTS_CONFIG = path.join(tmpdir(), `keel-test-${randomUUID()}.json`);
// Tests make their own throwaway workspace and database; never touch ones set from outside.
delete process.env.KEEL_WORKSPACE_DIR;
delete process.env.KEEL_DB_PATH;
