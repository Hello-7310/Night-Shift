import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentName, IssueState, LogEntry } from "../types.js";

const TOKEN_PATTERNS: readonly RegExp[] = [
  /(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /sk-[A-Za-z0-9_-]{20,}/g,
  /squ_[A-Za-z0-9]{20,}/g,
  /sqp_[A-Za-z0-9]{20,}/g,
  /sqa_[A-Za-z0-9]{20,}/g,
  /https:\/\/hooks\.slack\.com\/services\/[^\s"']+/g,
  /https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/[^\s"']+/g,
  /(Bearer\s+)[A-Za-z0-9._-]{16,}/gi,
];

export function redactSecrets(input: string, knownSecrets: readonly string[] = []): string {
  let output = input;
  for (const secret of knownSecrets) {
    if (secret && secret.length >= 6) {
      output = output.split(secret).join("[REDACTED]");
    }
  }
  for (const pattern of TOKEN_PATTERNS) {
    output = output.replace(pattern, (match, prefix?: string) => {
      if (prefix && match.toLowerCase().startsWith("bearer ")) {
        return `${prefix}[REDACTED]`;
      }
      return "[REDACTED]";
    });
  }
  return output;
}

export function getLogFilePath(logDir: string, date: Date = new Date()): string {
  const yyyyMmDd = date.toISOString().slice(0, 10);
  return join(logDir, `night-shift-${yyyyMmDd}.log`);
}

export class NightShiftLogger {
  private readonly logDir: string;
  private readonly secrets: readonly string[];
  private readonly echoToConsole: boolean;

  constructor(logDir: string, secrets: readonly string[] = [], echoToConsole: boolean = true) {
    this.logDir = logDir;
    this.secrets = secrets;
    this.echoToConsole = echoToConsole;
    mkdirSync(logDir, { recursive: true });
  }

  get currentFile(): string {
    return getLogFilePath(this.logDir);
  }

  log(entry: Omit<LogEntry, "timestamp"> & { timestamp?: string | undefined }): LogEntry {
    const fullEntry: LogEntry = {
      ...entry,
      timestamp: entry.timestamp ?? new Date().toISOString(),
      message: redactSecrets(entry.message, this.secrets),
    };

    const parts: string[] = [
      fullEntry.timestamp,
      `[${fullEntry.level}]`,
      `[${fullEntry.agent}]`,
    ];
    if (fullEntry.issueKey) parts.push(`[${fullEntry.issueKey}]`);
    if (fullEntry.stateFrom || fullEntry.stateTo) {
      parts.push(`${fullEntry.stateFrom ?? "NONE"}->${fullEntry.stateTo ?? "NONE"}`);
    }
    if (fullEntry.durationMs !== undefined) {
      parts.push(`(${fullEntry.durationMs}ms)`);
    }
    parts.push(fullEntry.message);

    const line = parts.join(" ");
    mkdirSync(this.logDir, { recursive: true });
    appendFileSync(this.currentFile, `${line}\n`, "utf8");

    if (this.echoToConsole) {
      if (fullEntry.level === "ERROR") {
        console.error(line);
      } else if (fullEntry.level === "WARN") {
        console.warn(line);
      } else {
        console.log(line);
      }
    }
    return fullEntry;
  }

  info(
    agent: AgentName,
    message: string,
    extra?: {
      issueKey?: string | undefined;
      stateFrom?: IssueState | null | undefined;
      stateTo?: IssueState | undefined;
      durationMs?: number | undefined;
    },
  ): LogEntry {
    return this.log({ level: "INFO", agent, message, ...extra });
  }

  warn(
    agent: AgentName,
    message: string,
    extra?: {
      issueKey?: string | undefined;
      stateFrom?: IssueState | null | undefined;
      stateTo?: IssueState | undefined;
      durationMs?: number | undefined;
    },
  ): LogEntry {
    return this.log({ level: "WARN", agent, message, ...extra });
  }

  error(
    agent: AgentName,
    message: string,
    extra?: {
      issueKey?: string | undefined;
      stateFrom?: IssueState | null | undefined;
      stateTo?: IssueState | undefined;
      durationMs?: number | undefined;
    },
  ): LogEntry {
    return this.log({ level: "ERROR", agent, message, ...extra });
  }
}
