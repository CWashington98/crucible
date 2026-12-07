import type { ActionableItem, OperatorReport } from "./report.js";

export interface TriageSheetOptions {
  readonly title?: string;
  readonly generatedAt?: string;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderItemCard(item: ActionableItem, index: number): string {
  const safeId = escapeHtml(item.runId);
  const safeReason = escapeHtml(item.reason);
  const safeRisk = escapeHtml(item.risk);
  const badgeClass =
    item.bucket === "blocked"
      ? "badge-blocked"
      : item.bucket === "needs-decision"
        ? "badge-decision"
        : "badge-ready";
  const bucketLabel =
    item.bucket === "blocked"
      ? "Blocked"
      : item.bucket === "needs-decision"
        ? "Needs Decision"
        : "Ready to Merge";

  return `<article class="card" data-run-index="${index}" data-run-id="${safeId}" data-bucket="${item.bucket}">
  <div class="card-head">
    <div>
      <span class="badge ${badgeClass}">${bucketLabel}</span>
      <span class="risk">risk: ${safeRisk}</span>
      <span class="rounds">rounds: ${item.reviewRounds}</span>
    </div>
    <code class="run-id">${safeId}</code>
  </div>
  <p class="reason">${safeReason}</p>
  <div class="actions" role="group" aria-label="Decision for ${safeId}">
    <button type="button" class="btn" data-choice="approve">Approve</button>
    <button type="button" class="btn" data-choice="request-changes">Request Changes</button>
    <button type="button" class="btn" data-choice="defer">Defer</button>
    <input type="text" class="note" placeholder="Optional note..." aria-label="Note for ${safeId}" />
  </div>
</article>`;
}

function renderSection(title: string, items: readonly ActionableItem[], startIndex: number): string {
  if (items.length === 0) return "";
  const cards = items.map((item, idx) => renderItemCard(item, startIndex + idx)).join("\n");
  return `<section class="group">
  <h2>${escapeHtml(title)} (${items.length})</h2>
  ${cards}
</section>`;
}

/**
 * Renders a self-contained, zero-dependency local HTML batch-approval triage sheet
 * from an OperatorReport. Safe to open via file:// with no external assets.
 */
export function renderTriageSheetHtml(
  report: OperatorReport,
  opts: TriageSheetOptions = {},
): string {
  const title = opts.title?.trim() || "Crucible Batch Triage Sheet";
  const generatedAt = opts.generatedAt ?? new Date().toISOString();
  const cachePct = Math.round(report.tokens.cacheHitRatio * 100);

  const orderedItems = [...report.blocked, ...report.needsDecision, ...report.readyToMerge];
  const blockedHtml = renderSection("Blocked — Needs Investigation", report.blocked, 0);
  const decisionHtml = renderSection(
    "Needs Decision — High-Risk Approved",
    report.needsDecision,
    report.blocked.length,
  );
  const readyHtml = renderSection(
    "Ready to Merge",
    report.readyToMerge,
    report.blocked.length + report.needsDecision.length,
  );

  const emptyHtml =
    orderedItems.length === 0
      ? `<section class="empty"><p>No runs to triage yet. Run <code>crucible verify</code> or the T3 workflow to populate <code>~/.crucible/retro.jsonl</code>.</p></section>`
      : "";

  const embeddedData = JSON.stringify(
    orderedItems.map((i) => ({ runId: i.runId, bucket: i.bucket, risk: i.risk })),
  ).replace(/</g, "\\u003c");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #e2e8f0; line-height: 1.5; }
  .wrap { max-width: 920px; margin: 0 auto; padding: 28px 20px 64px; }
  header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-end; gap: 12px; border-bottom: 1px solid #334155; padding-bottom: 16px; margin-bottom: 20px; }
  h1 { margin: 0; font-size: 22px; color: #f8fafc; }
  .meta { font-size: 12px; color: #94a3b8; }
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin-bottom: 24px; }
  .stat { background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 12px 14px; }
  .stat .k { font-size: 12px; color: #94a3b8; }
  .stat .v { font-size: 20px; font-weight: 700; color: #f8fafc; }
  h2 { font-size: 16px; color: #cbd5e1; margin: 24px 0 10px; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 14px 16px; margin-bottom: 12px; }
  .card-head { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px; align-items: center; margin-bottom: 8px; }
  .badge { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; padding: 3px 8px; border-radius: 999px; margin-right: 6px; }
  .badge-blocked { background: #450a0a; color: #fca5a5; border: 1px solid #991b1b; }
  .badge-decision { background: #451a03; color: #fcd34d; border: 1px solid #b45309; }
  .badge-ready { background: #052e16; color: #86efac; border: 1px solid #15803d; }
  .risk, .rounds { font-size: 12px; color: #94a3b8; margin-right: 8px; }
  .run-id { font-size: 13px; color: #38bdf8; }
  .reason { margin: 0 0 12px; color: #cbd5e1; font-size: 14px; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .btn { background: #0f172a; color: #e2e8f0; border: 1px solid #475569; border-radius: 8px; padding: 6px 12px; font-size: 13px; cursor: pointer; }
  .btn:hover { border-color: #94a3b8; }
  .btn.active[data-choice="approve"] { background: #15803d; border-color: #22c55e; color: #fff; }
  .btn.active[data-choice="request-changes"] { background: #b91c1c; border-color: #ef4444; color: #fff; }
  .btn.active[data-choice="defer"] { background: #475569; border-color: #94a3b8; color: #fff; }
  .note { flex: 1; min-width: 180px; background: #0f172a; color: #f8fafc; border: 1px solid #334155; border-radius: 8px; padding: 6px 10px; font-size: 13px; }
  .toolbar { position: sticky; bottom: 16px; display: flex; justify-content: space-between; align-items: center; gap: 12px; background: #1e293b; border: 1px solid #475569; border-radius: 12px; padding: 12px 16px; margin-top: 28px; box-shadow: 0 10px 30px rgba(0,0,0,0.4); }
  .copy-btn { background: #2563eb; color: #fff; border: 0; border-radius: 8px; padding: 9px 16px; font-weight: 600; cursor: pointer; }
  .copy-btn:hover { background: #1d4ed8; }
  .empty { background: #1e293b; border: 1px dashed #475569; border-radius: 10px; padding: 24px; text-align: center; color: #94a3b8; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>${escapeHtml(title)}</h1>
    <div class="meta">Generated ${escapeHtml(generatedAt)}</div>
  </header>
  <div class="stats">
    <div class="stat"><div class="k">Ready to Merge</div><div class="v">${report.readyToMerge.length}</div></div>
    <div class="stat"><div class="k">Needs Decision</div><div class="v">${report.needsDecision.length}</div></div>
    <div class="stat"><div class="k">Blocked</div><div class="v">${report.blocked.length}</div></div>
    <div class="stat"><div class="k">Cache Hit</div><div class="v">${cachePct}%</div></div>
    <div class="stat"><div class="k">Tokens (in / out)</div><div class="v">${report.tokens.input.toLocaleString("en-US")} / ${report.tokens.output.toLocaleString("en-US")}</div></div>
  </div>
  ${emptyHtml}
  ${blockedHtml}
  ${decisionHtml}
  ${readyHtml}
  <div class="toolbar">
    <span id="status" class="meta">Select decisions above, then copy to paste back into chat.</span>
    <button type="button" id="copyBtn" class="copy-btn">Copy decisions</button>
  </div>
</div>
<script>
(() => {
  const items = ${embeddedData};
  const choices = new Map();
  document.querySelectorAll('.card').forEach((card) => {
    const idx = Number(card.dataset.runIndex);
    card.querySelectorAll('.btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        card.querySelectorAll('.btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        choices.set(idx, btn.dataset.choice);
        document.getElementById('status').textContent = choices.size + ' of ' + items.length + ' decided.';
      });
    });
  });
  document.getElementById('copyBtn').addEventListener('click', async () => {
    const lines = ['## Crucible Triage Decisions'];
    document.querySelectorAll('.card').forEach((card) => {
      const idx = Number(card.dataset.runIndex);
      const item = items[idx];
      const choice = choices.get(idx) || 'undecided';
      const note = (card.querySelector('.note')?.value || '').trim();
      lines.push('- ' + item.runId + ' (' + item.bucket + ', ' + item.risk + '): **' + choice + '**' + (note ? ' — ' + note : ''));
    });
    const text = lines.join('\\n');
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    document.getElementById('status').textContent = 'Copied ' + choices.size + ' decision(s) to clipboard.';
  });
})();
</script>
</body>
</html>
`;
}
