import { config as loadDotenv } from "dotenv";
import { resolve } from "node:path";
import { z } from "zod";

loadDotenv({ quiet: true });

function parseCsv(value: string): string[] {
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
  if (normalized === "false" || normalized === "0" || normalized === "no") return false;
  return fallback;
}

const configSchema = z.object({
  targetRepoPath: z.string().min(1),
  targetBaseBranch: z.string().min(1).default("main"),
  targetTestCommand: z.string().min(1).default("npm test"),
  allowedPathPrefixes: z.array(z.string().min(1)).min(1),
  maxChangedLines: z.number().int().positive().max(1000).default(80),

  sonarHostUrl: z.string().url().default("https://sonarcloud.io"),
  sonarOrganization: z.string().default(""),
  sonarProjectKey: z.string().default(""),
  sonarToken: z.string().default(""),
  sonarDataSource: z.enum(["rest", "cli"]).default("rest"),
  sonarPollIntervalMs: z.number().int().positive().default(15_000),
  sonarPollTimeoutMs: z.number().int().positive().default(600_000),

  githubToken: z.string().default(""),
  githubOwner: z.string().default(""),
  githubRepo: z.string().default(""),
  prAsDraft: z.boolean().default(false),

  omegaModel: z.string().min(1).default("openai:gpt-4o-mini"),
  openaiApiKey: z.string().default(""),
  anthropicApiKey: z.string().default(""),
  ollamaBaseUrl: z.string().default("http://127.0.0.1:11434"),
  omegaStoreKey: z.string().default(""),
  fiApiKey: z.string().default(""),
  fiSecretKey: z.string().default(""),

  tirionBin: z.string().min(1).default("tirion"),
  tirionTimeoutSeconds: z.number().int().positive().default(300),
  tirionPermissionMode: z
    .enum(["auto-approve-ask", "allow-and-record", "fail-on-ask"])
    .default("allow-and-record"),
  tirionBuildProviderProfile: z.string().default(""),
  tirionBuildBaseModel: z.string().default(""),

  maxIssuesPerNight: z.number().int().positive().max(200).default(12),
  maxRetriesPerIssue: z.number().int().min(0).max(5).default(2),
  cycleIntervalMinutes: z.number().positive().max(180).default(25),
  maxRuntimeHours: z.number().positive().max(24).default(6.5),
  maxLlmCallsPerNight: z.number().int().positive().default(120),
  maxEstimatedCostUsd: z.number().positive().default(5.0),
  dryRun: z.boolean().default(false),
  killSwitchFile: z.string().min(1),

  slackWebhookUrl: z.string().default(""),
  discordWebhookUrl: z.string().default(""),
  reportDir: z.string().min(1),
  logDir: z.string().min(1),
  ledgerPath: z.string().min(1),
  omegaStateDir: z.string().min(1),
});

export type CrewConfig = z.infer<typeof configSchema>;

function toNumber(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") {
    end -= 1;
  }
  return url.slice(0, end);
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): CrewConfig {
  return configSchema.parse({
    targetRepoPath: resolve(cwd, env.TARGET_REPO_PATH || "./target"),
    targetBaseBranch: env.TARGET_BASE_BRANCH || "main",
    targetTestCommand: env.TARGET_TEST_COMMAND || "npm test",
    allowedPathPrefixes: parseCsv(env.ALLOWED_PATH_PREFIXES || "src/,lib/,crew/,report/"),
    maxChangedLines: toNumber(env.MAX_CHANGED_LINES, 80),

    sonarHostUrl: stripTrailingSlashes(env.SONAR_HOST_URL || "https://sonarcloud.io"),
    sonarOrganization: env.SONAR_ORGANIZATION || "",
    sonarProjectKey: env.SONAR_PROJECT_KEY || "",
    sonarToken: env.SONAR_TOKEN || "",
    sonarDataSource: env.SONAR_DATA_SOURCE === "cli" ? "cli" : "rest",
    sonarPollIntervalMs: toNumber(env.SONAR_POLL_INTERVAL_MS, 15_000),
    sonarPollTimeoutMs: toNumber(env.SONAR_POLL_TIMEOUT_MS, 600_000),

    githubToken: env.GITHUB_TOKEN || "",
    githubOwner: env.GITHUB_OWNER || "",
    githubRepo: env.GITHUB_REPO || "",
    prAsDraft: parseBool(env.PR_AS_DRAFT, false),

    omegaModel: env.OMEGA_MODEL || "openai:gpt-4o-mini",
    openaiApiKey: env.OPENAI_API_KEY || "",
    anthropicApiKey: env.ANTHROPIC_API_KEY || "",
    ollamaBaseUrl: env.OLLAMA_BASE_URL || "http://127.0.0.1:11434",
    omegaStoreKey: env.OMEGA_STORE_KEY || "",
    fiApiKey: env.FI_API_KEY || "",
    fiSecretKey: env.FI_SECRET_KEY || "",

    tirionBin: env.TIRION_BIN || "tirion",
    tirionTimeoutSeconds: toNumber(env.TIRION_TIMEOUT_SECONDS, 300),
    tirionPermissionMode:
      env.TIRION_PERMISSION_MODE === "auto-approve-ask" ||
      env.TIRION_PERMISSION_MODE === "fail-on-ask"
        ? env.TIRION_PERMISSION_MODE
        : "allow-and-record",
    tirionBuildProviderProfile: env.TIRION_BUILD_PROVIDER_PROFILE || "",
    tirionBuildBaseModel: env.TIRION_BUILD_BASE_MODEL || "",

    maxIssuesPerNight: toNumber(env.MAX_ISSUES_PER_NIGHT, 12),
    maxRetriesPerIssue: toNumber(env.MAX_RETRIES_PER_ISSUE, 2),
    cycleIntervalMinutes: toNumber(env.CYCLE_INTERVAL_MINUTES, 25),
    maxRuntimeHours: toNumber(env.MAX_RUNTIME_HOURS, 6.5),
    maxLlmCallsPerNight: toNumber(env.MAX_LLM_CALLS_PER_NIGHT, 120),
    maxEstimatedCostUsd: toNumber(env.MAX_ESTIMATED_COST_USD, 5.0),
    dryRun: parseBool(env.DRY_RUN, false),
    killSwitchFile: resolve(cwd, env.KILL_SWITCH_FILE || "./STOP"),

    slackWebhookUrl: env.SLACK_WEBHOOK_URL || "",
    discordWebhookUrl: env.DISCORD_WEBHOOK_URL || "",
    reportDir: resolve(cwd, env.REPORT_DIR || "./report"),
    logDir: resolve(cwd, env.LOG_DIR || "./runs"),
    ledgerPath: resolve(cwd, env.LEDGER_PATH || "./crew/state/ledger.json"),
    omegaStateDir: resolve(cwd, env.OMEGA_STATE_DIR || "./crew/state/omega"),
  });
}

export function collectSecrets(cfg: CrewConfig): string[] {
  const candidates = [
    cfg.sonarToken,
    cfg.githubToken,
    cfg.openaiApiKey,
    cfg.anthropicApiKey,
    cfg.omegaStoreKey,
    cfg.fiApiKey,
    cfg.fiSecretKey,
    cfg.slackWebhookUrl,
    cfg.discordWebhookUrl,
  ];
  return candidates.filter((secret) => secret.length >= 6);
}
