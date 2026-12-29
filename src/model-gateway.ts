import type { JsonObject } from 'craft-common-store-local';
import type { CraftModelConfig } from "./settings.ts";
export type { ModelPricing } from "./settings.ts";
import { redactionPort } from "./redaction-port.ts";
import { sanitizeModelEgressRequest } from "./model-egress-security.ts";
import { setTimeout as delay } from "node:timers/promises";
import {
  buildChatRequest as buildSharedChatRequest,
  parseChatResponse,
  defineProvider,
  credentialStatus,
  selectModel,
  priceModelUsage,
  publicProvider,
  MODEL_PROVIDER_CATALOG,
  type ChatMessage,
  type ChatRequest,
  type ChatToolDefinition,
  type ContextCacheSpec,
  type ModelProviderSpec,
  type ModelTransport,
} from 'craft-common-base/model-compat';

/**
 * The model gateway.
 *
 * The wire contract, provider declarations and request/response renderers are
 * shared with the Craft runtime through `craft-common-base/model-compat`; this
 * module adds only the evaluator-specific settings view.
 *
 * Models are user-configured (stored in settings.json). Each model has a
 * protocol (openai-compatible or anthropic), a base URL, a model name, and the
 * name of the environment variable that holds the API key. Keys are never
 * stored in settings — only the env-var name is.
 */

export type { ModelProtocol, ModelTier, ModelProviderSpec, ContextCacheSpec, ChatMessage, ChatToolCall, ChatToolDefinition, ChatRequest, ChatResult, ContextCacheLayout, ModelTransport, AttestationMode } from 'craft-common-base/model-compat';
export { defineProvider, credentialStatus, selectModel, priceModelUsage, publicProvider, parseChatResponse };
export { MODEL_PROVIDER_CATALOG as PROVIDER_CATALOG };

const NO_CONTEXT_CACHE: ContextCacheSpec = { mode: "none", requires_exact_prefix: false, usage_fields: "none" };

/**
 * A provider's cache is a provider-side optimisation, not a second Craft
 * store.  The only portable control Craft has is keeping a reusable prefix
 * byte-for-byte stable and recording what the provider actually reported.
 */
function cacheSpec(provider: string, baseUrl: string, value: unknown): ContextCacheSpec {
  if (value === undefined) return provider === "deepseek" || new URL(baseUrl).hostname === "api.deepseek.com"
    ? { mode: "automatic_prefix", requires_exact_prefix: true, usage_fields: "deepseek" } : NO_CONTEXT_CACHE;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("context_cache must be an object");
  const input = value as JsonObject;
  const mode = String(input.mode);
  const usageFields = String(input.usage_fields ?? "none");
  if (mode !== "none" && mode !== "automatic_prefix") throw new Error("context_cache.mode is unsupported");
  if (usageFields !== "none" && usageFields !== "deepseek") throw new Error("context_cache.usage_fields is unsupported");
  if (typeof input.requires_exact_prefix !== "boolean") throw new Error("context_cache.requires_exact_prefix must be boolean");
  return { mode, usage_fields: usageFields, requires_exact_prefix: input.requires_exact_prefix };
}

/** Render a request with the Host-injected redaction policy applied. */
export function buildChatRequest(spec: ModelProviderSpec, options: {
  model: string; messages: ChatMessage[]; max_tokens?: number; temperature?: number;
  tools?: ChatToolDefinition[]; stream?: boolean; cache_prefix_messages?: number;
}): ChatRequest {
  return buildSharedChatRequest(spec, options, redactionPort());
}

/** Build a provider spec from a user-configured model entry. */
export function specFromConfig(model: CraftModelConfig): ModelProviderSpec {
  const chatPath = model.protocol === "anthropic" ? "/messages" : "/chat/completions";
  return {
    provider: model.id,
    label: model.name || model.id,
    protocol: model.protocol,
    base_url: model.baseUrl,
    api_key_env: model.apiKeyEnv,
    chat_path: chatPath,
    models: { standard: model.model }, cost_hint: 1,
    ...(model.pricing === undefined ? {} : { pricing: { [model.model]: model.pricing } }),
    // Only a loopback gateway may carry a literal key; normalization already
    // rejected it for any network-reachable base URL.
    ...(model.apiKey === undefined ? {} : { local_api_key: model.apiKey }),
    supports_tools: model.supportsTools, context_cache: cacheSpec(model.id, model.baseUrl, undefined),
  };
}

/** Convert an array of user models to provider specs. */
export function specsFromModels(models: CraftModelConfig[]): ModelProviderSpec[] {
  return models.map(specFromConfig);
}

/** Public, secret-free view of a model config. */
export function publicModel(model: CraftModelConfig, env: NodeJS.ProcessEnv = process.env): JsonObject {
  const value = env[model.apiKeyEnv];
  const configured = typeof value === "string" && value.length > 0;
  return { id: model.id, name: model.name, protocol: model.protocol,
    baseUrl: model.baseUrl, model: model.model, apiKeyEnv: model.apiKeyEnv,
    ...(model.pricing === undefined ? {} : { pricing: model.pricing as unknown as JsonObject }),
    configured, supportsTools: model.supportsTools, context_cache: cacheSpec(model.id, model.baseUrl, undefined) };
}

export interface FetchTransportOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxAttempts?: number;
  maxResponseBytes?: number;
}

function responseError(status: number, body: string): Error {
  const detail = body.replace(/\s+/gu, " ").trim().slice(0, 300);
  return new Error(`Model request failed with HTTP ${status}${detail ? `: ${detail}` : ""}`);
}

class ModelResponseTooLarge extends Error {}

async function readModelResponse(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return text + decoder.decode();
      size += chunk.value.byteLength;
      if (size > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new ModelResponseTooLarge(`Model response exceeded ${maxBytes} bytes`);
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * The built-in network transport. It deliberately uses the platform fetch API
 * rather than adding an SDK per provider: the config already normalizes the
 * two wire formats and this keeps the code small and cross-platform.
 */
export function createFetchTransport(options: FetchTransportOptions = {}): ModelTransport {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const maxAttempts = options.maxAttempts ?? 3;
  const maxResponseBytes = options.maxResponseBytes ?? 8 * 1024 * 1024;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 300_000) throw new Error("timeoutMs must be between 100 and 300000");
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 5) throw new Error("maxAttempts must be between 1 and 5");
  if (!Number.isInteger(maxResponseBytes) || maxResponseBytes < 1_024) throw new Error("maxResponseBytes must be at least 1024");
  return {
    complete: async (spec, request, signal) => {
      signal?.throwIfAborted();
      if (spec.host_managed_auth) throw new Error(`Model ${spec.provider} requires its Host-managed transport.`);
      const outbound = sanitizeModelEgressRequest(spec, request);
      // A loopback gateway may keep its sentinel in local settings; the
      // environment still wins so an operator can override it.
      const key = env[spec.api_key_env]?.trim() || spec.local_api_key?.trim();
      if (!key) throw new Error(`Model ${spec.provider} is not configured; set ${spec.api_key_env} before running the evaluator.`);
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (spec.protocol === "anthropic") {
        headers["x-api-key"] = key;
        headers["anthropic-version"] = "2023-06-01";
      } else {
        headers.authorization = `Bearer ${key}`;
      }
      let lastError: Error | undefined;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        signal?.throwIfAborted();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let retryable = true;
        try {
          const response = await fetchImpl(outbound.url, { method: "POST", redirect: "error", headers, body: JSON.stringify(outbound.body), signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal });
          const body = await readModelResponse(response, maxResponseBytes);
          signal?.throwIfAborted();
          if (response.ok) {
            let parsed: unknown;
            try { parsed = JSON.parse(body); } catch { throw new Error("Model response was not valid JSON"); }
            return parseChatResponse(spec, parsed);
          }
          lastError = responseError(response.status, body);
          retryable = [408, 429, 500, 502, 503, 504].includes(response.status);
          if (!retryable || attempt === maxAttempts) throw lastError;
          const retryAfter = Number(response.headers.get("retry-after") ?? "0");
          await delay(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1_000, 10_000) : attempt * 250, undefined, { signal });
        } catch (error) {
          signal?.throwIfAborted();
          if (error instanceof ModelResponseTooLarge) throw error;
          lastError = error instanceof Error ? error : new Error(String(error));
          if (!retryable || attempt === maxAttempts) throw lastError;
          if (lastError.name === "AbortError") lastError = new Error(`Model request timed out after ${timeoutMs}ms`);
          await delay(attempt * 250, undefined, { signal });
        } finally {
          clearTimeout(timer);
        }
      }
      throw lastError as Error;
    },
  };
}

/** Backward-compat alias — prefer specFromConfig. */
export function providerFromConfig(input: { protocol: import('craft-common-base/model-compat').ModelProtocol; name: string; baseUrl: string; model: string; apiKeyEnv?: string }): ModelProviderSpec {
  const normalized = input.name.trim().toLowerCase().replace(/[^a-z0-9-]+/gu, "-").replace(/^-+|-+$/gu, "") || "custom";
  return defineProvider({ provider: normalized, label: input.name.trim() || normalized, protocol: input.protocol,
    base_url: input.baseUrl, api_key_env: input.apiKeyEnv || "CRAFT_API_KEY", models: { standard: input.model }, supports_tools: true, cost_hint: 1 });
}

export const unconfiguredTransport: ModelTransport = {
  complete: async (spec) => {
    throw new Error(`No model transport is installed for ${spec.provider}; set ${spec.api_key_env} and enable the internal host before running the loop.`);
  },
};
