import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { getConfig } from "../src/config.js";

const tmpDirs: string[] = [];

function makeTmpHome(file?: { rel: string; contents: unknown }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phoenix-codex-"));
  tmpDirs.push(dir);
  if (file) {
    const full = path.join(dir, file.rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, JSON.stringify(file.contents));
  }
  return dir;
}

function makeTmpHomeText(file: { rel: string; contents: string }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phoenix-codex-"));
  tmpDirs.push(dir);
  const full = path.join(dir, file.rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, file.contents);
  return dir;
}

function makeJwt(payload: unknown): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode(payload)}.`;
}

afterEach(() => {
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

const emptyHome = () => makeTmpHome();

describe("getConfig", () => {
  it("defaults to disabled with the codex Phoenix project", async () => {
    const config = await getConfig({ home: emptyHome(), cwd: emptyHome(), env: {} });
    expect(config.enabled).toBe(false);
    expect(config.project_name).toBe("codex");
    expect(config.collector_endpoint).toBeUndefined();
    expect(config.max_chars).toBe(20_000);
    expect(config.batch).toBe(true);
    expect(config.dry_run).toBe(false);
    expect(config.fail_on_error).toBe(false);
  });

  it("reads endpoint and enable flag from environment variables", async () => {
    const config = await getConfig({
      home: emptyHome(),
      cwd: emptyHome(),
      env: {
        TRACE_TO_PHOENIX: "true",
        PHOENIX_PROJECT_NAME: "codex-env",
        PHOENIX_COLLECTOR_ENDPOINT: "http://localhost:6006",
        PHOENIX_API_KEY: "phoenix-key",
      },
    });
    expect(config.enabled).toBe(true);
    expect(config.project_name).toBe("codex-env");
    expect(config.collector_endpoint).toBe("http://localhost:6006");
    expect(config.api_key).toBe("phoenix-key");
  });

  it("loads PHOENIX variables from ~/.env as environment input", async () => {
    const home = makeTmpHomeText({
      rel: ".env",
      contents: [
        "PHOENIX_COLLECTOR_ENDPOINT=https://phoenix.example.com",
        "PHOENIX_API_KEY='from-dotenv'",
        'PHOENIX_PROJECT_NAME="codex-dotenv"',
      ].join("\n"),
    });

    const config = await getConfig({
      home,
      cwd: emptyHome(),
      env: { TRACE_TO_PHOENIX: "true" },
    });

    expect(config.enabled).toBe(true);
    expect(config.project_name).toBe("codex-dotenv");
    expect(config.collector_endpoint).toBe("https://phoenix.example.com");
    expect(config.api_key).toBe("from-dotenv");
  });

  it("lets shell env override ~/.env and lets ~/.env override phoenix.json", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "phoenix-codex-"));
    tmpDirs.push(home);
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".codex", "phoenix.json"),
      JSON.stringify({ collector_endpoint: "http://config", project_name: "config" }),
    );
    fs.writeFileSync(
      path.join(home, ".env"),
      "PHOENIX_COLLECTOR_ENDPOINT=http://dotenv\nPHOENIX_PROJECT_NAME=dotenv\n",
    );

    const config = await getConfig({
      home,
      cwd: emptyHome(),
      env: { PHOENIX_PROJECT_NAME: "shell" },
    });

    expect(config.collector_endpoint).toBe("http://dotenv");
    expect(config.project_name).toBe("shell");
  });

  it("prefers PHOENIX_CODEX_* over standard PHOENIX_* variables", async () => {
    const config = await getConfig({
      home: emptyHome(),
      cwd: emptyHome(),
      env: {
        TRACE_TO_PHOENIX: "1",
        PHOENIX_PROJECT_NAME: "standard",
        PHOENIX_CODEX_PROJECT_NAME: "codex",
        PHOENIX_API_KEY: "standard-key",
        PHOENIX_CODEX_API_KEY: "codex-key",
      },
    });
    expect(config.project_name).toBe("codex");
    expect(config.api_key).toBe("codex-key");
  });

  it("uses the Codex auth email as the default user id when available", async () => {
    const home = makeTmpHome({
      rel: ".codex/auth.json",
      contents: {
        tokens: {
          id_token: makeJwt({ email: "  user@example.com  " }),
        },
      },
    });

    const config = await getConfig({ home, cwd: emptyHome(), env: {} });

    expect(config.user_id).toBe("user@example.com");
  });

  it("reads the Codex auth email from CODEX_HOME when set", async () => {
    const codexHome = makeTmpHome({
      rel: "auth.json",
      contents: {
        tokens: {
          id_token: makeJwt({ email: "codex-home@example.com" }),
        },
      },
    });

    const config = await getConfig({
      home: emptyHome(),
      cwd: emptyHome(),
      env: { CODEX_HOME: codexHome },
    });

    expect(config.user_id).toBe("codex-home@example.com");
  });

  it("ignores missing or malformed Codex auth email claims", async () => {
    const home = makeTmpHome({
      rel: ".codex/auth.json",
      contents: {
        tokens: {
          id_token: makeJwt({ name: "Codex User" }),
        },
      },
    });

    const config = await getConfig({ home, cwd: emptyHome(), env: {} });

    expect(config.user_id).toBeUndefined();
  });

  it("keeps explicit user id config ahead of the Codex auth email", async () => {
    const home = makeTmpHome({
      rel: ".codex/auth.json",
      contents: {
        tokens: {
          id_token: makeJwt({ email: "codex@example.com" }),
        },
      },
    });

    const config = await getConfig({
      home,
      cwd: emptyHome(),
      env: { PHOENIX_CODEX_USER_ID: "configured-user" },
    });

    expect(config.user_id).toBe("configured-user");
  });

  it("parses tags, metadata, and client headers", async () => {
    const config = await getConfig({
      home: emptyHome(),
      cwd: emptyHome(),
      env: {
        TRACE_TO_PHOENIX: "yes",
        PHOENIX_CODEX_TAGS: '["a","b"]',
        PHOENIX_CODEX_METADATA: '{"team":"infra","n":5}',
        PHOENIX_CLIENT_HEADERS: "x-team=observability,x-env=dev",
      },
    });
    expect(config.tags).toEqual(["a", "b"]);
    expect(config.metadata).toEqual({ team: "infra", n: "5" });
    expect(config.headers).toEqual({ "x-team": "observability", "x-env": "dev" });
  });

  it("layers global config, local config, then env (highest precedence)", async () => {
    const home = makeTmpHome({
      rel: ".codex/phoenix.json",
      contents: { enabled: true, project_name: "global", collector_endpoint: "http://global" },
    });
    const cwd = makeTmpHome({
      rel: ".codex/phoenix.json",
      contents: { project_name: "local" },
    });

    const config = await getConfig({
      home,
      cwd,
      env: { PHOENIX_COLLECTOR_ENDPOINT: "http://env" },
    });

    expect(config.enabled).toBe(true); // from global
    expect(config.project_name).toBe("local"); // local overrides global
    expect(config.collector_endpoint).toBe("http://env"); // env overrides both
  });

  it("ignores malformed JSON config files", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "phoenix-codex-"));
    tmpDirs.push(home);
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(home, ".codex", "phoenix.json"), "{ not json ");

    const config = await getConfig({ home, cwd: emptyHome(), env: {} });
    expect(config.enabled).toBe(false);
  });

  it("parses boolean switches from config and environment", async () => {
    const home = makeTmpHome({
      rel: ".codex/phoenix.json",
      contents: { fail_on_error: "true", batch: "false" },
    });

    const fromFile = await getConfig({ home, cwd: emptyHome(), env: {} });
    expect(fromFile.fail_on_error).toBe(true);
    expect(fromFile.batch).toBe(false);

    const fromEnv = await getConfig({
      home,
      cwd: emptyHome(),
      env: {
        PHOENIX_CODEX_FAIL_ON_ERROR: "false",
        PHOENIX_CODEX_DRY_RUN: "true",
      },
    });
    expect(fromEnv.fail_on_error).toBe(false);
    expect(fromEnv.dry_run).toBe(true);
  });
});
