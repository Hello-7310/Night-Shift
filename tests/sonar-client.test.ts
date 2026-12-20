import { describe, expect, it, vi } from "vitest";
import {
  SonarClient,
  extractFilePathFromComponent,
  parseSonarCliToonOutput,
} from "../crew/lib/sonar-client.js";

describe("SonarClient", () => {
  it("extracts relative file path from component keys", () => {
    expect(extractFilePathFromComponent("org_proj:src/index.ts", "org_proj")).toBe("src/index.ts");
    expect(extractFilePathFromComponent("other:lib/a.ts", "org_proj")).toBe("lib/a.ts");
    expect(extractFilePathFromComponent("plain.ts", "org_proj")).toBe("plain.ts");
  });

  it("parses JSON and TOON CLI issue outputs", () => {
    const fromJson = parseSonarCliToonOutput(
      JSON.stringify({ issues: [{ key: "K1", rule: "ts:S1", severity: "MAJOR", type: "BUG", component: "p:src/a.ts", line: 4, message: "Fix me" }] }),
      "p",
    );
    expect(fromJson).toHaveLength(1);
    expect(fromJson[0]?.filePath).toBe("src/a.ts");

    const fromToon = parseSonarCliToonOutput(
      "# comment\nK2 | MINOR | CODE_SMELL | ts:S2 | p:src/b.ts:19 | Unused import",
      "p",
    );
    expect(fromToon).toHaveLength(1);
    expect(fromToon[0]).toMatchObject({ key: "K2", line: 19, filePath: "src/b.ts" });
    expect(parseSonarCliToonOutput("", "p")).toEqual([]);
  });

  it("fetches paginated issues and quality gate statuses over REST", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes("/api/issues/search")) {
        return new Response(
          JSON.stringify({
            total: 1,
            issues: [
              {
                key: "AZ-10",
                rule: "typescript:S1481",
                severity: "MINOR",
                type: "CODE_SMELL",
                component: "demo:src/index.ts",
                line: 7,
                message: "Unused var",
                effort: "5min",
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          projectStatus: {
            status: "OK",
            conditions: [{ status: "OK", metricKey: "new_coverage", actualValue: "90" }],
          },
        }),
        { status: 200 },
      );
    });

    const client = new SonarClient(
      {
        hostUrl: "https://sonarcloud.io/",
        projectKey: "demo",
        token: "squ_secret",
        dataSource: "rest",
        pollIntervalMs: 1,
        pollTimeoutMs: 50,
      },
      fetchMock,
    );

    const issues = await client.searchOpenIssues();
    expect(issues).toHaveLength(1);
    expect(issues[0]?.key).toBe("AZ-10");

    const gate = await client.waitForQualityGate({ pullRequest: 5 }, async () => {});
    expect(gate.status).toBe("OK");
    expect(gate.pullRequest).toBe("5");
  });

  it("returns empty/NONE when unconfigured", async () => {
    const client = new SonarClient({
      hostUrl: "https://sonarcloud.io",
      projectKey: "",
      token: "",
      dataSource: "rest",
      pollIntervalMs: 1,
      pollTimeoutMs: 10,
    });
    expect(await client.searchOpenIssues()).toEqual([]);
    expect((await client.getQualityGateStatus()).status).toBe("NONE");
  });
});
