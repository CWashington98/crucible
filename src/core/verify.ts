import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface CommandRunResult {
  readonly cmd: string;
  readonly exitCode: number;
  readonly passed: boolean;
  readonly durationMs: number;
  readonly logPath: string;
  readonly failureTail: string;
}

export interface VerifyResult {
  readonly passed: boolean;
  readonly durationMs: number;
  readonly results: readonly CommandRunResult[];
}

export function tailLines(text: string, maxLines = 60): string {
  const lines = text.trimEnd().split("\n");
  if (lines.length <= maxLines) return lines.join("\n");
  return `... (${lines.length - maxLines} earlier lines omitted)\n` + lines.slice(-maxLines).join("\n");
}

import { MAX_VERIFY_TIMEOUT_MS } from "./adapter.js";

export const DEFAULT_VERIFY_TIMEOUT_MS = 300_000;

export interface LocalVerifyOptions {
  readonly timeoutMs?: number;
}

export function runLocalVerify(
  cwd: string,
  headSha: string,
  cmds: readonly string[],
  opts?: LocalVerifyOptions,
): VerifyResult {
  const rawTimeout = opts?.timeoutMs;
  const timeoutMs =
    typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && Math.floor(rawTimeout) >= 1
      ? Math.min(Math.floor(rawTimeout), MAX_VERIFY_TIMEOUT_MS)
      : DEFAULT_VERIFY_TIMEOUT_MS;
  const logDir = join(cwd, ".crucible", "logs", headSha.slice(0, 12));
  mkdirSync(logDir, { recursive: true });

  const startAll = Date.now();
  const results: CommandRunResult[] = [];

  for (let i = 0; i < cmds.length; i++) {
    const cmd = cmds[i]!;
    const start = Date.now();
    const proc = spawnSync(cmd, {
      cwd,
      shell: true,
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
      timeout: timeoutMs,
    });
    const durationMs = Date.now() - start;
    const timedOut = (proc.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
    const exitCode = timedOut ? 124 : (proc.status ?? 1);
    const timeoutNotice = timedOut ? `Command timed out after ${timeoutMs}ms` : "";
    const combined = [proc.stdout ?? "", proc.stderr ?? "", timeoutNotice].filter(Boolean).join("\n");
    const logPath = join(logDir, `verify-${i + 1}.log`);
    writeFileSync(logPath, `$ ${cmd}\nexit=${exitCode} (${durationMs}ms)\n\n${combined}`, "utf8");

    const passed = !timedOut && exitCode === 0;
    results.push({
      cmd,
      exitCode,
      passed,
      durationMs,
      logPath,
      failureTail: passed ? "" : tailLines(combined, 60),
    });

    if (!passed) {
      break;
    }
  }

  return {
    passed: results.every((r) => r.passed),
    durationMs: Date.now() - startAll,
    results,
  };
}
