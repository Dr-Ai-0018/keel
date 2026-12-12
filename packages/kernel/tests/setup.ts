import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.KEEL_AGENTS_CONFIG = path.join(tmpdir(), `keel-test-${randomUUID()}.json`);
