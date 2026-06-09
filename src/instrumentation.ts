import { DiagLogLevel, register } from "@arizeai/phoenix-otel";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { ConsoleSpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";

import type { Config } from "./config.js";

export type Instrumentation = {
  /** Flush buffered spans and tear down the tracer provider. */
  shutdown: () => Promise<void>;
};

/**
 * Configure an isolated OpenTelemetry provider wired to Phoenix.
 *
 * The normal path uses `@arizeai/phoenix-otel` so endpoint and API-key behavior
 * matches Phoenix documentation. Dry-run mode swaps in a console exporter for
 * local validation before the hook is installed or trusted.
 */
export function setupInstrumentation(config: Config): Instrumentation {
  if (config.dry_run) {
    const provider = new NodeTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(new ConsoleSpanExporter())],
    });
    provider.register();
    return {
      shutdown: async () => {
        await provider.shutdown();
      },
    };
  }

  const provider = register({
    projectName: config.project_name,
    ...(config.collector_endpoint ? { url: config.collector_endpoint } : {}),
    ...(config.api_key ? { apiKey: config.api_key } : {}),
    ...(config.headers ? { headers: config.headers } : {}),
    batch: config.batch,
    ...(config.debug ? { diagLogLevel: DiagLogLevel.DEBUG } : {}),
  });

  return {
    shutdown: async () => {
      await provider.shutdown();
    },
  };
}
