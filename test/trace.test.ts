import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { SpanStatusCode } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Config } from "../src/config.js";
import { convertRollout, markUploadedTurns } from "../src/trace.js";

const exporter = new InMemorySpanExporter();
let provider: NodeTracerProvider;

const baseConfig: Config = {
  enabled: true,
  project_name: "codex-test",
  max_chars: 20_000,
  batch: true,
  dry_run: false,
  debug: false,
  fail_on_error: false,
};

const fixturesRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/sessions");

/** Copy the fixture session tree to a fresh temp dir (isolates sidecar writes). */
function stageFixtures(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phoenix-codex-trace-"));
  fs.cpSync(fixturesRoot, path.join(dir, "sessions"), { recursive: true });
  return path.join(dir, "sessions", "2026", "06", "03");
}

const attr = (span: ReadableSpan, key: string): string =>
  span.attributes[key] == null ? "" : String(span.attributes[key]);
const oiKind = (span: ReadableSpan): string => attr(span, "openinference.span.kind");
const startMs = (span: ReadableSpan): number => span.startTime[0] * 1000 + span.startTime[1] / 1e6;
const parentId = (span: ReadableSpan): string | undefined =>
  (span as unknown as { parentSpanContext?: { spanId?: string } }).parentSpanContext?.spanId ??
  (span as unknown as { parentSpanId?: string }).parentSpanId;

beforeAll(() => {
  provider = new NodeTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  provider.register();
});

afterAll(async () => {
  await provider.shutdown();
});

beforeEach(() => {
  exporter.reset();
});

describe("convertRollout", () => {
  it("emits an agent -> LLM -> tool tree with backdated timestamps", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-basic-main.jsonl"), { config: baseConfig });

    const spans = exporter.getFinishedSpans();
    const root = spans.find((s) => s.name === "Codex Turn");
    expect(root, "expected a 'Codex Turn' root span").toBeDefined();
    expect(oiKind(root!)).toBe("AGENT");
    expect(parentId(root!)).toBeUndefined(); // top-level turn = its own trace
    expect(attr(root!, "input.value")).toContain("List the files");
    expect(attr(root!, "output.value")).toContain("two files");
    expect(attr(root!, "session.id")).toBe("sess-basic");

    // Backdated to the turn's task_started timestamp.
    expect(startMs(root!)).toBe(Date.parse("2026-06-03T10:00:01.000Z"));

    // Two LLM spans, both children of the root.
    const generations = spans.filter((s) => oiKind(s) === "LLM");
    expect(generations).toHaveLength(2);
    for (const gen of generations) {
      expect(parentId(gen)).toBe(root!.spanContext().spanId);
      expect(attr(gen, "llm.model_name")).toBe("gpt-5.4");
    }
    // First generation carries token usage.
    const usage = generations
      .map((g) => attr(g, "llm.token_count.total"))
      .find((u) => u === "120");
    expect(usage, "expected usage details with 120 total tokens").toBeTruthy();

    // One tool span, nested under an LLM span, with the captured command output.
    const tools = spans.filter((s) => oiKind(s) === "TOOL");
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe("exec_command");
    expect(attr(tools[0], "output.value")).toContain("file1.txt");
    expect(generations.map((g) => g.spanContext().spanId)).toContain(parentId(tools[0]));
  });

  it("nests subagent turns under the spawning turn and marks errors/interruptions", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-parent.jsonl"), { config: baseConfig });

    const spans = exporter.getFinishedSpans();
    const turnRoots = spans.filter((s) => s.name === "Codex Turn" && oiKind(s) === "AGENT");
    // Parent turn + nested subagent turn.
    expect(turnRoots).toHaveLength(2);

    const parent = turnRoots.find((s) => parentId(s) === undefined);
    const child = turnRoots.find((s) => parentId(s) !== undefined);
    expect(parent).toBeDefined();
    expect(child).toBeDefined();

    // The subagent turn is nested somewhere under the parent's trace.
    expect(child!.spanContext().traceId).toBe(parent!.spanContext().traceId);
    expect(attr(child!, "input.value")).toContain("tell a joke");

    // Aborted turn is flagged on the parent root.
    expect(attr(parent!, "codex.aborted")).toBe("true");

    // The failing exec is recorded as an ERROR-status tool span.
    const failedTool = spans.find(
      (s) => oiKind(s) === "TOOL" && s.status.code === SpanStatusCode.ERROR,
    );
    expect(failedTool, "expected a failed tool span").toBeDefined();
    expect(failedTool!.status.message).toContain("command failed");
  });

  it("skips turns already recorded in the sidecar (dedup)", async () => {
    const dir = stageFixtures();
    const file = path.join(dir, "rollout-basic-main.jsonl");

    const uploadedTurns = await convertRollout(file, { config: baseConfig });
    const firstCount = exporter.getFinishedSpans().length;
    expect(firstCount).toBeGreaterThan(0);
    expect(uploadedTurns).toEqual([{ rolloutFile: file, turnId: "turn-1" }]);
    expect(fs.existsSync(`${file}.phoenix`)).toBe(false);

    await markUploadedTurns(uploadedTurns);
    expect(fs.existsSync(`${file}.phoenix`)).toBe(true);

    exporter.reset();
    await convertRollout(file, { config: baseConfig });
    expect(exporter.getFinishedSpans()).toHaveLength(0);
  });

  it("does not write sidecar state in dry-run mode", async () => {
    const dir = stageFixtures();
    const file = path.join(dir, "rollout-basic-main.jsonl");

    const uploadedTurns = await convertRollout(file, { config: { ...baseConfig, dry_run: true } });

    expect(exporter.getFinishedSpans().length).toBeGreaterThan(0);
    expect(uploadedTurns).toEqual([]);
    expect(fs.existsSync(`${file}.phoenix`)).toBe(false);
  });
});
