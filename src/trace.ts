import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import {
  context,
  SpanKind,
  SpanStatusCode,
  trace,
  type Context,
  type Span,
  type SpanAttributes,
} from "@opentelemetry/api";

import type { Config } from "./config.js";
import { parseSession } from "./parse.js";
import { loadUploadedTurnIds, markTurnUploaded } from "./sidecar.js";
import type { ModelStep, RolloutLine, SessionMeta, TokenUsage, ToolCall, Turn } from "./types.js";
import { debugLog, toText, truncate } from "./utils.js";

const tracer = trace.getTracer("codex-phoenix-tracing", "0.1.0");

export type UploadedTurn = {
  rolloutFile: string;
  turnId: string;
};

async function loadSession(file: string): Promise<RolloutLine[]> {
  const data = await fs.readFile(file, "utf-8");
  const lines: RolloutLine[] = [];
  for (const raw of data.split("\n")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      lines.push(JSON.parse(trimmed) as RolloutLine);
    } catch {
      // Skip malformed lines rather than aborting the whole upload.
    }
  }
  return lines;
}

/**
 * Resolve a subagent's rollout file from its thread id.
 *
 * Rollouts live at `<sessionsRoot>/YYYY/MM/DD/rollout-<ts>-<threadId>.jsonl`.
 * Starting from the parent rollout, we walk up to the sessions root and search
 * for a file whose name ends with the subagent's thread id.
 */
async function findSubagentRollout(
  parentFile: string,
  threadId: string,
): Promise<string | undefined> {
  const suffix = `-${threadId}.jsonl`;
  const root = path.resolve(path.dirname(parentFile), "../../..");

  async function walk(dir: string): Promise<string | undefined> {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const found = await walk(full);
        if (found) return found;
      } else if (entry.isFile() && entry.name.endsWith(suffix)) {
        return full;
      }
    }
    return undefined;
  }

  return walk(root);
}

type Clip = {
  (value: string): string;
  (value: unknown): unknown;
};

/** Build a clip() that truncates long strings to `maxChars`. */
function makeClip(maxChars: number): Clip {
  function clip(value: string): string;
  function clip(value: unknown): unknown;
  function clip(value: unknown): unknown {
    if (typeof value !== "string") return value;
    const { text, meta } = truncate(value, maxChars);
    return meta ? `${text}\n...[truncated ${meta.originalLength - text.length} chars]` : text;
  }
  return clip;
}

function compactAttributes(attrs: SpanAttributes): SpanAttributes {
  return Object.fromEntries(
    Object.entries(attrs).filter(([, value]) => value !== undefined),
  ) as SpanAttributes;
}

function encodeValue(
  value: unknown,
  clip: Clip,
): { value: string; mimeType: "text/plain" | "application/json" } | undefined {
  if (value == null) return undefined;
  const isText = typeof value === "string";
  const raw = isText ? value : toText(value);
  return {
    value: clip(raw) as string,
    mimeType: isText ? "text/plain" : "application/json",
  };
}

function inputOutputAttributes(
  input: unknown,
  output: unknown,
  clip: Clip,
): SpanAttributes {
  const inputValue = encodeValue(input, clip);
  const outputValue = encodeValue(output, clip);
  return compactAttributes({
    "input.value": inputValue?.value,
    "input.mime_type": inputValue?.mimeType,
    "output.value": outputValue?.value,
    "output.mime_type": outputValue?.mimeType,
  });
}

function commonAttributes(
  config: Config,
  sessionMeta: SessionMeta,
  extra?: SpanAttributes,
): SpanAttributes {
  return compactAttributes({
    "session.id": sessionMeta.sessionId,
    "user.id": config.user_id,
    "tag.tags": config.tags,
    metadata: config.metadata ? JSON.stringify(config.metadata) : undefined,
    ...extra,
  });
}

function usageAttributes(usage: TokenUsage | undefined): SpanAttributes {
  if (!usage) return {};
  return compactAttributes({
    "llm.token_count.prompt": usage.input_tokens,
    "llm.token_count.completion": usage.output_tokens,
    "llm.token_count.total": usage.total_tokens,
    "llm.token_count.prompt_details.cache_read": usage.cached_input_tokens,
    "llm.token_count.completion_details.reasoning": usage.reasoning_output_tokens,
    "codex.usage.input_tokens": usage.input_tokens,
    "codex.usage.output_tokens": usage.output_tokens,
    "codex.usage.total_tokens": usage.total_tokens,
    "codex.usage.cached_input_tokens": usage.cached_input_tokens,
    "codex.usage.reasoning_output_tokens": usage.reasoning_output_tokens,
  });
}

function buildGenerationOutput(step: ModelStep, clip: Clip): Record<string, unknown> | undefined {
  const output: Record<string, unknown> = {};
  if (step.text) output.content = clip(step.text);
  if (step.reasoning) output.reasoning = clip(step.reasoning);
  if (step.toolCalls.length > 0) {
    output.tool_calls = step.toolCalls.map((tc) => ({
      id: tc.callId,
      name: tc.name,
      arguments: tc.args,
    }));
  }
  return Object.keys(output).length > 0 ? output : undefined;
}

function startSpan(
  name: string,
  attrs: SpanAttributes,
  startTime: number,
  parentContext: Context,
): Span {
  return tracer.startSpan(
    name,
    {
      kind: SpanKind.INTERNAL,
      startTime: new Date(startTime),
      attributes: compactAttributes(attrs),
    },
    parentContext,
  );
}

/** Emit a single turn (and its subagents) as an OpenTelemetry span tree. */
async function emitTurn(
  turn: Turn,
  sessionMeta: SessionMeta,
  ctx: {
    config: Config;
    rolloutFile: string;
    parentContext?: Context;
  },
): Promise<void> {
  const clip = makeClip(ctx.config.max_chars);
  const parentContext = ctx.parentContext ?? context.active();

  const root = startSpan(
    "Codex Turn",
    {
      ...commonAttributes(ctx.config, sessionMeta, {
        "openinference.span.kind": "AGENT",
        "codex.turn_id": turn.turnId,
        "codex.thread_id": sessionMeta.sessionId,
        "codex.model": turn.model,
        "codex.model_provider": sessionMeta.modelProvider,
        "codex.cli_version": sessionMeta.cliVersion,
        "codex.aborted": turn.aborted,
        "codex.tool_call_count": turn.steps.reduce((n, s) => n + s.toolCalls.length, 0),
      }),
      ...inputOutputAttributes(turn.userInput, turn.finalOutput, clip),
    },
    turn.startTime,
    parentContext,
  );
  const rootContext = trace.setSpan(parentContext, root);

  try {
    await context.with(rootContext, async () => {
      let previousToolResults: unknown = undefined;

      for (let i = 0; i < turn.steps.length; i++) {
        const step = turn.steps[i];
        const generationInput =
          i === 0 ? (turn.userInput != null ? turn.userInput : undefined) : previousToolResults;
        const generationOutput = buildGenerationOutput(step, clip);
        const generation = startSpan(
          turn.model ?? "codex.generation",
          {
            ...commonAttributes(ctx.config, sessionMeta, {
              "openinference.span.kind": "LLM",
              "llm.model_name": turn.model,
              "llm.provider": sessionMeta.modelProvider,
              "llm.invocation_parameters": turn.invocationParams
                ? JSON.stringify(turn.invocationParams)
                : undefined,
              "codex.step_index": i,
            }),
            ...usageAttributes(step.usage),
            ...inputOutputAttributes(generationInput, generationOutput, clip),
          },
          step.startTime,
          context.active(),
        );
        const generationContext = trace.setSpan(context.active(), generation);

        try {
          for (const tc of step.toolCalls) {
            emitToolCall(tc, generationContext, ctx.config, sessionMeta, clip, step.endTime);
          }
        } finally {
          generation.end(new Date(step.endTime));
        }

        previousToolResults =
          step.toolCalls.length > 0
            ? step.toolCalls.map((tc) => ({
                name: tc.name,
                output: tc.output != null ? clip(toText(tc.output)) : undefined,
                ...(tc.error ? { error: clip(tc.error) } : {}),
              }))
            : undefined;
      }

      // Subagent threads spawned by this turn are nested under the turn root.
      for (const threadId of turn.subagentThreadIds) {
        const subFile = await findSubagentRollout(ctx.rolloutFile, threadId);
        if (!subFile) {
          debugLog(`subagent rollout not found for thread ${threadId}`);
          continue;
        }
        await convertRollout(subFile, { config: ctx.config, parentContext: rootContext });
      }
    });
  } finally {
    root.end(new Date(turn.endTime));
  }
}

function emitToolCall(
  tc: ToolCall,
  parentContext: Context,
  config: Config,
  sessionMeta: SessionMeta,
  clip: Clip,
  fallbackEnd: number,
): void {
  const tool = startSpan(
    tc.name || "tool",
    {
      ...commonAttributes(config, sessionMeta, {
        "openinference.span.kind": "TOOL",
        "tool.name": tc.name,
        "tool.parameters": toText(tc.args),
        "codex.call_id": tc.callId,
      }),
      ...inputOutputAttributes(tc.args, tc.output != null ? tc.output : undefined, clip),
    },
    tc.startTime,
    parentContext,
  );
  if (tc.error) {
    tool.recordException(tc.error);
    tool.setStatus({ code: SpanStatusCode.ERROR, message: clip(tc.error) as string });
  }
  tool.end(new Date(tc.endTime ?? fallbackEnd));
}

/**
 * Convert a Codex rollout file into Phoenix/OpenTelemetry traces.
 *
 * Top-level turns each become their own trace, grouped by OpenInference
 * `session.id`. Subagent rollouts are nested under the spawning turn via the
 * OpenTelemetry parent context.
 */
export async function convertRollout(
  rolloutFile: string,
  options: { config: Config; parentContext?: Context },
): Promise<UploadedTurn[]> {
  const { sessionMeta, turns } = parseSession(await loadSession(rolloutFile));
  debugLog(`parsed ${turns.length} turn(s) from ${path.basename(rolloutFile)}`);

  // Subagent rollout: nest everything under the parent turn, no dedup/session wrapping.
  if (options.parentContext) {
    for (const turn of turns) {
      await emitTurn(turn, sessionMeta, {
        config: options.config,
        rolloutFile,
        parentContext: options.parentContext,
      });
    }
    return [];
  }

  const uploaded = options.config.dry_run ? new Set<string>() : await loadUploadedTurnIds(rolloutFile);
  const completedTurns: UploadedTurn[] = [];

  for (const turn of turns) {
    if (turn.completed && turn.turnId && uploaded.has(turn.turnId)) {
      continue; // already uploaded in a previous hook invocation
    }

    await emitTurn(turn, sessionMeta, {
      config: options.config,
      rolloutFile,
    });

    // Only completed turns are eligible for sidecar state. The caller writes
    // the sidecar after exporter shutdown succeeds, so failed exports are
    // retried on the next hook invocation instead of being marked uploaded.
    if (options.config.dry_run && turn.turnId) {
      debugLog(`dry-run emitted turn ${turn.turnId}; sidecar state not updated`);
    } else if (turn.completed && turn.turnId) {
      uploaded.add(turn.turnId);
      completedTurns.push({ rolloutFile, turnId: turn.turnId });
    } else if (turn.turnId) {
      debugLog(
        `uploaded in-progress turn ${turn.turnId}; waiting for completion before sidecar mark`,
      );
    }
  }

  return completedTurns;
}

export async function markUploadedTurns(turns: UploadedTurn[]): Promise<void> {
  for (const turn of turns) {
    await markTurnUploaded(turn.rolloutFile, turn.turnId);
  }
}
