import type { LedgerData, LedgerIssue, SystemEvent } from "../crew/types.js";

export interface ReportStats {
  totalIssues: number;
  fixedCount: number;
  prOpenedCount: number;
  needsHumanCount: number;
  failedCount: number;
  skippedCount: number;
  inProgressCount: number;
  crashesDetected: number;
  resumesCount: number;
  cyclesCompleted: number;
  durationLabel: string;
  llmCalls: number;
  maxLlmCalls: number;
  estimatedCostUsd: number;
  maxEstimatedCostUsd: number;
  mainGateStatus: string;
  mainGateTone: "ok" | "error" | "warn" | "none";
}

export function computeReportStats(ledger: LedgerData): ReportStats {
  const issues = Object.values(ledger.issues);
  const fixed = issues.filter((i) => i.state === "DONE" || i.state === "GATE_PASSED");
  const prOpened = issues.filter((i) => i.prNumber !== null);
  const needsHuman = issues.filter((i) => i.state === "NEEDS_HUMAN");
  const failed = issues.filter((i) => i.state === "FAILED");
  const skipped = issues.filter((i) => i.state === "SKIPPED");
  const inProgress = issues.filter(
    (i) => !["DONE", "SKIPPED", "FAILED", "NEEDS_HUMAN"].includes(i.state),
  );

  const crashesDetected = ledger.events.filter((e) => e.type === "PROCESS_CRASH_DETECTED").length;
  const resumesCount = ledger.events.filter((e) => e.type === "PROCESS_RESUME").length;

  const startMs = Date.parse(ledger.startedAt);
  const endMs = Date.parse(ledger.updatedAt);
  const elapsedMin = Math.max(0, Math.round((endMs - startMs) / 60_000));
  const hrs = Math.floor(elapsedMin / 60);
  const mins = elapsedMin % 60;
  const durationLabel = hrs > 0 ? `${hrs}h ${mins}m` : `${mins}m`;

  const mainGateStatus = ledger.lastMainGate?.status ?? "NONE";
  const mainGateTone =
    mainGateStatus === "OK"
      ? "ok"
      : mainGateStatus === "ERROR"
        ? "error"
        : mainGateStatus === "WARN"
          ? "warn"
          : "none";

  return {
    totalIssues: issues.length,
    fixedCount: fixed.length,
    prOpenedCount: prOpened.length,
    needsHumanCount: needsHuman.length,
    failedCount: failed.length,
    skippedCount: skipped.length,
    inProgressCount: inProgress.length,
    crashesDetected,
    resumesCount,
    cyclesCompleted: ledger.cyclesCompleted,
    durationLabel,
    llmCalls: ledger.budget.llmCalls,
    maxLlmCalls: ledger.budget.maxLlmCalls,
    estimatedCostUsd: ledger.budget.estimatedCostUsd,
    maxEstimatedCostUsd: ledger.budget.maxEstimatedCostUsd,
    mainGateStatus,
    mainGateTone,
  };
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeHref(url: string | null): string | null {
  if (!url) return null;
  return /^https?:\/\//i.test(url) ? url : null;
}

function stateBadgeClass(state: LedgerIssue["state"]): string {
  switch (state) {
    case "DONE":
    case "GATE_PASSED":
      return "badge-ok";
    case "PR_OPENED":
      return "badge-info";
    case "NEEDS_HUMAN":
      return "badge-warn";
    case "FAILED":
      return "badge-err";
    case "SKIPPED":
      return "badge-muted";
    default:
      return "badge-prog";
  }
}

function renderIssueRow(issue: LedgerIssue): string {
  const safePrUrl = safeHref(issue.prUrl);
  const prCell = safePrUrl
    ? `<a class="pr-link" href="${escapeHtml(safePrUrl)}" target="_blank" rel="noopener noreferrer">PR #${issue.prNumber}</a>`
    : issue.prNumber !== null
      ? `PR #${issue.prNumber}`
      : "—";

  const reason =
    issue.failureReason || issue.skipReason || issue.triageReason || issue.lastFeedback || "—";

  const historyItems = issue.history
    .map(
      (h) =>
        `<li><span class="mono">${escapeHtml(h.timestamp.slice(11, 19))}</span> <strong>${escapeHtml(h.agent)}</strong>: ${escapeHtml(h.from ?? "NONE")} &rarr; ${escapeHtml(h.to)}${h.reason ? ` — ${escapeHtml(h.reason)}` : ""}</li>`,
    )
    .join("");

  return `
    <tr class="issue-row" data-state="${escapeHtml(issue.state)}" data-search="${escapeHtml(`${issue.key} ${issue.rule} ${issue.filePath} ${issue.message} ${reason}`.toLowerCase())}">
      <td><span class="mono key-text">${escapeHtml(issue.key)}</span></td>
      <td><span class="badge ${stateBadgeClass(issue.state)}">${escapeHtml(issue.state)}</span></td>
      <td><span class="sev sev-${escapeHtml(issue.severity.toLowerCase())}">${escapeHtml(issue.severity)}</span></td>
      <td><span class="mono">${escapeHtml(issue.rule)}</span></td>
      <td><span class="mono path-text">${escapeHtml(issue.filePath)}${issue.line !== null ? `:${issue.line}` : ""}</span></td>
      <td>${prCell}</td>
      <td class="reason-cell">${escapeHtml(reason)}</td>
      <td>
        <details>
          <summary>Trace (${issue.history.length})</summary>
          <ul class="trace-list">${historyItems}</ul>
        </details>
      </td>
    </tr>`;
}

function renderEventItem(event: SystemEvent): string {
  const tone =
    event.type === "PROCESS_CRASH_DETECTED"
      ? "ev-err"
      : event.type === "PROCESS_RESUME"
        ? "ev-warn"
        : event.type === "KILL_SWITCH" || event.type === "BUDGET_CAP_REACHED"
          ? "ev-info"
          : "ev-ok";
  return `
    <li class="event-item ${tone}">
      <span class="mono ev-time">${escapeHtml(event.timestamp.slice(11, 19))}</span>
      <span class="ev-type">${escapeHtml(event.type)}</span>
      <span class="ev-msg">${escapeHtml(event.message)}</span>
    </li>`;
}

function renderDistributionSvg(stats: ReportStats): string {
  const bars = [
    { label: "Fixed", value: stats.fixedCount, color: "#34d399" },
    { label: "Needs You", value: stats.needsHumanCount, color: "#fbbf24" },
    { label: "Skipped", value: stats.skippedCount, color: "#94a3b8" },
    { label: "Failed", value: stats.failedCount, color: "#fb7185" },
    { label: "Active", value: stats.inProgressCount, color: "#818cf8" },
  ];
  const maxVal = Math.max(1, ...bars.map((b) => b.value));
  const rowHeight = 28;
  const height = bars.length * rowHeight + 16;

  const content = bars
    .map((b, idx) => {
      const y = idx * rowHeight + 10;
      const width = Math.round((b.value / maxVal) * 260);
      return `
        <text x="0" y="${y + 15}" fill="#cbd5e1" font-size="12" font-family="ui-sans-serif,system-ui,sans-serif">${b.label}</text>
        <rect x="86" y="${y + 3}" width="260" height="14" rx="7" fill="#1e293b"/>
        <rect x="86" y="${y + 3}" width="${width}" height="14" rx="7" fill="${b.color}"/>
        <text x="356" y="${y + 15}" fill="#f8fafc" font-size="12" font-weight="600" font-family="ui-monospace,monospace">${b.value}</text>`;
    })
    .join("");

  return `<svg viewBox="0 0 390 ${height}" width="100%" role="img" aria-label="Issue outcomes chart">${content}</svg>`;
}

export function renderHtmlDashboard(
  ledger: LedgerData,
  stats: ReportStats,
  logFilePath: string,
): string {
  const issues = Object.values(ledger.issues);
  const needsYou = issues.filter(
    (i) => i.prNumber !== null || i.state === "NEEDS_HUMAN",
  );
  const headline =
    stats.prOpenedCount > 0
      ? `Good morning! Your crew filed ${stats.prOpenedCount} verified PR(s) while you slept.`
      : stats.fixedCount > 0
        ? `Morning check-in: ${stats.fixedCount} issue(s) verified green overnight.`
        : "Good morning! Here is the honest overnight ledger from your crew.";

  const needsYouHtml =
    needsYou.length === 0
      ? `<p class="muted">Zero urgent actions waiting on you. Grab coffee first.</p>`
      : `<ul class="needs-list">${needsYou
          .map((i) => {
            const href = safeHref(i.prUrl);
            const tag =
              i.state === "NEEDS_HUMAN"
                ? `<span class="badge badge-warn">NEEDS_HUMAN</span>`
                : `<span class="badge badge-ok">READY</span>`;
            const link = href
              ? `<a class="pr-link" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">PR #${i.prNumber}</a>`
              : `<span class="mono">${escapeHtml(i.key)}</span>`;
            const note =
              i.state === "NEEDS_HUMAN"
                ? i.failureReason || "Needs manual review"
                : `${i.rule} — ${i.message}`;
            return `<li>${tag} ${link} <span>${escapeHtml(note)}</span></li>`;
          })
          .join("")}</ul>`;

  const issueRows =
    issues.length > 0
      ? issues.map(renderIssueRow).join("")
      : `<tr><td colspan="8" class="empty-cell">No issues recorded in this run yet.</td></tr>`;

  const eventsHtml =
    ledger.events.length > 0
      ? ledger.events.slice(-40).map(renderEventItem).join("")
      : `<li class="event-item ev-info"><span class="ev-msg">No system events recorded yet.</span></li>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Night Shift Morning Report — ${escapeHtml(ledger.projectKey || "Crew")}</title>
  <style>
    :root {
      --bg: #0b1020;
      --surface: #121a30;
      --surface-2: #18233f;
      --border: rgba(148, 163, 184, 0.16);
      --text: #f1f5f9;
      --muted: #94a3b8;
      --ok: #34d399;
      --warn: #fbbf24;
      --err: #fb7185;
      --info: #818cf8;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: radial-gradient(circle at top right, #1a2450 0%, var(--bg) 48%);
      color: var(--text);
      font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      line-height: 1.5;
    }
    .wrap { max-width: 1180px; margin: 0 auto; padding: 32px 20px 64px; }
    header.hero {
      display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-end;
      gap: 16px; border-bottom: 1px solid var(--border); padding-bottom: 22px; margin-bottom: 24px;
    }
    .eyebrow {
      font-size: 12px; letter-spacing: 0.14em; text-transform: uppercase;
      color: var(--info); font-weight: 700; margin-bottom: 6px;
    }
    h1 { margin: 0; font-size: clamp(26px, 3vw, 36px); letter-spacing: -0.02em; }
    .subtitle { margin: 8px 0 0; color: var(--muted); max-width: 68ch; }
    .gate-pill {
      padding: 10px 16px; border-radius: 999px; font-weight: 700; font-size: 13px;
      border: 1px solid var(--border); background: var(--surface);
    }
    .gate-ok { color: var(--ok); border-color: rgba(52, 211, 153, 0.45); }
    .gate-error { color: var(--err); border-color: rgba(251, 113, 133, 0.45); }
    .gate-warn { color: var(--warn); border-color: rgba(251, 191, 36, 0.45); }
    .gate-none { color: var(--muted); }
    .kpi-grid {
      display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
      gap: 14px; margin-bottom: 24px;
    }
    .card {
      background: var(--surface); border: 1px solid var(--border);
      border-radius: 14px; padding: 18px;
    }
    .kpi-label { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.06em; }
    .kpi-val { font-size: 28px; font-weight: 800; margin-top: 6px; font-variant-numeric: tabular-nums; }
    .kpi-sub { font-size: 12px; color: var(--muted); margin-top: 4px; }
    .two-col { display: grid; grid-template-columns: 1.3fr 1fr; gap: 16px; margin-bottom: 24px; }
    @media (max-width: 860px) { .two-col { grid-template-columns: 1fr; } }
    h2 { margin: 0 0 12px; font-size: 16px; letter-spacing: 0.01em; }
    .needs-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 10px; }
    .needs-list li {
      display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
      padding: 10px 12px; background: var(--surface-2); border-radius: 10px;
    }
    .toolbar {
      display: flex; flex-wrap: wrap; gap: 8px; justify-content: space-between;
      align-items: center; margin-bottom: 12px;
    }
    .filters { display: flex; flex-wrap: wrap; gap: 6px; }
    button.filter-btn {
      background: var(--surface-2); color: var(--muted); border: 1px solid var(--border);
      border-radius: 999px; padding: 6px 12px; font-size: 12px; cursor: pointer;
    }
    button.filter-btn.active { color: var(--text); border-color: var(--info); background: rgba(129, 140, 248, 0.2); }
    input.search {
      background: var(--bg); color: var(--text); border: 1px solid var(--border);
      border-radius: 8px; padding: 7px 12px; min-width: 220px; font-size: 13px;
    }
    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
    .key-text { color: #e2e8f0; }
    .path-text { color: #cbd5e1; word-break: break-word; }
    .reason-cell { max-width: 260px; color: var(--muted); }
    .badge {
      display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700;
    }
    .badge-ok { background: rgba(52, 211, 153, 0.16); color: var(--ok); }
    .badge-info { background: rgba(129, 140, 248, 0.2); color: var(--info); }
    .badge-warn { background: rgba(251, 191, 36, 0.18); color: var(--warn); }
    .badge-err { background: rgba(251, 113, 133, 0.18); color: var(--err); }
    .badge-muted { background: rgba(148, 163, 184, 0.16); color: var(--muted); }
    .badge-prog { background: rgba(56, 189, 248, 0.16); color: #38bdf8; }
    .sev { font-size: 11px; font-weight: 700; }
    .sev-blocker, .sev-critical { color: var(--err); }
    .sev-major { color: var(--warn); }
    .sev-minor, .sev-info { color: var(--muted); }
    .pr-link { color: #93c5fd; font-weight: 600; text-decoration: none; }
    .pr-link:hover { text-decoration: underline; }
    .trace-list { margin: 8px 0 0; padding-left: 16px; color: var(--muted); font-size: 12px; }
    .events-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 6px; }
    .event-item {
      display: grid; grid-template-columns: 76px 190px 1fr; gap: 10px;
      padding: 8px 10px; background: var(--surface-2); border-radius: 8px; font-size: 12px;
      border-left: 3px solid var(--info);
    }
    @media (max-width: 720px) { .event-item { grid-template-columns: 1fr; } }
    .ev-err { border-left-color: var(--err); }
    .ev-warn { border-left-color: var(--warn); }
    .ev-ok { border-left-color: var(--ok); }
    .ev-time { color: var(--muted); }
    .ev-type { font-weight: 700; }
    .muted { color: var(--muted); }
    .empty-cell { text-align: center; color: var(--muted); padding: 28px; }
    footer {
      margin-top: 28px; padding-top: 16px; border-top: 1px solid var(--border);
      color: var(--muted); font-size: 12px; display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px;
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="hero">
      <div>
        <div class="eyebrow">Night Shift Tech Debt Crew</div>
        <h1>Morning Report</h1>
        <p class="subtitle">${escapeHtml(headline)} Run <span class="mono">${escapeHtml(ledger.runId)}</span> &bull; Project <span class="mono">${escapeHtml(ledger.projectKey || "unconfigured")}</span> &bull; Runtime ${escapeHtml(stats.durationLabel)}.</p>
      </div>
      <div class="gate-pill gate-${stats.mainGateTone}">Sonar Gate (main): ${escapeHtml(stats.mainGateStatus)}</div>
    </header>

    <section class="kpi-grid">
      <div class="card"><div class="kpi-label">PRs Opened</div><div class="kpi-val" style="color:var(--ok)">${stats.prOpenedCount}</div><div class="kpi-sub">${stats.fixedCount} done/gate passed</div></div>
      <div class="card"><div class="kpi-label">Needs You</div><div class="kpi-val" style="color:var(--warn)">${stats.needsHumanCount}</div><div class="kpi-sub">${stats.failedCount} hard failures</div></div>
      <div class="card"><div class="kpi-label">Skipped</div><div class="kpi-val">${stats.skippedCount}</div><div class="kpi-sub">out of ${stats.totalIssues} seen</div></div>
      <div class="card"><div class="kpi-label">Cycles</div><div class="kpi-val">${stats.cyclesCompleted}</div><div class="kpi-sub">${stats.crashesDetected} crash(es), ${stats.resumesCount} resume(s)</div></div>
      <div class="card"><div class="kpi-label">Budget Used</div><div class="kpi-val">$${stats.estimatedCostUsd.toFixed(2)}</div><div class="kpi-sub">${stats.llmCalls}/${stats.maxLlmCalls} calls (cap $${stats.maxEstimatedCostUsd.toFixed(2)})</div></div>
    </section>

    <section class="two-col">
      <div class="card">
        <h2>Needs You (Human Review Queue)</h2>
        ${needsYouHtml}
      </div>
      <div class="card">
        <h2>Overnight Outcome Mix</h2>
        ${renderDistributionSvg(stats)}
      </div>
    </section>

    <section class="card" style="margin-bottom:24px">
      <div class="toolbar">
        <h2 style="margin:0">Issue Ledger</h2>
        <div class="filters" id="filters">
          <button class="filter-btn active" data-filter="ALL">All (${stats.totalIssues})</button>
          <button class="filter-btn" data-filter="DONE">Done</button>
          <button class="filter-btn" data-filter="NEEDS_HUMAN">Needs Human</button>
          <button class="filter-btn" data-filter="SKIPPED">Skipped</button>
          <button class="filter-btn" data-filter="FAILED">Failed</button>
        </div>
        <input class="search" id="searchBox" type="search" placeholder="Filter by key, rule, file..." />
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Key</th><th>State</th><th>Severity</th><th>Rule</th><th>File</th><th>PR</th><th>Why / Summary</th><th>Trace</th>
            </tr>
          </thead>
          <tbody id="issueRows">${issueRows}</tbody>
        </table>
      </div>
    </section>

    <section class="card">
      <h2>Process &amp; Recovery Timeline</h2>
      <ul class="events-list">${eventsHtml}</ul>
    </section>

    <footer>
      <span>Powered by Future AGI <strong>Omega</strong> &bull; Sonar <strong>Tirion</strong> &bull; <strong>SonarQube Cloud</strong></span>
      <span class="mono">Log: ${escapeHtml(logFilePath)}</span>
    </footer>
  </div>
  <script>
    const rows = Array.from(document.querySelectorAll('.issue-row'));
    const buttons = Array.from(document.querySelectorAll('.filter-btn'));
    const search = document.getElementById('searchBox');
    let active = 'ALL';
    function apply() {
      const q = (search.value || '').trim().toLowerCase();
      for (const row of rows) {
        const stateMatch = active === 'ALL' || row.dataset.state === active;
        const textMatch = !q || (row.dataset.search || '').includes(q);
        row.style.display = stateMatch && textMatch ? '' : 'none';
      }
    }
    buttons.forEach(btn => btn.addEventListener('click', () => {
      active = btn.dataset.filter || 'ALL';
      buttons.forEach(b => b.classList.toggle('active', b === btn));
      apply();
    }));
    search.addEventListener('input', apply);
  </script>
</body>
</html>`;
}
