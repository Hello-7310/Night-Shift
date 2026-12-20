import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  FileWorkflowRunStore,
  agent,
  createOmega,
  defineCrew,
  defineWorkflow,
  inputStep,
  outputStep,
  workflowEdge,
  type Crew,
  type OmegaAgent,
  type OmegaApp,
  type OmegaWorkflow,
} from "@future-agi/omega-core";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  createMemoryRecord,
  type MemoryRecord,
} from "@future-agi/omega-memory";
import { PUBLIC_SDK_VALUE_EXPORTS } from "@future-agi/omega-sdk";
import type { CrewConfig } from "../config.js";
import { writeJsonAtomic } from "../state/ledger.js";

export interface NightShiftOmegaRuntime {
  readonly app: OmegaApp;
  readonly crew: Crew;
  readonly workflow: OmegaWorkflow;
  readonly workflowStore: FileWorkflowRunStore;
  readonly memoryStore: FileMemoryStore;
  readonly agents: readonly OmegaAgent[];
  readonly sdkExportsCount: number;
  rememberOutcome(params: {
    issueKey: string;
    agentId: string;
    summary: string;
    tags: string[];
    importance?: number;
  }): Promise<void>;
  recallRecentLessons(query: string): Promise<string[]>;
  checkpointPhase(phase: string, payload: Record<string, string | number | boolean>): Promise<string>;
}

export function buildCrewAgents(model: string): OmegaAgent[] {
  return [
    agent({
      id: "scout",
      name: "Scout",
      instructions:
        "Inspect open SonarQube issues and failed PR checks, normalize metadata, and hand off discovered items to Triager.",
      model,
    }),
    agent({
      id: "triager",
      name: "Triager",
      instructions:
        "Rank issues by severity and fix safety. Approve only small, local fixes (code smells, small bugs, dead code). Skip hotspots, refactors, and config/CI.",
      model,
    }),
    agent({
      id: "fixer",
      name: "Fixer",
      instructions:
        "Prepare an isolated git worktree on branch nightshift/<issueKey>, invoke Tirion headless CLI with the issue context, validate guardrails, and commit safely.",
      model,
    }),
    agent({
      id: "verifier",
      name: "Verifier",
      instructions:
        "Run target unit tests, push the issue branch (never main), poll SonarQube Cloud PR analysis, and record the quality gate outcome.",
      model,
    }),
    agent({
      id: "gatekeeper",
      name: "Gatekeeper",
      instructions:
        "Open a pull request only when tests and SonarQube quality gate pass. Retry up to the configured cap or mark NEEDS_HUMAN. Never merge into main.",
      model,
    }),
    agent({
      id: "reporter",
      name: "Reporter",
      instructions:
        "Summarize overnight activity honestly in Markdown, HTML dashboard, and Slack/Discord webhook format, highlighting PRs that need human review.",
      model,
    }),
  ];
}

export function buildNightShiftWorkflow(): OmegaWorkflow {
  return defineWorkflow({
    id: "night-shift-cycle",
    name: "Night Shift Tech Debt Cycle",
    outputNodeId: "report_output",
    steps: [
      inputStep("input"),
      outputStep("report_output", {
        label: "Cycle Checkpoint Output",
      }),
    ],
    edges: [workflowEdge("input", "report_output", { id: "e-input-output" })],
  });
}

export function createNightShiftOmegaRuntime(cfg: CrewConfig): NightShiftOmegaRuntime {
  mkdirSync(cfg.omegaStateDir, { recursive: true });
  if (cfg.omegaStoreKey && !process.env.OMEGA_STORE_KEY) {
    process.env.OMEGA_STORE_KEY = cfg.omegaStoreKey;
  }
  if (!process.env.OMEGA_STORE_KEY && !process.env.OMEGA_HOME) {
    process.env.OMEGA_HOME = cfg.omegaStateDir;
  }
  const workflowRunsFile = join(cfg.omegaStateDir, "workflow-runs.json");
  const memoryFile = join(cfg.omegaStateDir, "memory.json");

  const agents = buildCrewAgents(cfg.omegaModel);
  const app = createOmega({
    agents,
    defaultAgent: "scout",
  });

  const crew = defineCrew({
    app,
    tasks: [
      {
        id: "scout_scan",
        agent: "scout",
        description: "Scan open SonarQube issues and open PR check failures for {projectKey}.",
        expectedOutput: "JSON list of discovered issues and PR failures.",
      },
      {
        id: "triage_rank",
        agent: "triager",
        description: "Select up to {maxIssues} safe, local issues and record skip reasons for the rest.",
        expectedOutput: "Ordered shortlist of safe issues and skip reasons.",
        context: ["scout_scan"],
      },
      {
        id: "fix_with_tirion",
        agent: "fixer",
        description: "Fix each shortlisted issue in a dedicated worktree using tirion --prompt.",
        expectedOutput: "Verified local git diffs and commit SHAs.",
        context: ["triage_rank"],
      },
      {
        id: "verify_gate",
        agent: "verifier",
        description: "Run tests, push nightshift branches, and confirm SonarQube PR quality gate.",
        expectedOutput: "Test results and SonarQube quality gate statuses.",
        context: ["fix_with_tirion"],
      },
      {
        id: "gatekeep_pr",
        agent: "gatekeeper",
        description: "Open PRs only for verified passing branches or mark NEEDS_HUMAN.",
        expectedOutput: "Opened PR URLs, retries queued, and NEEDS_HUMAN items.",
        context: ["verify_gate"],
      },
      {
        id: "morning_report",
        agent: "reporter",
        description: "Produce an honest morning report for {projectKey}.",
        expectedOutput: "Markdown and HTML summary plus notification payload.",
        context: ["gatekeep_pr"],
      },
    ],
  });

  const workflow = buildNightShiftWorkflow();
  const workflowStore = new FileWorkflowRunStore(workflowRunsFile);
  const memoryStore = new FileMemoryStore(memoryFile, { lexical: true });
  const fallbackMemoryFile = join(cfg.omegaStateDir, "memory-fallback.json");
  const fallbackMemory = new InMemoryMemoryStore();
  let useFallbackMemory = false;

  const loadFallbackMemory = async (): Promise<void> => {
    if (!existsSync(fallbackMemoryFile)) return;
    try {
      const records = JSON.parse(readFileSync(fallbackMemoryFile, "utf8")) as MemoryRecord[];
      for (const rec of records) {
        await fallbackMemory.put(rec);
      }
    } catch {
      // Corrupt fallback file is ignored safely.
    }
  };

  const isWindowsSymlinkError = (err: unknown): boolean =>
    err instanceof Error &&
    (err.message.includes("EPERM") && err.message.includes("symlink"));

  return {
    app,
    crew,
    workflow,
    workflowStore,
    memoryStore,
    agents,
    sdkExportsCount: PUBLIC_SDK_VALUE_EXPORTS.length,

    async rememberOutcome(params): Promise<void> {
      const workspaceId = cfg.sonarProjectKey || "night-shift";
      const record = createMemoryRecord({
        content: `[${params.agentId}] ${params.issueKey}: ${params.summary}`,
        scope: "workspace",
        workspaceId,
        tags: ["night-shift", params.agentId.toLowerCase(), ...params.tags],
        importance: params.importance ?? 0.7,
      });

      if (!useFallbackMemory) {
        try {
          await memoryStore.put(record);
          return;
        } catch (err) {
          if (!isWindowsSymlinkError(err)) throw err;
          useFallbackMemory = true;
          await loadFallbackMemory();
        }
      }

      await fallbackMemory.put(record);
      const all = await fallbackMemory.list("workspace");
      writeJsonAtomic(fallbackMemoryFile, all);
    },

    async recallRecentLessons(query: string): Promise<string[]> {
      const workspaceId = cfg.sonarProjectKey || "night-shift";
      if (!useFallbackMemory) {
        try {
          const results = await memoryStore.search({
            text: query,
            scopes: ["workspace"],
            workspaceId,
            limit: 5,
          });
          return results.map((entry) => entry.record.content);
        } catch (err) {
          if (!isWindowsSymlinkError(err)) throw err;
          useFallbackMemory = true;
          await loadFallbackMemory();
        }
      }

      const results = await fallbackMemory.search({
        text: query,
        scopes: ["workspace"],
        workspaceId,
        limit: 5,
      });
      return results.map((entry) => entry.record.content);
    },

    async checkpointPhase(
      phase: string,
      payload: Record<string, string | number | boolean>,
    ): Promise<string> {
      const run = await app.runWorkflow(workflow, { phase, ...payload });
      const record = await workflowStore.save({
        workflow: workflow.workflow,
        input: { input: { phase, ...payload } },
        run,
        metadata: {
          projectKey: cfg.sonarProjectKey || "unconfigured",
          phase,
        },
      });
      return record.id;
    },
  };
}
