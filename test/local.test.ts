import { describe, expect, it, vi } from "vitest";
import { localProvider } from "../src/providers/local.js";
import { CodexCliProvider } from "../src/providers/codexCli.js";
import { connect, debaterJson, textOf, verdictJson } from "./helpers.js";

const req = { instructions: "rules", input: "draft" };
const config = { GPT_MODEL: "test-model", OPENAI_API_KEY: "openai-only" };
const chat = (content: string) => Response.json({ choices: [{ message: { content } }] });

describe("stdio providers", () => {
  it("defaults to Codex even with API keys present", () => {
    expect(localProvider(config)).toBeInstanceOf(CodexCliProvider);
  });

  it.each([
    { GPT_PROVIDER: "typo" },
    { GPT_PROVIDER: "anthropic", GPT_MODEL: "test" },
    { GPT_PROVIDER: "gemini", GEMINI_API_KEY: "test" },
    { GPT_PROVIDER: "ollama", GPT_MODEL: "test", GPT_TIMEOUT_MS: "-1" },
    { GPT_PROVIDER: "compatible", GPT_MODEL: "test", GPT_BASE_URL: "http://example.org/v1" },
    { GPT_PROVIDER: "compatible", GPT_MODEL: "test", GPT_BASE_URL: "https://key@example.org" },
  ])("rejects invalid configuration for $GPT_PROVIDER", (env) => {
    expect(() => localProvider(env)).toThrow();
  });

  it("uses OpenAI Responses locally", async () => {
    const post = vi.fn(async () => Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] }));
    expect(await localProvider({ ...config, GPT_PROVIDER: "openai" }, post).complete(req)).toBe("ok");
    expect(post).toHaveBeenCalledWith("https://api.openai.com/v1/responses", expect.anything());
  });

  it("separates Anthropic system instructions and ignores thinking blocks", async () => {
    const post = vi.fn(async () => Response.json({ content: [
      { type: "thinking", text: "hidden" }, { type: "text", text: "answer" },
    ] }));
    const provider = localProvider({ ...config, GPT_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "test" }, post);
    expect(await provider.complete(req)).toBe("answer");
    expect(post).toHaveBeenCalledWith("https://api.anthropic.com/v1/messages", expect.objectContaining({
      headers: expect.objectContaining({ "x-api-key": "test", "anthropic-version": "2023-06-01" }),
      body: JSON.stringify({ model: "test-model", system: "rules", messages: [{ role: "user", content: "draft" }], max_tokens: 8192 }),
    }));
  });

  it.each([
    ["gemini", "GEMINI_API_KEY", "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"],
    ["openrouter", "OPENROUTER_API_KEY", "https://openrouter.ai/api/v1/chat/completions"],
    ["ollama", "", "http://127.0.0.1:11434/v1/chat/completions"],
    ["compatible", "GPT_API_KEY", "https://custom.example/v1/chat/completions"],
  ])("routes %s only to its configured endpoint", async (id, key, url) => {
    const post = vi.fn(async (_url: string, _init: RequestInit) => chat("answer"));
    const provider = localProvider({
      ...config, GPT_PROVIDER: id, GPT_BASE_URL: "https://custom.example/v1/", [key]: "test",
    }, post as typeof fetch);
    expect(await provider.complete(req)).toBe("answer");
    const [target, init] = post.mock.calls[0]!;
    expect(target).toBe(url);
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("authorization")).toBe(key ? "Bearer test" : null);
    expect(JSON.parse(String(init.body))).toEqual({
      model: "test-model", messages: [{ role: "system", content: "rules" }, { role: "user", content: "draft" }],
    });
  });

  it("keeps upstream errors private and respects cancellation", async () => {
    const post = vi.fn(async () => new Response("sensitive draft", { status: 401 }));
    const provider = localProvider({ ...config, GPT_PROVIDER: "ollama" }, post);
    await expect(provider.complete(req)).rejects.toMatchObject({ code: "not_logged_in", message: expect.not.stringContaining("sensitive") });
    await expect(provider.complete(req, { signal: AbortSignal.abort() })).rejects.toMatchObject({ code: "cancelled" });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("uses the selected peer across all five MCP tools while retaining legacy fields", async () => {
    const replies = [
      '{"summary":"ok","issues":[]}', debaterJson("opening"), debaterJson("reply"), verdictJson(),
      "my answer", '{"merged_answer":"combined","agreements":[],"conflicts":[],"only_in_a":[],"only_in_b":[]}',
    ];
    const provider = localProvider({ ...config, GPT_PROVIDER: "gemini", GEMINI_API_KEY: "test" }, async () => chat(replies.shift()!));
    const client = await connect({ provider, random: () => 0.9 });
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = await client.callTool({ name, arguments: args });
      expect(r.isError).toBeFalsy();
      expect(textOf(r)).toContain('source="gemini"');
      expect(textOf(r)).not.toContain("GPT");
      return r;
    };
    expect((await client.listTools()).tools.find(t => t.name === "gpt_critique")?.title).toBe("Critique with Gemini");
    await call("gpt_critique", { draft: "test" });
    const opening = await call("debate_open", { question: "q", claude_position: "p", rounds: 1 });
    const debate_id = opening.structuredContent?.debate_id;
    await call("debate_turn", { debate_id, rebuttal: "argument" });
    const verdict = await call("debate_verdict", { debate_id });
    expect(verdict.structuredContent?.stronger_side).toBe("gpt");
    expect(textOf(verdict)).toContain("Stronger case overall: Gemini");
    const merge = await call("synthesize", { question: "q", claude_answer: "a" });
    expect(textOf(merge)).toContain("Answer A = Gemini");
    await client.close();
  });
});
