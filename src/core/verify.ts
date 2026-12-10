import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_VERIFY_TIMEOUT_MS, MAX_VERIFY_TIMEOUT_MS } from "./adapter.js";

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

export interface LocalVerifyOptions {
  readonly timeoutMs?: number;
}

/** How long a process group gets to exit after SIGTERM before SIGKILL, and again after SIGKILL. */
const PROCESS_GROUP_GRACE_MS = 2_000;
const PROCESS_GROUP_POLL_MS = 25;

/**
 * On POSIX each verify command runs as the leader of its own process group, so a
 * timeout can take down everything the command started. Windows has no process
 * groups addressable by `kill(-pid)`, so there it keeps Node's single-process kill.
 */
export const OWN_PROCESS_GROUP = process.platform !== "win32";

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Sends `signal` to every process in group `pgid`; false when the group no longer exists. */
function signalProcessGroup(pgid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (err) {
    // EPERM means the group still exists but holds a process we may not signal.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function waitForProcessGroupExit(pgid: number, ms: number): boolean {
  const deadline = Date.now() + ms;
  while (signalProcessGroup(pgid, 0)) {
    if (Date.now() >= deadline) return false;
    sleepSync(PROCESS_GROUP_POLL_MS);
  }
  return true;
}

/**
 * Terminates every process in group `pgid`: SIGTERM, a short grace period, then
 * SIGKILL. Returns once the group is gone or the second grace period runs out.
 */
export function killProcessGroup(pgid: number): void {
  if (!signalProcessGroup(pgid, "SIGTERM")) return;
  if (waitForProcessGroupExit(pgid, PROCESS_GROUP_GRACE_MS)) return;
  signalProcessGroup(pgid, "SIGKILL");
  waitForProcessGroupExit(pgid, PROCESS_GROUP_GRACE_MS);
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
    // `detached` makes the shell a process-group leader (setsid). Node's spawnSync
    // honours it at runtime, but @types/node leaves it out of SpawnSyncOptions, so
    // the options go through a non-literal object. The process-group regression
    // test in tests/boundaries.test.ts fails if this ever stops working.
    const spawnOptions = {
      cwd,
      shell: true,
      encoding: "utf8" as const,
      maxBuffer: 20 * 1024 * 1024,
      timeout: timeoutMs,
      detached: OWN_PROCESS_GROUP,
    };
    const proc = spawnSync(cmd, spawnOptions);
    // spawnSync only signals the shell when it aborts a run (timeout or maxBuffer).
    // Anything the shell started would be orphaned and keep running, possibly
    // holding locks, so take down the whole group before reporting the result.
    if (proc.error && OWN_PROCESS_GROUP && typeof proc.pid === "number" && proc.pid > 0) {
      killProcessGroup(proc.pid);
    }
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
