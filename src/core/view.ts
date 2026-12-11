import { TRANSITION_TABLE, type Stage } from "./graph.js";
import { formatCacheHit, summarizeRetro, type LoadedRetroRunRecord } from "./retro.js";

const STAGE_POSITIONS: Readonly<Record<Stage, { readonly x: number; readonly y: number; readonly kind: string; readonly sub: string }>> = {
  INTAKE: { x: 18, y: 42, kind: "human", sub: "SliceBrief + skills[]" },
  PREFLIGHT: { x: 192, y: 42, kind: "det", sub: "base live? · risk" },
  BUILD: { x: 366, y: 42, kind: "llm", sub: "resumed · KV cache" },
  VERIFY: { x: 540, y: 42, kind: "det", sub: "local cmds · logs" },
  PROOF: { x: 540, y: 158, kind: "guard", sub: "SHA-pinned · Not cov" },
  REVIEW: { x: 366, y: 158, kind: "llm", sub: "delta · 4-class JSON" },
  INTEGRATE: { x: 192, y: 158, kind: "det", sub: "PR · full-stop" },
  RETRO: { x: 18, y: 158, kind: "det", sub: "retro.jsonl · opt-in" },
  ESCALATE_HUMAN: { x: 18, y: 244, kind: "stop", sub: "dead base · cap hit · stale SHA · high-risk sec" },
};

export function renderStateMachineSvg(records: readonly LoadedRetroRunRecord[] = []): string {
  const summary = summarizeRetro(records);
  const stages = Object.entries(STAGE_POSITIONS) as [Stage, (typeof STAGE_POSITIONS)[Stage]][];

  const nodes = stages
    .map(([stage, pos]) => {
      const isEscalate = stage === "ESCALATE_HUMAN";
      const w = isEscalate ? 684 : 156;
      const h = isEscalate ? 46 : 58;
      const count =
        stage === "RETRO"
          ? `${summary.approvedRuns} ok`
          : stage === "ESCALATE_HUMAN"
            ? `${summary.escalatedRuns} escalated`
            : `${summary.totalRuns} runs`;

      return [
        `  <g data-stage="${stage}">`,
        `    <rect class="node ${pos.kind}" x="${pos.x}" y="${pos.y}" width="${w}" height="${h}" rx="8"/>`,
        `    <text class="fg h" x="${pos.x + 10}" y="${pos.y + 20}">${stage}</text>`,
        `    <text class="mut xs" x="${pos.x + w - 10}" y="${pos.y + 20}" text-anchor="end">${count}</text>`,
        `    <text class="mut mono" x="${pos.x + 10}" y="${pos.y + 39}">${pos.sub}</text>`,
        `  </g>`,
      ].join("\n");
    })
    .join("\n");

  return `<svg viewBox="0 0 720 330" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Crucible explicit state machine (${TRANSITION_TABLE.length} transitions)">
  <style>
    svg { font-family: var(--font-sans, system-ui, -apple-system, sans-serif); background: var(--background, #ffffff); }
    .fg { fill: var(--foreground, #111827); }
    .mut { fill: var(--muted-foreground, #64748b); }
    .h { font-size: 11.5px; font-weight: 700; }
    .xs { font-size: 9.5px; }
    .mono { font-family: var(--font-mono, ui-monospace, monospace); font-size: 9.5px; }
    .node { fill: var(--card, #f8fafc); stroke: var(--border, #cbd5e1); stroke-width: 1.4; }
    .node.human { stroke: var(--chart-2, #2563eb); stroke-width: 1.6; }
    .node.llm { stroke: var(--chart-1, #ea580c); stroke-width: 1.6; }
    .node.guard { stroke: var(--chart-4, #0284c7); stroke-width: 1.7; }
    .node.stop { stroke: var(--chart-5, #dc2626); stroke-dasharray: 4 3; stroke-width: 1.5; }
    .ln { stroke: var(--muted-foreground, #64748b); stroke-width: 1.4; fill: none; }
    .lnR { stroke: var(--chart-5, #dc2626); stroke-width: 1.3; fill: none; }
    .c5 { fill: var(--chart-5, #dc2626); font-size: 9.5px; font-weight: 700; }
  </style>
  <defs>
    <marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M0,0 L10,5 L0,10 z" fill="var(--muted-foreground, #64748b)"/>
    </marker>
    <marker id="arrR" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M0,0 L10,5 L0,10 z" fill="var(--chart-5, #dc2626)"/>
    </marker>
  </defs>

  <text class="fg h" x="18" y="24">Crucible State Machine (generated from src/core/graph.ts · ${TRANSITION_TABLE.length} transitions · ${summary.totalRuns} recorded runs)</text>

  <!-- Forward transitions -->
  <line class="ln" x1="174" y1="71" x2="190" y2="71" marker-end="url(#arr)"/>
  <line class="ln" x1="348" y1="71" x2="364" y2="71" marker-end="url(#arr)"/>
  <line class="ln" x1="522" y1="71" x2="538" y2="71" marker-end="url(#arr)"/>
  <path class="ln" d="M 654,100 L 654,142 L 618,142 L 618,156" marker-end="url(#arr)"/>
  <line class="ln" x1="540" y1="187" x2="524" y2="187" marker-end="url(#arr)"/>
  <line class="ln" x1="366" y1="187" x2="350" y2="187" marker-end="url(#arr)"/>
  <line class="ln" x1="192" y1="187" x2="176" y2="187" marker-end="url(#arr)"/>

  <!-- Bounded retry & review loops -->
  <path class="lnR" d="M 618,100 L 618,118 L 444,118 L 444,100" marker-end="url(#arrR)"/>
  <text class="c5" x="531" y="131" text-anchor="middle">verify fail #1: resume · #2: root-cause skills</text>
  <path class="lnR" d="M 414,158 L 414,100" marker-end="url(#arrR)"/>
  <text class="c5" x="408" y="135" text-anchor="end">findings &gt; 0 &amp; r &lt; max</text>

${nodes}

  <text class="mut xs" x="18" y="314">Stats: approved=${summary.approvedRuns} · escalated=${summary.escalatedRuns} · avgReviewRounds=${summary.avgReviewRounds} · cacheHit=${formatCacheHit(summary.cacheHitRatio)}</text>
</svg>`;
}

export function renderStateMachineHtml(records: readonly LoadedRetroRunRecord[] = []): string {
  const svg = renderStateMachineSvg(records);
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Crucible State Machine</title>
<style>body{margin:0;padding:0;font-family:var(--font-sans,system-ui,sans-serif)}svg{width:100%;height:auto;display:block;background:transparent!important}</style>
</head><body>${svg}</body></html>`;
}
