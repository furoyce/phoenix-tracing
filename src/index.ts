import { getConfig } from "./config.js";
import { setupInstrumentation } from "./instrumentation.js";
import { convertRollout, markUploadedTurns, type UploadedTurn } from "./trace.js";
import type { HookInput } from "./types.js";
import { debugLog, readStdin, setDebug } from "./utils.js";

let failOnError = process.env.PHOENIX_CODEX_FAIL_ON_ERROR === "true";

/**
 * Entry point for the Codex `Stop` hook.
 *
 * Codex pipes a JSON payload to stdin after every turn. We resolve config,
 * bail out unless tracing is explicitly enabled, then convert the rollout
 * transcript into Phoenix/OpenTelemetry traces.
 *
 * The hook fails open: any error is logged (in debug mode) and swallowed so a
 * tracing problem never blocks the Codex session. Set
 * `PHOENIX_CODEX_FAIL_ON_ERROR=true` while testing if you want Codex to report
 * hook failures instead.
 */
export async function runHook(): Promise<void> {
  let hookInput: HookInput;
  try {
    hookInput = await readStdin<HookInput>();
  } catch (error) {
    // No usable payload — nothing we can do.
    return;
  }

  const config = await getConfig();
  setDebug(config.debug);
  failOnError = config.fail_on_error;

  if (!config.enabled) {
    debugLog("tracing disabled (set TRACE_TO_PHOENIX=true to enable)");
    return;
  }
  if (!hookInput.transcript_path) {
    debugLog("hook payload missing transcript_path; skipping");
    return;
  }

  const instrumentation = setupInstrumentation(config);
  let uploadedTurns: UploadedTurn[] = [];
  try {
    uploadedTurns = await convertRollout(hookInput.transcript_path, { config });
  } catch (error) {
    debugLog("failed to convert rollout:", error);
    if (config.fail_on_error) throw error;
  } finally {
    try {
      await instrumentation.shutdown();
      await markUploadedTurns(uploadedTurns);
    } catch (error) {
      debugLog("error during flush/shutdown:", error);
      if (config.fail_on_error) throw error;
    }
  }
}

runHook().catch((error) => {
  // Last-resort guard: fail open unless explicitly requested for testing.
  if (process.env.PHOENIX_CODEX_DEBUG === "true") {
    // eslint-disable-next-line no-console
    console.error("[phoenix-codex] fatal:", error);
  }
  if (failOnError) {
    process.exitCode = 1;
  }
});
