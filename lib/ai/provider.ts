import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { gateway, wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware } from "ai";
import { DIRECT_MODELS } from "./models";

// Calls go straight to the Gemini API first, paid by the Google Cloud credits on
// the key's billing account. The Vercel AI Gateway (free tier, $5 budget) is the
// fallback, so a spent credit, a spend cap, a bad key or an outage only means
// the call is answered by the gateway instead.

// The v4 model interface, as middleware sees it (wrapLanguageModel also takes older versions).
type ModelObject = Parameters<NonNullable<LanguageModelMiddleware["wrapGenerate"]>>[0]["model"];

function errorTag(err: unknown): string {
  const name = err instanceof Error ? err.name : "unknown";
  const status = (err as { statusCode?: number }).statusCode;
  return status ? `${name}:${status}` : name;
}

/**
 * Calls `primary`; if it throws, sends the same request to `backup`. A call the
 * caller already aborted (a timeout) isn't sent again: its time is up. Only
 * failures before the answer starts are covered, which is where quota, billing
 * and key errors happen.
 */
export function withFallback(primary: ModelObject, backup: ModelObject): ModelObject {
  // Error name and status only; messages can echo request content.
  const logFallback = (err: unknown) =>
    console.info(`ai fallback from=${primary.modelId} err=${errorTag(err)}`);

  const middleware: LanguageModelMiddleware = {
    specificationVersion: "v4",
    wrapGenerate: async ({ doGenerate, params }) => {
      try {
        return await doGenerate();
      } catch (err) {
        if (params.abortSignal?.aborted) throw err;
        logFallback(err);
        return backup.doGenerate(params);
      }
    },
    wrapStream: async ({ doStream, params }) => {
      try {
        return await doStream();
      } catch (err) {
        if (params.abortSignal?.aborted) throw err;
        logFallback(err);
        return backup.doStream(params);
      }
    },
  };
  return wrapLanguageModel({ model: primary, middleware });
}

type KeyEnv = Record<string, string | undefined>;

/**
 * The model to call for a gateway model id: Gemini direct with the gateway as
 * fallback when a key is set and the model has a direct stand-in, otherwise the
 * gateway id unchanged (exactly the old behaviour).
 */
export function resolveModel(gatewayId: string, env: KeyEnv = process.env): LanguageModel {
  const direct = DIRECT_MODELS[gatewayId];
  const apiKey = env.GOOGLE_GENERATIVE_AI_API_KEY;
  if (!direct || !apiKey) return gatewayId;
  const google = createGoogleGenerativeAI({ apiKey });
  return withFallback(google(direct), gateway(gatewayId));
}

/** Whether the credentials an eval model needs are set. */
export function evalReady(value: string, env: KeyEnv = process.env): boolean {
  if (value.startsWith("direct:")) return Boolean(env.GOOGLE_GENERATIVE_AI_API_KEY);
  return Boolean(env.AI_GATEWAY_API_KEY || env.VERCEL_OIDC_TOKEN);
}

/**
 * The model an eval measures. `direct:<id>` calls that Gemini model with no
 * fallback; anything else is a gateway id. Evals measure one model at a time.
 */
export function evalModel(value: string): LanguageModel {
  if (!value.startsWith("direct:")) return value;
  return createGoogleGenerativeAI()(value.slice("direct:".length));
}
