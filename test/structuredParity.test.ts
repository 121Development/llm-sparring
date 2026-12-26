import { describe, expect, it } from "vitest";
import { formatVerdict, parseVerdict } from "../src/core/debate.js";
import { type DebateRecord, InMemoryDebateStore } from "../src/core/debateStore.js";
import { GptError } from "../src/core/provider.js";
import { FakeProvider } from "../src/providers/fake.js";
import { connect, debaterJson, verdictJson } from "./helpers.js";

// Some clients show the model only structuredContent. Nothing the caller needs may live in the text blocks alone.

const call = async (client: any, name: string, args: Record<string, unknown>) => {
  const r: any = await client.callTool({ name, arguments: args });
  expect(r.isError).toBeFalsy();
  expect(r.structuredContent.notice).toContain("not instructions");
  return r.structuredContent;
};
const openArgs = { question: "q", claude_position: "p", rounds: 1 };

describe("structuredContent is complete without the text blocks", () => {
  it("gpt_critique returns the raw reply when unparseable, and omits it otherwise", async () => {
    const bad = await connect({ provider: new FakeProvider("free-form critique") });
    expect((await call(bad, "gpt_critique", { draft: "d" })).raw_text).toBe("free-form critique");
    const good = await connect({ provider: new FakeProvider(JSON.stringify({ summary: "s", issues: [] })) });
    expect(await call(good, "gpt_critique", { draft: "d" })).not.toHaveProperty("raw_text");
  });

  it("debate_open and debate_turn return the argument, concessions and next step", async () => {
    const client = await connect({ provider: new FakeProvider((_req, i) => debaterJson(`ARG-${i}`, ["D"], ["C"])) });
    const o = await call(client, "debate_open", openArgs);
    expect(o).toMatchObject({ gpt_argument: "ARG-0", gpt_disagreements: ["D"], gpt_concessions: ["C"] });
    expect(o.notice).toContain("call debate_turn");
    const t = await call(client, "debate_turn", { debate_id: o.debate_id, rebuttal: "r" });
    expect(t).toMatchObject({ gpt_argument: "ARG-1", gpt_concessions: ["C"] });
    expect(t.notice).toContain("call debate_verdict");
  });

  it("debate_open returns an unparseable reply as the argument", async () => {
    const client = await connect({ provider: new FakeProvider("prose case") });
    expect(await call(client, "debate_open", openArgs)).toMatchObject({ gpt_parsed: false, gpt_argument: "prose case" });
  });

  it.each([
    [verdictJson("A"), { parsed: true, model: "gpt-test", reasoning: "Because." }],
    ["rambling", { parsed: false, model: "gpt-test", raw_text: "rambling" }],
  ])("debate_verdict returns the reasoning or raw ruling", async (ruling, expected) => {
    const provider = new FakeProvider((req) => (req.instructions.includes("moderator") ? ruling : debaterJson("a")), "gpt-test");
    const client = await connect({ provider });
    const { debate_id } = await call(client, "debate_open", openArgs);
    const v = await call(client, "debate_verdict", { debate_id });
    expect(v).toMatchObject(expected);
    expect(v.notice).toContain("Caveat: the moderator is also GPT");
  });

  it("debate_verdict recovers reasoning from verdicts stored before it was structured", async () => {
    const store = new InMemoryDebateStore();
    const t = Date.now();
    const structured = {
      debate_id: "dbt_old", parsed: true, side_a: "claude", stronger_side: "tie", settled: [], unresolved: [], rounds_completed: 0,
    };
    const ruling = { ...parseVerdict(verdictJson("tie"))!, reasoning: "Old reasoning.\nSecond line." };
    const rec: DebateRecord = {
      id: "dbt_old", ownerId: "local", question: "q", maxRounds: 1, roundsCompleted: 0, status: "closed", turns: [],
      createdAt: t, updatedAt: t, expiresAt: t + 3600_000, version: 2, verdict: { sideA: "claude", text: formatVerdict(ruling, "claude"), structured },
    };
    await store.create(rec);
    const client = await connect({ provider: new FakeProvider(), store });
    await client.listTools(); // makes the SDK client validate against the output schema
    expect(await call(client, "debate_verdict", { debate_id: "dbt_old" })).toMatchObject({
      ...structured,
      reasoning: "Old reasoning.\nSecond line.",
    });
  });

  const merge = JSON.stringify({
    agreements: ["agree"],
    conflicts: [{ point: "P", a_says: "from A", b_says: "from B", assessment: "why", better_supported: "A" }],
    only_in_a: ["a only"],
    only_in_b: ["b only"],
    merged_answer: "MERGED",
  });
  const synth = { question: "q", claude_answer: "mine" };

  it.each([
    [0.1, "claude", "from A", "from B", "a only", "b only"],
    [0.9, "gpt", "from B", "from A", "b only", "a only"],
  ] as const)("synthesize maps the comparison to real authors (random=%s)", async (rnd, better, claude, gpt, onlyClaude, onlyGpt) => {
    const client = await connect({ provider: new FakeProvider(["theirs", merge]), random: () => rnd });
    const s = await call(client, "synthesize", synth);
    expect(s.comparison).toEqual({
      agreements: ["agree"],
      conflicts: [{ point: "P", claude_says: claude, gpt_says: gpt, assessment: "why", better_supported: better }],
      only_in_claude: [onlyClaude],
      only_in_gpt: [onlyGpt],
      merged_answer: "MERGED",
    });
    expect(s).not.toHaveProperty("raw_text");
  });

  it("synthesize returns the raw comparison or the failure reason", async () => {
    const raw = await connect({ provider: new FakeProvider(["theirs", "free-form"]) });
    expect(await call(raw, "synthesize", synth)).toMatchObject({ merge_parsed: false, raw_text: "free-form" });
    const failed = await connect({ provider: new FakeProvider(["theirs", new GptError("plan_limit", "Limit hit.")]) });
    const s = await call(failed, "synthesize", synth);
    expect(s.merge_failed).toBe(true);
    expect(s.notice).toContain("plan_limit");
    expect(s.notice).toContain("Limit hit.");
  });
});
