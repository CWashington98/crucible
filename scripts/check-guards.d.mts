export declare const CORE_IO_ALLOWLIST: ReadonlySet<string>;
export declare const MAX_DOUBLE_CASTS: number;

export interface GuardCheckResult {
  readonly ok: boolean;
  readonly filesChecked: number;
  readonly doubleCastCount: number;
  readonly violations: readonly string[];
}

export declare function checkGuards(rootDir: string): GuardCheckResult;
