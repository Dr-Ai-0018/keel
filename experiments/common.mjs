import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const experimentsDir = path.dirname(fileURLToPath(import.meta.url));
export const repoDir = path.dirname(experimentsDir);
export const human = "human-owner";
export const isActiveRun = (run) => run.state === "queued" || run.state === "running";
export const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));
export const writeJson = (file, data) => writeFile(file, JSON.stringify(data, null, 2) + "\n", "utf8");

export function sortTasks(tasks, validateCommand = acceptanceArgs) {
  if (!Array.isArray(tasks) || tasks.length === 0) throw new Error("题目种子必须包含任务");
  const byKey = new Map();
  for (const task of tasks) {
    if (!task.key || byKey.has(task.key) || !Array.isArray(task.dependsOn)) {
      throw new Error("题目种子存在重复或无效的任务");
    }
    validateCommand(task.acceptanceCommand ?? task.acceptance);
    if (task.hiddenCheck) acceptanceArgs(task.hiddenCheck);
    if (task.allowedPaths !== undefined && (!Array.isArray(task.allowedPaths) || !task.allowedPaths.length
        || task.allowedPaths.some((pattern) => typeof pattern !== "string" || !pattern
          || pattern.startsWith("/") || pattern.includes("\\") || pattern.split("/").includes("..")))) {
      throw new Error("allowedPaths 必须是项目内的 glob 列表");
    }
    byKey.set(task.key, task);
  }
  const sorted = [];
  const visiting = new Set();
  const visited = new Set();
  function visit(key) {
    if (visited.has(key)) return;
    if (visiting.has(key)) throw new Error(`任务存在循环依赖或父子关系：${key}`);
    const task = byKey.get(key);
    if (!task) throw new Error(`任务引用不存在的 key：${key}`);
    visiting.add(key);
    for (const dep of task.dependsOn) visit(dep);
    const parent = task.payload?.keel?.parentId ?? task.payload?.keel?.parent;
    if (parent) visit(parent);
    visiting.delete(key);
    visited.add(key);
    sorted.push(task);
  }
  for (const key of byKey.keys()) visit(key);
  return sorted;
}

function acceptanceArgs(command) {
  const match = /^node --test ([\w.-]+(?:\/[\w.-]+)*\.(?:mjs|js))$/.exec(command);
  if (!match || match[1].split("/").some((part) => part === ".." || part === ".")) {
    throw new Error("验收命令格式为 node --test <项目内的 JS 文件>");
  }
  return ["--test", match[1]];
}

export function localProcessEnv() {
  const allowed = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TMP|TEMP|TMPDIR|USERPROFILE|HOME|HOMEDRIVE|HOMEPATH|LOCALAPPDATA|APPDATA|LANG)$/i;
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key)));
}

export function terminateTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    const killer = spawn(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
      ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    killer.on("error", () => child.kill("SIGKILL"));
    killer.on("close", () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    });
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

export function runAcceptance(task, cwd, timeoutMs = 60_000) {
  const args = acceptanceArgs(task.acceptanceCommand ?? task.acceptance);
  if (timeoutMs <= 0) return Promise.resolve({ passed: false, timedOut: true, output: "验收时限已到" });
  const child = spawn(process.execPath, args, {
    cwd, env: localProcessEnv(), windowsHide: true, detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return new Promise((resolve, reject) => {
    let output = "";
    let timedOut = false;
    const capture = (chunk) => { output = (output + chunk).slice(-32000); };
    child.stdout.setEncoding("utf8").on("data", capture);
    child.stderr.setEncoding("utf8").on("data", capture);
    const timer = setTimeout(() => {
      timedOut = true;
      terminateTree(child);
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ passed: code === 0 && !timedOut, timedOut, output: output.trim() });
    });
  });
}

export function tailFeedback(output) {
  return output.split(/\r?\n/).slice(-40).join("\n")
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[URL 已省略]")
    .replace(/\bBearer\s+[^\s"'<>]+/gi, "Bearer [已省略]")
    .replace(/\b([\w.-]*(?:token|secret|api[_-]?key|password|cookie)[\w.-]*)\s*[:=]\s*[^\s"'<>]+/gi, "$1=[已省略]");
}

export function acceptanceWorkspace(runDir, events, id) {
  const worktree = events.findLast((event) =>
    event.refId === id && (event.kind === "worktree.created" || event.kind === "worktree.removed"));
  if (!worktree || worktree.kind === "worktree.removed") return runDir;
  const cwd = worktree.payload.path ?? worktree.payload.worktreePath;
  const relative = cwd && path.isAbsolute(cwd) && path.relative(`${runDir}-worktrees`, cwd);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("验收副本路径超出当前实验的 Git worktree 目录");
  }
  return cwd;
}

export function isMain(url) {
  return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(url);
}
