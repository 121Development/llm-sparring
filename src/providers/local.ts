import { GptError, type GptProvider, type GptRequest } from "../core/provider.js";
import { ApiKeyProvider } from "./apiKey.js";
import { CodexCliProvider } from "./codexCli.js";

const endpoints = {
  anthropic: { name: "Claude", url: "https://api.anthropic.com/v1/messages", key: "ANTHROPIC_API_KEY" },
  gemini: { name: "Gemini", url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", key: "GEMINI_API_KEY" },
  openrouter: { name: "OpenRouter", url: "https://openrouter.ai/api/v1/chat/completions", key: "OPENROUTER_API_KEY" },
  ollama: { name: "Ollama", url: "http://127.0.0.1:11434/v1/chat/completions", key: undefined },
  compatible: { name: "External model", url: "", key: "GPT_API_KEY" },
} as const;

type Endpoint = keyof typeof endpoints;

function customUrl(base?: string): string {
  let url: URL;
  try {
    url = new URL(base ?? "");
  } catch {
    throw new Error("Set GPT_BASE_URL to the API base URL including its version path.");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!(url.protocol === "https:" || (local && url.protocol === "http:")) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error("GPT_BASE_URL requires HTTPS (or loopback HTTP) without credentials, query or fragment.");
  }
  return url.href.replace(/\/+$/, "") + "/chat/completions";
}

export function localProvider(env: NodeJS.ProcessEnv, fetchFn = fetch): GptProvider {
  const id = env.GPT_PROVIDER || "codex";
  const model = env.GPT_MODEL?.trim();
  const reasoningEffort = env.GPT_REASONING_EFFORT || undefined;
  const timeoutMs = Number((id === "codex" ? env.CODEX_TIMEOUT_MS : env.GPT_TIMEOUT_MS) || 180_000);
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new Error("Provider timeout must be a positive integer up to 2147483647 ms.");
  }
  if (id === "codex") return new CodexCliProvider({ bin: env.CODEX_BIN || undefined, model: model || undefined, reasoningEffort, timeoutMs });
  if (id !== "openai" && !Object.hasOwn(endpoints, id)) throw new Error("Unknown GPT_PROVIDER. Check the local provider list.");
  if (!model) throw new Error("GPT_MODEL is required for API providers.");
  if (id === "openai") {
    return new ApiKeyProvider({ apiKey: env.OPENAI_API_KEY || "", model, reasoningEffort, timeoutMs, fetch: fetchFn });
  }
  const endpoint = endpoints[id as Endpoint];
  const url = id === "compatible" ? customUrl(env.GPT_BASE_URL) : endpoint.url;
  const key = endpoint.key && env[endpoint.key]?.trim();
  if (endpoint.key && !key && id !== "compatible") throw new Error(`${endpoint.key} is required.`);
  const anthropic = id === "anthropic";
  return {
    modelLabel: model,
    identity: { name: endpoint.name, source: id },
    async complete(req: GptRequest, { signal } = {}) {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      const user = { role: "user", content: req.input };
      if (anthropic) {
        headers["x-api-key"] = key!;
        headers["anthropic-version"] = "2023-06-01";
      } else if (key) headers.Authorization = `Bearer ${key}`;
      const body = anthropic
        ? { model, system: req.instructions, messages: [user], max_tokens: 8192 }
        : { model, messages: [{ role: "system", content: req.instructions }, user] };
      const deadline = AbortSignal.timeout(timeoutMs);
      try {
        signal?.throwIfAborted();
        const response = await fetchFn(url, {
          method: "POST", headers, body: JSON.stringify(body), redirect: "error",
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        });
        // Provider error bodies can echo user text and credentials.
        if (!response.ok) {
          const status = response.status;
          const code = status === 401 || status === 403 ? "not_logged_in"
            : status === 429 || status === 402 ? "plan_limit"
            : status === 404 ? "model_unsupported" : "upstream";
          throw new GptError(code, `${endpoint.name} request failed (HTTP ${status}). Check the model, endpoint and credentials.`);
        }
        const data = await response.json();
        const choice = data?.choices?.[0];
        if (anthropic ? data?.stop_reason === "max_tokens" : choice?.finish_reason === "length") {
          throw new GptError("empty_response", "The model reached its output limit. Try a shorter request.");
        }
        const text = anthropic
          ? (Array.isArray(data?.content) ? data.content : [])
              .filter((part: { type?: string }) => part?.type === "text")
              .map((part: { text?: string }) => typeof part.text === "string" ? part.text : "").join("\n")
          : choice?.message?.content;
        if (typeof text !== "string" || !text.trim()) throw new GptError("empty_response", "The model returned no text.");
        return text.trim();
      } catch (error) {
        if (signal?.aborted) throw new GptError("cancelled", "The request was cancelled.");
        if (deadline.aborted) throw new GptError("timeout", "The model did not respond within GPT_TIMEOUT_MS.");
        if (error instanceof GptError) throw error;
        throw new GptError("upstream", `Could not fetch a valid response from ${endpoint.name}.`);
      }
    },
  };
}
