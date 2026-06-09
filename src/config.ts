import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { z } from "zod";

/**
 * Resolved tracer configuration.
 *
 * Resolution order (lowest -> highest precedence):
 *   defaults -> ~/.codex/phoenix.json -> <cwd>/.codex/phoenix.json -> env
 *
 * For Codex-specific values, PHOENIX_CODEX_* takes precedence over the matching
 * standard PHOENIX_* value. This lets Codex use a different project or endpoint
 * without disturbing other Phoenix-instrumented applications on the machine.
 */
export const ConfigSchema = z.object({
  // TRACE_TO_PHOENIX | PHOENIX_CODEX_ENABLED
  enabled: z.boolean(),
  // PHOENIX_CODEX_PROJECT_NAME | PHOENIX_PROJECT_NAME
  project_name: z.string(),
  // PHOENIX_CODEX_COLLECTOR_ENDPOINT | PHOENIX_COLLECTOR_ENDPOINT
  collector_endpoint: z.string().optional(),
  // PHOENIX_CODEX_API_KEY | PHOENIX_API_KEY
  api_key: z.string().optional(),
  // PHOENIX_CODEX_CLIENT_HEADERS | PHOENIX_CLIENT_HEADERS
  headers: z.record(z.string(), z.string()).optional(),
  // PHOENIX_CODEX_USER_ID
  user_id: z.string().optional(),
  // PHOENIX_CODEX_TAGS (JSON array or comma-separated list)
  tags: z.array(z.string()).optional(),
  // PHOENIX_CODEX_METADATA (JSON object; values coerced to strings)
  metadata: z.record(z.string(), z.string()).optional(),
  // PHOENIX_CODEX_MAX_CHARS - truncate large inputs/outputs
  max_chars: z.number().int().positive(),
  // PHOENIX_CODEX_BATCH
  batch: z.boolean(),
  // PHOENIX_CODEX_DRY_RUN - use a console exporter instead of Phoenix
  dry_run: z.boolean(),
  // PHOENIX_CODEX_DEBUG
  debug: z.boolean(),
  // PHOENIX_CODEX_FAIL_ON_ERROR
  fail_on_error: z.boolean(),
});

export type Config = z.infer<typeof ConfigSchema>;

const PartialConfigSchema = ConfigSchema.partial();

const DEFAULTS: Pick<
  Config,
  "enabled" | "project_name" | "max_chars" | "batch" | "dry_run" | "debug" | "fail_on_error"
> = {
  enabled: false,
  project_name: "codex",
  max_chars: 20_000,
  batch: true,
  dry_run: false,
  debug: false,
  fail_on_error: false,
};

const CodexAuthSchema = z
  .object({
    tokens: z
      .object({
        id_token: z.string().optional(),
      })
      .optional(),
  })
  .passthrough();

function parseBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return undefined;
}

function parseTags(value: unknown): string[] | undefined {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  const trimmed = value.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      // fall through to comma-separated parsing
    }
  }
  return trimmed
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
}

function parseStringMap(value: unknown): Record<string, string> | undefined {
  let obj: unknown = value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return undefined;
    if (trimmed.startsWith("{")) {
      try {
        obj = JSON.parse(trimmed);
      } catch {
        return undefined;
      }
    } else {
      const pairs = trimmed
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
      const out: Record<string, string> = {};
      for (const pair of pairs) {
        const idx = pair.indexOf("=");
        if (idx <= 0) return undefined;
        out[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
      }
      return Object.keys(out).length > 0 ? out : undefined;
    }
  }
  if (obj == null || typeof obj !== "object" || Array.isArray(obj)) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    out[k] = typeof v === "string" ? v : JSON.stringify(v);
  }
  return out;
}

function parseInteger(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return undefined;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function stripUndefined<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function parseDotenvValue(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length < 2) return trimmed;
  const quote = trimmed[0];
  if ((quote !== '"' && quote !== "'") || trimmed.at(-1) !== quote) return trimmed;
  const body = trimmed.slice(1, -1);
  if (quote === "'") return body;
  return body.replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\t/g, "\t").replace(/\\"/g, '"');
}

async function readDotenvFile(file: string): Promise<Record<string, string>> {
  try {
    const raw = await fs.readFile(file, "utf-8");
    const out: Record<string, string> = {};
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const withoutExport = trimmed.startsWith("export ") ? trimmed.slice(7).trimStart() : trimmed;
      const idx = withoutExport.indexOf("=");
      if (idx <= 0) continue;
      const key = withoutExport.slice(0, idx).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      out[key] = parseDotenvValue(withoutExport.slice(idx + 1));
    }
    return out;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    return {};
  }
}

async function readConfigFile(file: string): Promise<Partial<Config> | undefined> {
  try {
    const raw = JSON.parse(await fs.readFile(file, "utf-8")) as Record<string, unknown>;
    const headers = raw.headers ?? raw.client_headers;
    return PartialConfigSchema.parse(
      stripUndefined({
        ...raw,
        headers: headers != null ? parseStringMap(headers) : undefined,
        enabled: raw.enabled != null ? parseBoolean(raw.enabled) : undefined,
        tags: raw.tags != null ? parseTags(raw.tags) : undefined,
        metadata: raw.metadata != null ? parseStringMap(raw.metadata) : undefined,
        max_chars: raw.max_chars != null ? parseInteger(raw.max_chars) : undefined,
        batch: raw.batch != null ? parseBoolean(raw.batch) : undefined,
        dry_run: raw.dry_run != null ? parseBoolean(raw.dry_run) : undefined,
        debug: raw.debug != null ? parseBoolean(raw.debug) : undefined,
        fail_on_error: raw.fail_on_error != null ? parseBoolean(raw.fail_on_error) : undefined,
      }),
    );
  } catch {
    return undefined;
  }
}

function readJwtPayload(token: string): Record<string, unknown> | undefined {
  const payload = token.split(".")[1];
  if (!payload) return undefined;

  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf-8")) as unknown;
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

async function readCodexUserEmail(authFile: string): Promise<string | undefined> {
  try {
    const raw = JSON.parse(await fs.readFile(authFile, "utf-8")) as unknown;
    const auth = CodexAuthSchema.parse(raw);
    const token = auth.tokens?.id_token;
    if (!token) return undefined;

    const email = readJwtPayload(token)?.email;
    if (typeof email !== "string") return undefined;

    const trimmed = email.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

function getPhoenixVar(
  suffix: string,
  env: Record<string, string | undefined>,
): string | undefined {
  return env[`PHOENIX_CODEX_${suffix}`] ?? env[`PHOENIX_${suffix}`];
}

function readEnvConfig(env: Record<string, string | undefined>): Partial<Config> {
  return PartialConfigSchema.parse(
    stripUndefined({
      enabled: parseBoolean(env.TRACE_TO_PHOENIX ?? env.PHOENIX_CODEX_ENABLED),
      project_name: getPhoenixVar("PROJECT_NAME", env),
      collector_endpoint: getPhoenixVar("COLLECTOR_ENDPOINT", env),
      api_key: getPhoenixVar("API_KEY", env),
      headers: parseStringMap(
        env.PHOENIX_CODEX_CLIENT_HEADERS ?? env.PHOENIX_CLIENT_HEADERS,
      ),
      user_id: env.PHOENIX_CODEX_USER_ID,
      tags: parseTags(env.PHOENIX_CODEX_TAGS),
      metadata: parseStringMap(env.PHOENIX_CODEX_METADATA),
      max_chars: parseInteger(env.PHOENIX_CODEX_MAX_CHARS),
      batch: parseBoolean(env.PHOENIX_CODEX_BATCH),
      dry_run: parseBoolean(env.PHOENIX_CODEX_DRY_RUN),
      debug: parseBoolean(env.PHOENIX_CODEX_DEBUG),
      fail_on_error: parseBoolean(env.PHOENIX_CODEX_FAIL_ON_ERROR),
    }),
  );
}

const getHomeDir = () => process.env.HOME ?? os.homedir();

function getCodexAuthFile(home: string, env: Record<string, string | undefined>): string {
  const codexHome = env.CODEX_HOME?.trim();
  return codexHome ? path.join(codexHome, "auth.json") : path.join(home, ".codex", "auth.json");
}

export async function getConfig(options?: {
  home?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
}): Promise<Config> {
  const home = options?.home ?? getHomeDir();
  const cwd = options?.cwd ?? process.cwd();
  const rawEnv = options?.env ?? process.env;

  const [dotenvEnv, globalConfig, localConfig] = await Promise.all([
    readDotenvFile(path.join(home, ".env")),
    readConfigFile(path.join(home, ".codex", "phoenix.json")),
    readConfigFile(path.join(cwd, ".codex", "phoenix.json")),
  ]);
  const env = { ...dotenvEnv, ...rawEnv };
  const envConfig = readEnvConfig(env);
  const merged = ConfigSchema.parse({
    ...DEFAULTS,
    ...globalConfig,
    ...localConfig,
    ...envConfig,
  });

  if (merged.user_id) return merged;

  const codexUserId = await readCodexUserEmail(getCodexAuthFile(home, env));
  return ConfigSchema.parse({
    ...merged,
    ...(codexUserId ? { user_id: codexUserId } : {}),
  });
}
