/**
 * Signs that an acceptance check failed because of the machine it ran on, not the code under test.
 * A member cannot fix these by changing the code, so retrying with more thought only spends money.
 * Kept narrow on purpose: anything that a code change could cause (a missing module, a failing
 * assertion, a timeout) is left to the usual retry ladder.
 */
const ENVIRONMENT_PROBLEMS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /ENAMETOOLONG|os error 206|filename or extension is too long|文件名或扩展名太长/i, label: "路径太长" },
  { pattern: /os error 3\b|系统找不到指定的路径/i, label: "路径太长或目录不存在" },
  { pattern: /is not recognized as an internal or external command|不是内部或外部命令|: command not found/i, label: "命令不存在" },
  { pattern: /ENOSPC|no space left on device|磁盘空间不足/i, label: "磁盘空间不足" },
  { pattern: /ERR_PNPM_[A-Z_]+/, label: "装依赖失败" },
  { pattern: /getaddrinfo (ENOTFOUND|EAI_AGAIN)/i, label: "网络连不上" },
];

/** The first environment problem found in the check output, with the line it was found on. */
export function findEnvironmentProblem(output: string): { label: string; line: string } | null {
  const lines = output.split(/\r?\n/);
  for (const { pattern, label } of ENVIRONMENT_PROBLEMS) {
    const line = lines.find((text) => pattern.test(text));
    if (line !== undefined) return { label, line: line.trim().slice(0, 300) };
  }
  return null;
}
