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
  const status = (err as { statusCode?: number } | null | undefined)?.statusCode;
  return status ? `${name}:${status}` : name;
}

/** How long the primary gets before the backup is tried, unless the caller sets it. */
const DEFAULT_PRIMARY_TIMEOUT_MS = 10_000;

/**
 * Runs one primary attempt with its own time limit on top of the caller's
 * signal. The timer stops once `run` resolves, so a stream that has started
 * keeps going under the caller's signal alone.
 */
async function attempt<T>(run: (signal: AbortSignal) => PromiseLike<T>, outer: AbortSignal | undefined, ms: number) {
  const timer = new AbortController();
  const id = setTimeout(() => timer.abort(new DOMException("primary attempt timed out", "TimeoutError")), ms);
  const signal = outer ? AbortSignal.any([outer, timer.signal]) : timer.signal;
  try {
    return await run(signal);
  } finally {
    clearTimeout(id);
  }
}

/** The gateway's generate result doesn't say which model answered, so name the
 *  backup; otherwise logs credit the primary for the gateway's answer. */
function servedBy<T extends { response?: { modelId?: string } }>(result: T, modelId: string): T {
  return { ...result, response: { ...result.response, modelId: result.response?.modelId ?? modelId } };
}

/**
 * Calls `primary`; if it throws or doesn't answer within `primaryTimeoutMs`, sends
 * the same request to `backup`. A call the caller already aborted (its own
 * timeout) isn't sent again: its time is up. For streams the limit covers only
 * the wait for the stream to start, which is where quota, billing and key
 * errors and hung connections show up.
 */
export function withFallback(
  primary: ModelObject,
  backup: ModelObject,
  { primaryTimeoutMs = DEFAULT_PRIMARY_TIMEOUT_MS }: { primaryTimeoutMs?: number } = {},
): ModelObject {
  // Error name and status only; messages can echo request content.
  const logFallback = (err: unknown) =>
    console.info(`ai fallback from=${primary.modelId} err=${errorTag(err)}`);

  const middleware: LanguageModelMiddleware = {
    specificationVersion: "v4",
    wrapGenerate: async ({ model, params }) => {
      try {
        return await attempt((abortSignal) => model.doGenerate({ ...params, abortSignal }), params.abortSignal, primaryTimeoutMs);
      } catch (err) {
        if (params.abortSignal?.aborted) throw err;
        logFallback(err);
        return servedBy(await backup.doGenerate(params), backup.modelId);
      }
    },
    wrapStream: async ({ model, params }) => {
      try {
        return await attempt((abortSignal) => model.doStream({ ...params, abortSignal }), params.abortSignal, primaryTimeoutMs);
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

type ResolveOptions = {
  /** Public features: their spend must stay under the gateway budget, which is
   *  a hard cap. The Gemini billing account only stops at its spend cap. */
  gatewayOnly?: boolean;
  /** Time Gemini gets before the gateway is tried (see withFallback). */
  primaryTimeoutMs?: number;
};

/**
 * The model to call for a gateway model id: Gemini direct with the gateway as
 * fallback when a key is set and the model has a direct stand-in, otherwise the
 * gateway id unchanged (exactly the old behaviour).
 */
export function resolveModel(
  gatewayId: string,
  env: KeyEnv = process.env,
  { gatewayOnly = false, primaryTimeoutMs }: ResolveOptions = {},
): LanguageModel {
  const direct = DIRECT_MODELS[gatewayId];
  const apiKey = env.GOOGLE_GENERATIVE_AI_API_KEY;
  if (gatewayOnly || !direct || !apiKey) return gatewayId;
  const google = createGoogleGenerativeAI({ apiKey });
  return withFallback(google(direct), gateway(gatewayId), { primaryTimeoutMs });
}

/**
 * The model an eval measures when EVAL_MODEL is unset: what production serves
 * for this gateway id. That is the Gemini stand-in whenever the key is set
 * (resolveModel), so CI with only the Gemini key measures the shipped model.
 */
export function defaultEvalModel(gatewayId: string, env: KeyEnv = process.env): string {
  const direct = DIRECT_MODELS[gatewayId];
  return direct && env.GOOGLE_GENERATIVE_AI_API_KEY ? `direct:${direct}` : gatewayId;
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
