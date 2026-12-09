import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ACTIVE_STAGES,
  checkInvariants,
  createInitialState,
  enabledEdges,
  isTerminalStage,
  needsSecurityCheck,
  parseSha,
  transition,
  TRANSITION_TABLE,
  type IntegrateState,
  type RunEvent,
  type RunState,
  type TransitionEdge,
} from "../src/core/graph.js";

const EVENTS: readonly RunEvent[] = [
  { type: "SLICE_ACCEPTED" },
  { type: "PREFLIGHT_OK", baseLive: true },
  { type: "PREFLIGHT_OK", baseLive: false },
  { type: "PREFLIGHT_FAILED", reason: "dead base" },
  { type: "BUILD_COMPLETED", headSha: "sha-1", highRiskTouched: false },
  { type: "BUILD_COMPLETED", headSha: "sha-2", highRiskTouched: true },
  { type: "BUILD_COMPLETED", headSha: "   ", highRiskTouched: false },
  { type: "VERIFY_PASSED" },
  { type: "VERIFY_FAILED", reason: "unit test failed" },
  { type: "PROOF_PASSED", proofSha: "sha-1" },
  { type: "PROOF_PASSED", proofSha: "sha-2" },
  { type: "PROOF_PASSED", proofSha: "sha-stale" },
  { type: "PROOF_FAILED", reason: "missing screenshot" },
  { type: "SECURITY_CHECK_PASSED", checkedSha: "sha-1" },
  { type: "SECURITY_CHECK_PASSED", checkedSha: "sha-2" },
  { type: "SECURITY_CHECK_PASSED", checkedSha: "sha-stale" },
  { type: "REVIEW_APPROVED", reviewedSha: "sha-1" },
  { type: "REVIEW_APPROVED", reviewedSha: "sha-2" },
  { type: "REVIEW_APPROVED", reviewedSha: "sha-stale" },
  { type: "REVIEW_FINDINGS", blockingCount: 1 },
  { type: "INTEGRATED" },
  { type: "RETRO_RECORDED" },
  { type: "CIRCUIT_BREAKER", reason: "revert detected" },
];

interface Explored {
  readonly states: ReadonlyMap<string, RunState>;
  readonly successors: ReadonlyMap<string, ReadonlySet<string>>;
  readonly usedEdges: ReadonlySet<TransitionEdge>;
  readonly transitionsChecked: number;
}

/**
 * Exhaustive BFS from the initial state over EVENTS. Every (state, event) pair
 * is checked against the table, monotonic risk, security evidence and terminal
 * absorption as it is visited, so a violation fails with the exact state and event.
 */
function explore(start: RunState): Explored {
  const key = (s: RunState): string => JSON.stringify(s);
  const states = new Map<string, RunState>([[key(start), start]]);
  const successors = new Map<string, Set<string>>();
  const usedEdges = new Set<TransitionEdge>();
  const queue: RunState[] = [start];
  let transitionsChecked = 0;

  while (queue.length > 0) {
    const current = queue.shift()!;
    const currentKey = key(current);
    const where = `state ${currentKey}`;
    assert.deepEqual(checkInvariants(current), [], `Invariant violation in ${where}`);
    successors.set(currentKey, new Set());

    for (const ev of EVENTS) {
      transitionsChecked++;
      const ctx = `${ev.type} ${JSON.stringify(ev)} in ${where}`;
      const res = transition(current, ev);
      const edges = enabledEdges(current, ev);

      // TRANSITION_TABLE equivalence: transition() accepts exactly when one table edge is
      // enabled, never two, and it lands where that edge says.
      assert.ok(edges.length <= 1, `Ambiguous table edges for ${ctx}: ${JSON.stringify(edges.map((e) => e.guard))}`);
      assert.equal(res.ok, edges.length === 1, `transition() and TRANSITION_TABLE disagree on ${ctx}`);
      if (!res.ok) continue;
      const edge = edges[0]!;
      usedEdges.add(edge);
      assert.equal(res.next.stage, edge.to, `Table says ${edge.to} but transition() went to ${res.next.stage} for ${ctx}`);
      if (edge.to === "ESCALATE_HUMAN") {
        assert.equal(res.effects[0]?.type, "NOTIFY_HUMAN", `Escalation must notify a human: ${ctx}`);
      }

      // Monotonic risk: once true, never false again on any transition.
      assert.ok(
        !current.highRiskTouched || res.next.highRiskTouched,
        `highRiskTouched was downgraded by ${ctx}`,
      );

      // Terminal absorption: a terminal state is never changed by an accepted event.
      if (isTerminalStage(current.stage)) {
        assert.deepEqual(res.next, current, `Terminal state moved on ${ctx}`);
        assert.deepEqual(res.effects, [], `Terminal state emitted effects on ${ctx}`);
      }

      // Security evidence: approval of a high-risk run implies a check on that exact SHA.
      if (res.next.stage === "INTEGRATE" || res.next.stage === "RETRO") {
        assert.equal(res.next.securityCheckedSha !== null || !res.next.highRiskTouched, true, ctx);
        if (res.next.highRiskTouched) assert.equal(res.next.securityCheckedSha, res.next.headSha, ctx);
      }

      const nextKey = key(res.next);
      successors.get(currentKey)!.add(nextKey);
      if (!states.has(nextKey)) {
        states.set(nextKey, res.next);
        queue.push(res.next);
      }
    }
  }
  return { states, successors, usedEdges, transitionsChecked };
}

describe("graph state machine (formal model check)", () => {
  const explored = explore(createInitialState({ maxVerifyFailures: 2, maxReviewRounds: 2 }));
  const all = [...explored.states.values()];

  it("explores a broad state space and reaches both outcomes", () => {
    assert.ok(explored.states.size > 100, `Expected broad state-space exploration, got ${explored.states.size}`);
    assert.ok(all.some((s) => s.stage === "INTEGRATE"), "Happy path must be able to reach INTEGRATE");
    assert.ok(all.some((s) => s.stage === "RETRO"), "Happy path must be able to reach RETRO");
    assert.ok(all.some((s) => s.stage === "ESCALATE_HUMAN"), "Escalation must be reachable");
  });

  it("TRANSITION_TABLE and transition() agree on every reachable (state, event) pair, and every edge is live", () => {
    // Per-pair equivalence is asserted inside explore(); here prove the table has no dead edges.
    const dead = TRANSITION_TABLE.filter((e) => !explored.usedEdges.has(e));
    assert.deepEqual(
      dead.map((e) => `${e.from} -${e.event}[${e.guard ?? ""}]-> ${e.to}`),
      [],
      "Edges in TRANSITION_TABLE never exercised by any reachable state",
    );
    assert.ok(explored.transitionsChecked > 1000);
  });

  it("every APPROVED state has a verified headSha, and high-risk approval has securityCheckedSha === headSha", () => {
    const approved = all.filter((s): s is Extract<RunState, { stage: "INTEGRATE" | "RETRO" }> =>
      s.stage === "INTEGRATE" || s.stage === "RETRO",
    );
    assert.ok(approved.length > 0);
    assert.ok(approved.some((s) => s.highRiskTouched), "model must cover high-risk approvals");
    assert.ok(approved.some((s) => !s.highRiskTouched), "model must cover low-risk approvals");
    for (const s of approved) {
      assert.ok(parseSha(s.headSha), `approved without headSha: ${JSON.stringify(s)}`);
      if (s.highRiskTouched) assert.equal(s.securityCheckedSha, s.headSha, JSON.stringify(s));
    }
  });

  it("highRiskTouched is monotonic along every path (no state is both reachable high and later low)", () => {
    // Per-edge monotonicity is asserted inside explore(); here also show downgrade attempts were exercised:
    // a high-risk state accepted a low-risk BUILD_COMPLETED and stayed high-risk.
    const highBuilds = all.filter((s) => s.stage === "BUILD" && s.highRiskTouched);
    assert.ok(highBuilds.length > 0);
    for (const s of highBuilds) {
      const res = transition(s, { type: "BUILD_COMPLETED", headSha: "sha-1", highRiskTouched: false });
      assert.ok(res.ok && res.next.highRiskTouched, "low-risk fix round must not clear highRiskTouched");
    }
  });

  it("is deadlock-free: every non-terminal reachable state accepts at least one event, and a terminal is reachable from every state", () => {
    for (const [k, s] of explored.states) {
      if (isTerminalStage(s.stage)) continue;
      assert.ok(explored.successors.get(k)!.size > 0, `Deadlock (no enabled event) in ${k}`);
    }
    // No livelock either: from every state some terminal state is reachable.
    const canFinish = new Set<string>();
    for (const [k, s] of explored.states) if (isTerminalStage(s.stage)) canFinish.add(k);
    let changed = true;
    while (changed) {
      changed = false;
      for (const [k, succ] of explored.successors) {
        if (canFinish.has(k)) continue;
        if ([...succ].some((n) => canFinish.has(n))) {
          canFinish.add(k);
          changed = true;
        }
      }
    }
    const stuck = [...explored.states.keys()].filter((k) => !canFinish.has(k));
    assert.deepEqual(stuck, [], "States that can never reach RETRO or ESCALATE_HUMAN");
  });

  it("terminal states absorb: ESCALATE_HUMAN accepts nothing, RETRO only idempotent RETRO_RECORDED", () => {
    const escalated = all.filter((s) => s.stage === "ESCALATE_HUMAN");
    const retro = all.filter((s) => s.stage === "RETRO");
    assert.ok(escalated.length > 0 && retro.length > 0);
    for (const s of escalated) {
      for (const ev of EVENTS) {
        assert.equal(transition(s, ev).ok, false, `ESCALATE_HUMAN accepted ${ev.type}`);
      }
    }
    for (const s of retro) {
      for (const ev of EVENTS) {
        const res = transition(s, ev);
        if (ev.type === "RETRO_RECORDED") {
          assert.ok(res.ok && res.next === s && res.effects.length === 0);
        } else {
          assert.equal(res.ok, false, `RETRO accepted ${ev.type}`);
        }
      }
    }
    // A circuit breaker cannot overwrite the first escalation reason.
    const first = transition(createInitialState(), { type: "CIRCUIT_BREAKER", reason: "first" });
    assert.ok(first.ok);
    assert.equal(transition(first.next, { type: "CIRCUIT_BREAKER", reason: "second" }).ok, false);
    assert.deepEqual(
      ACTIVE_STAGES.filter((s) => isTerminalStage(s)),
      [],
    );
  });
});

describe("graph state machine (targeted transition rules)", () => {
  function run(opts?: { maxVerifyFailures?: number; maxReviewRounds?: number }) {
    let s = createInitialState(opts);
    return {
      now(): RunState {
        return s;
      },
      step(ev: RunEvent) {
        const res = transition(s, ev);
        assert.ok(res.ok, res.ok ? "" : res.reason);
        s = res.next;
        return res.effects;
      },
      tryStep(ev: RunEvent) {
        return transition(s, ev);
      },
    };
  }

  const toReview = (r: ReturnType<typeof run>, sha: string, highRisk: boolean) => {
    r.step({ type: "BUILD_COMPLETED", headSha: sha, highRiskTouched: highRisk });
    r.step({ type: "VERIFY_PASSED" });
    return r.step({ type: "PROOF_PASSED", proofSha: sha });
  };

  it("injects root-cause skills on verify fail #2 and escalates on fail #3", () => {
    const r = run({ maxVerifyFailures: 2, maxReviewRounds: 2 });
    r.step({ type: "SLICE_ACCEPTED" });
    r.step({ type: "PREFLIGHT_OK", baseLive: true });
    r.step({ type: "BUILD_COMPLETED", headSha: "aaa", highRiskTouched: false });

    assert.deepEqual(r.step({ type: "VERIFY_FAILED", reason: "lint" }), [{ type: "RESUME_BUILDER" }]);
    assert.equal(r.now().stage, "BUILD");

    r.step({ type: "BUILD_COMPLETED", headSha: "bbb", highRiskTouched: false });
    assert.deepEqual(r.step({ type: "VERIFY_FAILED", reason: "still failing" }), [
      { type: "RESUME_BUILDER" },
      { type: "INJECT_ROOT_CAUSE_SKILLS" },
    ]);
    assert.equal(r.now().stage, "BUILD");

    r.step({ type: "BUILD_COMPLETED", headSha: "ccc", highRiskTouched: false });
    const fail3 = r.step({ type: "VERIFY_FAILED", reason: "third failure" });
    assert.equal(r.now().stage, "ESCALATE_HUMAN");
    assert.equal(fail3[0]?.type, "NOTIFY_HUMAN");
  });

  it("injects root-cause skills on PROOF_FAILED when total failures reach 2", () => {
    const r = run({ maxVerifyFailures: 2, maxReviewRounds: 2 });
    r.step({ type: "SLICE_ACCEPTED" });
    r.step({ type: "PREFLIGHT_OK", baseLive: true });
    r.step({ type: "BUILD_COMPLETED", headSha: "sha-1", highRiskTouched: false });
    r.step({ type: "VERIFY_FAILED", reason: "test failed" });
    r.step({ type: "BUILD_COMPLETED", headSha: "sha-2", highRiskTouched: false });
    r.step({ type: "VERIFY_PASSED" });
    assert.deepEqual(r.step({ type: "PROOF_FAILED", reason: "missing artifact" }), [
      { type: "RESUME_BUILDER" },
      { type: "INJECT_ROOT_CAUSE_SKILLS" },
    ]);
    assert.equal(r.now().stage, "BUILD");
  });

  it("review cap: with maxReviewRounds=2, findings #1 loops to BUILD and findings #2 escalates (table guard matches)", () => {
    const r = run({ maxReviewRounds: 2 });
    r.step({ type: "SLICE_ACCEPTED" });
    r.step({ type: "PREFLIGHT_OK", baseLive: true });
    toReview(r, "sha-1", false);

    const first: RunEvent = { type: "REVIEW_FINDINGS", blockingCount: 2 };
    // The table, not just transition(), must predict BUILD at reviewRounds=0 (off-by-one regression).
    assert.equal(r.now().stage === "REVIEW" && r.now().reviewRounds, 0);
    assert.deepEqual(enabledEdges(r.now(), first).map((e) => e.to), ["BUILD"]);
    r.step(first);
    assert.equal(r.now().stage, "BUILD");

    toReview(r, "sha-2", false);
    assert.equal(r.now().stage === "REVIEW" && r.now().reviewRounds, 1);
    assert.deepEqual(enabledEdges(r.now(), first).map((e) => e.to), ["ESCALATE_HUMAN"]);
    r.step({ type: "REVIEW_FINDINGS", blockingCount: 1 });
    assert.equal(r.now().stage, "ESCALATE_HUMAN");
  });

  it("a new BUILD invalidates prior evidence: REVIEW after findings starts with no security check", () => {
    const r = run({ maxReviewRounds: 3 });
    r.step({ type: "SLICE_ACCEPTED" });
    r.step({ type: "PREFLIGHT_OK", baseLive: true });
    assert.deepEqual(toReview(r, "sha-1", true), [{ type: "RUN_SECURITY_CHECK" }]);
    r.step({ type: "SECURITY_CHECK_PASSED", checkedSha: "sha-1" });
    assert.equal(needsSecurityCheck(r.now()), false);

    r.step({ type: "REVIEW_FINDINGS", blockingCount: 1 });
    assert.equal(r.now().stage, "BUILD");
    toReview(r, "sha-2", false);
    const reviewState = r.now();
    assert.ok(reviewState.stage === "REVIEW");
    assert.equal(reviewState.securityCheckedSha, null);
    assert.equal(needsSecurityCheck(r.now()), true, "risk stayed high, so the new HEAD needs its own check");
  });

  it("high-risk approval requires a security check on HEAD; stale checks escalate", () => {
    const r = run();
    r.step({ type: "SLICE_ACCEPTED" });
    r.step({ type: "PREFLIGHT_OK", baseLive: true });
    toReview(r, "sha-1", true);

    const unchecked = r.tryStep({ type: "REVIEW_APPROVED", reviewedSha: "sha-1" });
    assert.equal(unchecked.ok, false, "approval without a security check must be rejected");
    assert.equal(r.now().stage, "REVIEW");

    const stale = r.tryStep({ type: "SECURITY_CHECK_PASSED", checkedSha: "older" });
    assert.ok(stale.ok && stale.next.stage === "ESCALATE_HUMAN");

    r.step({ type: "SECURITY_CHECK_PASSED", checkedSha: "sha-1" });
    r.step({ type: "REVIEW_APPROVED", reviewedSha: "sha-1" });
    const done = r.now();
    assert.equal(done.stage, "INTEGRATE");
    assert.ok(done.stage === "INTEGRATE" && done.highRiskTouched && done.securityCheckedSha === done.headSha);
  });

  it("low-risk approval needs no security check", () => {
    const r = run();
    r.step({ type: "SLICE_ACCEPTED" });
    r.step({ type: "PREFLIGHT_OK", baseLive: true });
    assert.deepEqual(toReview(r, "sha-1", false), []);
    r.step({ type: "REVIEW_APPROVED", reviewedSha: "sha-1" });
    r.step({ type: "INTEGRATED" });
    r.step({ type: "RETRO_RECORDED" });
    assert.equal(r.now().stage, "RETRO");
  });

  it("highRiskTouched never downgrades: a low-risk fix round after a high-risk build stays high-risk", () => {
    const r = run({ maxVerifyFailures: 2, maxReviewRounds: 3 });
    r.step({ type: "SLICE_ACCEPTED" });
    r.step({ type: "PREFLIGHT_OK", baseLive: true });
    r.step({ type: "BUILD_COMPLETED", headSha: "sha-1", highRiskTouched: true });
    r.step({ type: "VERIFY_FAILED", reason: "x" });
    assert.equal(r.now().highRiskTouched, true, "BUILD after a failure keeps risk");
    r.step({ type: "BUILD_COMPLETED", headSha: "sha-2", highRiskTouched: false });
    assert.equal(r.now().highRiskTouched, true);
    r.step({ type: "VERIFY_PASSED" });
    r.step({ type: "PROOF_PASSED", proofSha: "sha-2" });
    r.step({ type: "REVIEW_FINDINGS", blockingCount: 1 });
    r.step({ type: "BUILD_COMPLETED", headSha: "sha-3", highRiskTouched: false });
    assert.equal(r.now().highRiskTouched, true);
    r.step({ type: "VERIFY_PASSED" });
    const effects = r.step({ type: "PROOF_PASSED", proofSha: "sha-3" });
    assert.deepEqual(effects, [{ type: "RUN_SECURITY_CHECK" }]);
  });

  it("makes illegal states unrepresentable at compile time", () => {
    const sha = parseSha("abc");
    assert.ok(sha);
    const budget = { verifyFailures: 0, maxVerifyFailures: 2, reviewRounds: 1, maxReviewRounds: 2 };
    const ok: IntegrateState = { ...budget, stage: "INTEGRATE", headSha: sha, highRiskTouched: true, securityCheckedSha: sha };
    assert.equal(ok.stage, "INTEGRATE");
    // @ts-expect-error a high-risk approved run must carry a securityCheckedSha
    const noSecurity: IntegrateState = { ...budget, stage: "INTEGRATE", headSha: sha, highRiskTouched: true, securityCheckedSha: null };
    // @ts-expect-error an approved run must carry a verified headSha
    const noSha: IntegrateState = { ...budget, stage: "INTEGRATE", highRiskTouched: false, securityCheckedSha: null };
    // @ts-expect-error a plain string is not a Sha until parsed
    const rawSha: IntegrateState = { ...budget, stage: "INTEGRATE", headSha: "abc", highRiskTouched: false, securityCheckedSha: null };
    void [noSecurity, noSha, rawSha];
    assert.equal(parseSha("  "), null);
    assert.equal(parseSha(""), null);
  });
});
