import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  QualityGateCondition,
  QualityGateStatus,
  SonarIssue,
  SonarIssueType,
  SonarSeverity,
} from "../types.js";

const execFileAsync = promisify(execFile);

export interface SonarClientConfig {
  hostUrl: string;
  organization?: string | undefined;
  projectKey: string;
  token: string;
  dataSource: "rest" | "cli";
  pollIntervalMs: number;
  pollTimeoutMs: number;
}

interface RawSonarIssue {
  key: string;
  rule: string;
  severity?: string;
  type?: string;
  component?: string;
  line?: number;
  message?: string;
  effort?: string;
  tags?: string[];
  status?: string;
  creationDate?: string;
}

interface RawIssuesResponse {
  total?: number;
  p?: number;
  ps?: number;
  issues?: RawSonarIssue[];
}

interface RawQualityGateResponse {
  projectStatus?: {
    status?: "OK" | "WARN" | "ERROR" | "NONE";
    conditions?: Array<{
      status?: "OK" | "WARN" | "ERROR";
      metricKey?: string;
      comparator?: string;
      errorThreshold?: string;
      actualValue?: string;
    }>;
  };
}

const VALID_SEVERITIES = new Set<SonarSeverity>(["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"]);
const VALID_TYPES = new Set<SonarIssueType>([
  "BUG",
  "VULNERABILITY",
  "CODE_SMELL",
  "SECURITY_HOTSPOT",
]);

export function extractFilePathFromComponent(component: string, projectKey: string): string {
  const prefix = `${projectKey}:`;
  if (component.startsWith(prefix)) {
    return component.slice(prefix.length);
  }
  const colonIdx = component.indexOf(":");
  return colonIdx >= 0 ? component.slice(colonIdx + 1) : component;
}

export function normalizeSonarIssue(raw: RawSonarIssue, projectKey: string): SonarIssue {
  const severity = VALID_SEVERITIES.has(raw.severity as SonarSeverity)
    ? (raw.severity as SonarSeverity)
    : "MINOR";
  const type = VALID_TYPES.has(raw.type as SonarIssueType)
    ? (raw.type as SonarIssueType)
    : "CODE_SMELL";
  const component = raw.component ?? "";

  return {
    key: raw.key,
    rule: raw.rule,
    severity,
    type,
    component,
    filePath: extractFilePathFromComponent(component, projectKey),
    line: typeof raw.line === "number" ? raw.line : null,
    message: raw.message ?? "",
    effort: raw.effort ?? null,
    tags: Array.isArray(raw.tags) ? raw.tags : [],
    status: raw.status ?? "OPEN",
    creationDate: raw.creationDate ?? null,
  };
}

export function parseSonarCliToonOutput(output: string, projectKey: string): SonarIssue[] {
  const trimmed = output.trim();
  if (!trimmed) return [];

  // Prefer JSON if CLI emitted JSON/NDJSON
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed) as RawIssuesResponse | RawSonarIssue[];
    const list = Array.isArray(parsed) ? parsed : (parsed.issues ?? []);
    return list.map((item) => normalizeSonarIssue(item, projectKey));
  }

  // Fallback parser for TOON/line-oriented output: key | severity | type | rule | component:line | message
  const issues: SonarIssue[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean || clean.startsWith("#") || clean.startsWith("---")) continue;
    const parts = clean.split("|").map((p) => p.trim());
    if (parts.length < 5) continue;
    const key = parts[0] ?? "";
    const severity = parts[1] ?? "MINOR";
    const type = parts[2] ?? "CODE_SMELL";
    const rule = parts[3] ?? "";
    const location = parts[4] ?? "";
    const message = parts.slice(5).join(" | ");
    if (!key) continue;

    const lineMatch = /^(.*):(\d+)$/.exec(location);
    const component = lineMatch ? (lineMatch[1] ?? location) : location;
    const lineNum = lineMatch ? Number(lineMatch[2]) : undefined;

    issues.push(
      normalizeSonarIssue(
        {
          key,
          rule,
          severity,
          type,
          component,
          ...(lineNum !== undefined ? { line: lineNum } : {}),
          message,
          status: "OPEN",
        },
        projectKey,
      ),
    );
  }
  return issues;
}

function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") {
    end -= 1;
  }
  return url.slice(0, end);
}

export class SonarClient {
  private readonly cfg: SonarClientConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(cfg: SonarClientConfig, fetchImpl: typeof fetch = fetch) {
    this.cfg = {
      ...cfg,
      hostUrl: stripTrailingSlashes(cfg.hostUrl),
    };
    this.fetchImpl = fetchImpl;
  }

  get isConfigured(): boolean {
    return this.cfg.projectKey.trim().length > 0;
  }

  private headers(): Record<string, string> {
    const hdrs: Record<string, string> = {
      Accept: "application/json",
    };
    if (this.cfg.token) {
      const encoded = Buffer.from(`${this.cfg.token}:`).toString("base64");
      hdrs.Authorization = `Basic ${encoded}`;
    }
    return hdrs;
  }

  async searchOpenIssues(pageSize: number = 100): Promise<SonarIssue[]> {
    if (!this.isConfigured) {
      return [];
    }
    if (this.cfg.dataSource === "cli") {
      return this.searchViaCli();
    }
    return this.searchViaRest(pageSize);
  }

  private async searchViaCli(): Promise<SonarIssue[]> {
    const { stdout } = await execFileAsync(
      "sonar",
      ["list", "issues", "--project", this.cfg.projectKey, "--format", "toon"],
      {
        env: { ...process.env, SONAR_TOKEN: this.cfg.token },
        timeout: 60_000,
      },
    );
    return parseSonarCliToonOutput(stdout, this.cfg.projectKey);
  }

  private async searchViaRest(pageSize: number): Promise<SonarIssue[]> {
    const allIssues: SonarIssue[] = [];
    let page = 1;
    const maxPages = 5;

    while (page <= maxPages) {
      const url = new URL(`${this.cfg.hostUrl}/api/issues/search`);
      url.searchParams.set("componentKeys", this.cfg.projectKey);
      url.searchParams.set("resolved", "false");
      url.searchParams.set("ps", String(pageSize));
      url.searchParams.set("p", String(page));

      const response = await this.fetchImpl(url, { headers: this.headers() });
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new Error(`Sonar API issues/search failed (${response.status}): ${body.slice(0, 200)}`);
      }
      const data = (await response.json()) as RawIssuesResponse;
      const batch = (data.issues ?? []).map((item) =>
        normalizeSonarIssue(item, this.cfg.projectKey),
      );
      allIssues.push(...batch);

      const total = data.total ?? allIssues.length;
      if (batch.length < pageSize || allIssues.length >= total) {
        break;
      }
      page += 1;
    }

    return allIssues;
  }

  async getQualityGateStatus(options?: {
    pullRequest?: string | number | undefined;
    branch?: string | undefined;
  }): Promise<QualityGateStatus> {
    if (!this.isConfigured) {
      return {
        status: "NONE",
        conditions: [],
        checkedAt: new Date().toISOString(),
      };
    }

    const url = new URL(`${this.cfg.hostUrl}/api/qualitygates/project_status`);
    url.searchParams.set("projectKey", this.cfg.projectKey);
    if (options?.pullRequest !== undefined) {
      url.searchParams.set("pullRequest", String(options.pullRequest));
    } else if (options?.branch) {
      url.searchParams.set("branch", options.branch);
    }

    const response = await this.fetchImpl(url, { headers: this.headers() });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(
        `Sonar API qualitygates/project_status failed (${response.status}): ${body.slice(0, 200)}`,
      );
    }
    const data = (await response.json()) as RawQualityGateResponse;
    const rawStatus = data.projectStatus?.status ?? "NONE";
    const conditions: QualityGateCondition[] = (data.projectStatus?.conditions ?? []).map((c) => ({
      status: c.status ?? "OK",
      metricKey: c.metricKey ?? "unknown",
      comparator: c.comparator,
      errorThreshold: c.errorThreshold,
      actualValue: c.actualValue,
    }));

    return {
      status: rawStatus,
      conditions,
      pullRequest: options?.pullRequest !== undefined ? String(options.pullRequest) : undefined,
      checkedAt: new Date().toISOString(),
    };
  }

  async waitForQualityGate(
    options: {
      pullRequest?: string | number | undefined;
      branch?: string | undefined;
      signal?: AbortSignal | undefined;
    },
    sleepImpl: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ): Promise<QualityGateStatus> {
    const deadline = Date.now() + this.cfg.pollTimeoutMs;
    let lastStatus: QualityGateStatus = {
      status: "NONE",
      conditions: [],
      pullRequest: options.pullRequest !== undefined ? String(options.pullRequest) : undefined,
      checkedAt: new Date().toISOString(),
    };

    while (Date.now() < deadline) {
      if (options.signal?.aborted) {
        throw new Error("Sonar quality gate polling aborted");
      }
      try {
        lastStatus = await this.getQualityGateStatus(options);
        if (lastStatus.status === "OK" || lastStatus.status === "ERROR" || lastStatus.status === "WARN") {
          return lastStatus;
        }
      } catch {
        // Analysis for a brand-new PR/branch may return 404 briefly before SonarCloud finishes processing.
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleepImpl(Math.min(this.cfg.pollIntervalMs, remaining));
    }

    return lastStatus;
  }
}
