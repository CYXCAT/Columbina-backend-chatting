import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetDbForTests } from "@/lib/db";

vi.mock("@/lib/identity", () => ({
  verifyGoogleIdToken: vi.fn(async (t: string) => {
    if (t !== "good-google") {
      const { HttpError } = await import("@/lib/http");
      throw new HttpError(401, "invalid Google ID token");
    }
    return { sub: "g-123", email: "a@example.com", name: "Alice" };
  }),
  verifyAppleIdentityToken: vi.fn(),
}));

vi.mock("ai", () => ({
  tool: (t: unknown) => t,
  isStepCount: () => () => false,
  streamText: vi.fn(() => ({
    textStream: (async function* () {
      yield "Hi there, ";
      yield "nice to see you. How was";
      yield " your day?";
    })(),
  })),
}));

vi.mock("@/lib/llm", () => ({ getLlm: () => ({ model: "test-model" }) }));

const ttsVoices = vi.hoisted(() => [] as (string | undefined)[]);

vi.mock("@/lib/tts", () => ({
  getTts: () => ({
    name: "fake",
    sampleRate: 16000,
    async *synthesize(text: string, _language: string, _signal: AbortSignal, voice?: string) {
      ttsVoices.push(voice);
      yield new Uint8Array(text.length * 2);
    },
  }),
}));

const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("http://test/api", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

async function devLogin(name = "Tester") {
  const { POST } = await import("@/app/api/auth/dev/route");
  const res = await POST(post({ name }));
  expect(res.status).toBe(200);
  return res.json();
}

beforeEach(() => {
  resetDbForTests();
  vi.unstubAllEnvs();
});

describe("auth", () => {
  it("dev login is refused when disabled", async () => {
    vi.stubEnv("ALLOW_DEV_LOGIN", "false");
    const { POST } = await import("@/app/api/auth/dev/route");
    expect((await POST(post({ name: "x" }))).status).toBe(404);
  });

  it("dev login is refused in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const { POST } = await import("@/app/api/auth/dev/route");
    expect((await POST(post({ name: "x" }))).status).toBe(404);
  });

  it("dev login in production needs the matching key", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const key = "k".repeat(40);
    vi.stubEnv("DEV_LOGIN_KEY", key);
    const { POST } = await import("@/app/api/auth/dev/route");
    expect((await POST(post({ name: "x" }))).status).toBe(404);
    expect((await POST(post({ name: "x" }, { "x-dev-login-key": "wrong" }))).status).toBe(404);
    expect((await POST(post({ name: "x" }, { "x-dev-login-key": key }))).status).toBe(200);

    vi.stubEnv("DEV_LOGIN_KEY", "short");
    expect((await POST(post({ name: "x" }, { "x-dev-login-key": "short" }))).status).toBe(404);
  });

  it("google sign-in creates the user once and issues a session", async () => {
    const { POST } = await import("@/app/api/auth/google/route");
    const a = await (await POST(post({ idToken: "good-google" }))).json();
    const b = await (await POST(post({ idToken: "good-google" }))).json();
    expect(a.user.id).toBe(b.user.id);
    expect(a.user.name).toBe("Alice");
    expect(a.accessToken).toBeTruthy();
    expect((await POST(post({ idToken: "bad" }))).status).toBe(401);
  });

  it("refresh tokens rotate and reuse revokes the family", async () => {
    const { POST } = await import("@/app/api/auth/refresh/route");
    const s0 = await devLogin();
    const r1 = await POST(post({ refreshToken: s0.refreshToken }));
    expect(r1.status).toBe(200);
    const s1 = await r1.json();
    expect(s1.refreshToken).not.toBe(s0.refreshToken);

    // replaying the old token is rejected and also kills the newer one
    expect((await POST(post({ refreshToken: s0.refreshToken }))).status).toBe(401);
    expect((await POST(post({ refreshToken: s1.refreshToken }))).status).toBe(401);
  });

  it("logout revokes only that device's refresh token and is idempotent", async () => {
    const { POST: logout } = await import("@/app/api/auth/logout/route");
    const { POST: refresh } = await import("@/app/api/auth/refresh/route");
    const phone = await devLogin();
    const tablet = await devLogin();

    expect((await logout(post({ refreshToken: phone.refreshToken }))).status).toBe(204);
    expect((await refresh(post({ refreshToken: phone.refreshToken }))).status).toBe(401);
    // the user's other session survives
    expect((await refresh(post({ refreshToken: tablet.refreshToken }))).status).toBe(200);

    expect((await logout(post({ refreshToken: phone.refreshToken }))).status).toBe(204);
    expect((await logout(post({ refreshToken: "unknown" }))).status).toBe(204);
    expect((await logout(post({}))).status).toBe(400);
  });
});

describe("me", () => {
  it("requires a valid bearer token and validates language", async () => {
    const { GET, PATCH } = await import("@/app/api/me/route");
    expect((await GET(new Request("http://test/api/me"))).status).toBe(401);

    const s = await devLogin();
    const me = await (await GET(new Request("http://test/api/me", { headers: bearer(s.accessToken) }))).json();
    expect(me.language).toBe("en");

    const patch = (language: string) =>
      PATCH(new Request("http://test/api/me", { method: "PATCH", headers: bearer(s.accessToken), body: JSON.stringify({ language }) }));
    expect((await (await patch("zh")).json()).language).toBe("zh");
    expect((await patch("fr")).status).toBe(400);
  });
});

describe("chat", () => {
  const events = async (res: Response) =>
    (await res.text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

  it("streams sentence text with audio and stores both turns", async () => {
    const s = await devLogin();
    const { POST } = await import("@/app/api/chat/route");
    const res = await POST(post({ text: "hello" }, bearer(s.accessToken)));
    expect(res.status).toBe(200);
    const ev = await events(res);

    expect(ev[0]).toEqual({ t: "start", sampleRate: 16000 });
    expect(ev.filter((e) => e.t === "text").map((e) => e.text)).toEqual([
      "Hi there, nice to see you.",
      "Hi there, nice to see you. How was your day?",
    ]);
    expect(ev.filter((e) => e.t === "audio")).toHaveLength(2);
    expect(ev.at(-1)).toEqual({ t: "done", text: "Hi there, nice to see you. How was your day?" });

    const { getDb } = await import("@/lib/db");
    const { messages } = await import("@/db/schema");
    const rows = await (await getDb()).select({ role: messages.role, text: messages.text }).from(messages);
    expect(rows).toEqual([
      { role: "user", text: "hello" },
      { role: "assistant", text: "Hi there, nice to see you. How was your day?" },
    ]);
  });

  it("speaks the greeting without storing it", async () => {
    const s = await devLogin();
    const { POST } = await import("@/app/api/chat/route");
    const ev = await events(await POST(post({ greeting: true }, bearer(s.accessToken))));
    expect(ev.at(-1)).toEqual({ t: "done", text: "Hi, I'm here with you. What's on your mind?" });

    const { getDb } = await import("@/lib/db");
    const { messages } = await import("@/db/schema");
    expect(await (await getDb()).select().from(messages)).toEqual([]);
  });

  it("gives each character her own greeting, voice and history", async () => {
    const s = await devLogin();
    const { POST } = await import("@/app/api/chat/route");
    ttsVoices.length = 0;
    const voices = ttsVoices;

    const greet = await events(await POST(post({ greeting: true, character: "miyu" }, bearer(s.accessToken))));
    expect(greet.at(-1).text).toMatch(/^U-um/);
    expect(voices).toEqual(["Yuki"]);

    await POST(post({ text: "hello Koharu", character: "koharu" }, bearer(s.accessToken))).then((r) => r.text());
    await POST(post({ text: "hello Shaonv" }, bearer(s.accessToken))).then((r) => r.text());
    await POST(post({ text: "hello again", character: "nobody" }, bearer(s.accessToken))).then((r) => r.text());

    const { streamText } = await import("ai");
    const calls = vi.mocked(streamText).mock.calls;
    const last = calls.at(-1)![0] as { instructions: string; messages: { content: string }[] };
    // An unknown id falls back to the default character, whose history has no Koharu turns.
    expect(last.instructions).toContain('"Columbina"');
    expect(last.messages.map((m) => m.content)).toEqual([
      "hello Shaonv",
      "Hi there, nice to see you. How was your day?",
      "hello again",
    ]);
    expect(voices.at(-1)).toBeUndefined();
  });

  it("rejects anonymous callers and empty messages", async () => {
    const s = await devLogin();
    const { POST } = await import("@/app/api/chat/route");
    expect((await POST(post({ text: "hi" }))).status).toBe(401);
    expect((await POST(post({ text: "  " }, bearer(s.accessToken)))).status).toBe(400);
  });
});

describe("chat actions", () => {
  const events = async (res: Response) =>
    (await res.text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

  const replyWith = async (...chunks: string[]) => {
    const { streamText } = await import("ai");
    vi.mocked(streamText).mockImplementationOnce((() => ({
      textStream: (async function* () {
        yield* chunks;
      })(),
    })) as never);
    return vi.mocked(streamText);
  };

  const arContext = {
    mode: "ar",
    actions: ["wave", "look_at_player", "approach_player", "move_to_point", "follow_player", "stop"],
    unavailable: [],
    distance: 2.4,
    following: false,
    walking: false,
    lastAction: { action: "", status: "", reason: "" },
  };

  it("sends the tag as an action before the speech, and never speaks or stores it", async () => {
    const s = await devLogin();
    const llm = await replyWith('<ac', 't>{"action":"approach_player","distance":0.6,"emo', 'tion":"happy"}</act>Coming over! ', "I am on my way.");
    const { POST } = await import("@/app/api/chat/route");
    const ev = await events(await POST(post({ text: "come here", context: arContext }, bearer(s.accessToken))));

    const kinds = ev.map((e) => e.t);
    expect(kinds.indexOf("action")).toBeLessThan(kinds.indexOf("text"));
    expect(ev.find((e) => e.t === "action")).toEqual({ t: "action", action: "approach_player", distance: 0.6 });
    expect(ev.find((e) => e.t === "emotion")).toEqual({ t: "emotion", emotion: "happy" });
    expect(ev.filter((e) => e.t === "text").map((e) => e.text)).toEqual(["Coming over!", "Coming over! I am on my way."]);
    expect(ev.at(-1)).toEqual({ t: "done", text: "Coming over! I am on my way.", emotion: "happy", action: "approach_player" });

    const instructions = (llm.mock.calls.at(-1)?.[0] as { instructions: string }).instructions;
    expect(instructions).toContain("approach_player");
    expect(instructions).toContain("2.4 m from the user");

    const { getDb } = await import("@/lib/db");
    const { messages } = await import("@/db/schema");
    const rows = await (await getDb()).select({ role: messages.role, text: messages.text }).from(messages);
    expect(rows.at(-1)).toEqual({ role: "assistant", text: "Coming over! I am on my way." });
  });

  it("drops actions the app didn't offer but keeps the emotion, and reports failures to the model", async () => {
    const s = await devLogin();
    const llm = await replyWith('<act>{"action":"follow_player","emotion":"sad"}</act>I can not follow you from here, sorry.');
    const { POST } = await import("@/app/api/chat/route");
    const context = {
      ...arContext,
      actions: ["wave"],
      unavailable: [{ action: "follow_player", reason: "no walkable path" }],
      lastAction: { action: "approach_player", status: "failed", reason: "blocked" },
    };
    const ev = await events(await POST(post({ text: "follow me", context }, bearer(s.accessToken))));
    expect(ev.some((e) => e.t === "action")).toBe(false);
    expect(ev.find((e) => e.t === "emotion")).toEqual({ t: "emotion", emotion: "sad" });
    const instructions = (llm.mock.calls.at(-1)?.[0] as { instructions: string }).instructions;
    expect(instructions).toContain("Not possible right now: follow_player (no walkable path)");
    expect(instructions).toContain(`Your last action "approach_player" failed (blocked). Don't claim it worked.`);
  });

  it("gives the model live-data tools and the city the app chose", async () => {
    const s = await devLogin();
    const llm = await replyWith("It is sunny.");
    const { POST } = await import("@/app/api/chat/route");
    const location = { city: "Hangzhou", region: "Zhejiang", country: "CN", latitude: 30.29, longitude: 120.16, timezone: "Asia/Shanghai" };
    await events(await POST(post({ text: "weather?", context: { ...arContext, location } }, bearer(s.accessToken))));
    const call = llm.mock.calls.at(-1)?.[0] as { instructions: string; tools: Record<string, unknown> };
    expect(Object.keys(call.tools).sort()).toEqual(["get_current_location", "get_weather"]);
    expect(call.instructions).toContain("The user is around Hangzhou, Zhejiang, CN");
    expect(call.instructions).toContain("never make up weather");
    expect(call.instructions).toContain("suggest a few well-known places there from what you know");
    expect(call.instructions).not.toContain("search_nearby_places");
  });

  it("uses live place search once a Places key is set", async () => {
    vi.stubEnv("GOOGLE_PLACES_API_KEY", "k");
    const s = await devLogin();
    const llm = await replyWith("Here are some parks.");
    const { POST } = await import("@/app/api/chat/route");
    await events(await POST(post({ text: "parks nearby?", context: arContext }, bearer(s.accessToken))));
    const call = llm.mock.calls.at(-1)?.[0] as { instructions: string; tools: Record<string, unknown> };
    expect(Object.keys(call.tools).sort()).toEqual(["get_current_location", "get_weather", "search_nearby_places"]);
    expect(call.instructions).toContain("call search_nearby_places");
  });

  it("talks without actions when no context is sent, and ignores a broken context", async () => {
    const s = await devLogin();
    const llm = await replyWith("Just talking here.");
    const { POST } = await import("@/app/api/chat/route");
    const res = await POST(post({ text: "hi", context: "nonsense" }, bearer(s.accessToken)));
    expect(res.status).toBe(200);
    await events(res);
    const instructions = (llm.mock.calls.at(-1)?.[0] as { instructions: string }).instructions;
    expect(instructions).not.toContain("<act>");
  });
});

describe("action tag parser", () => {
  const all = ["wave", "look_at_player", "approach_player", "move_to_point", "follow_player", "stop"];

  it("cuts tags out wherever chunks split them, and leaves other text alone", async () => {
    const { ActionTagParser } = await import("@/lib/actions");
    const p = new ActionTagParser(all);
    let text = "";
    const acts = [];
    for (const c of ["a < b, ", "<A", 'CT>{"action":"wave"}</', "act>", "ok <", "act"]) {
      const r = p.push(c);
      text += r.text;
      acts.push(...r.acts);
    }
    const end = p.flush();
    text += end.text;
    acts.push(...end.acts);
    expect(text).toBe("a < b, ok ");
    expect(acts).toEqual([{ action: "wave" }]);
  });

  it("validates against the whitelist and the parameters", async () => {
    const { validateAct } = await import("@/lib/actions");
    expect(validateAct('{"action":"dance"}', all)).toBeNull();
    expect(validateAct("{not json", all)).toBeNull();
    expect(validateAct('{"action":"dance","emotion":"happy"}', all)).toEqual({ emotion: "happy" });
    expect(validateAct('{"action":"move_to_point","distance":0.5}', all)).toBeNull();
    expect(validateAct('{"action":"move_to_point","direction":"left","distance":99}', all)).toEqual({
      action: "move_to_point",
      direction: "left",
    });
    expect(validateAct('{"action":"approach_player","distance":1.2,"direction":"left"}', all)).toEqual({
      action: "approach_player",
      distance: 1.2,
    });
    expect(validateAct('{"action":"stop"}', ["wave"])).toBeNull();
    expect(validateAct('{"emotion":"furious"}', all)).toBeNull();
  });
});

describe("sentence splitter", () => {
  it("splits on sentence ends, keeps decimals and merges short fragments", async () => {
    const { SentenceSplitter } = await import("@/lib/sentences");
    const sp = new SentenceSplitter();
    expect(sp.push("Pi is 3.14 roughly. Ok! ")).toEqual(["Pi is 3.14 roughly."]);
    expect(sp.push("你好呀。今天天气不错！还")).toEqual(["Ok! 你好呀。", "今天天气不错！"]);
    expect(sp.flush()).toEqual(["还"]);
  });
});

describe("internal history", () => {
  it("is agent-only and returns messages oldest first", async () => {
    const s = await devLogin();
    const { GET, POST } = await import("@/app/api/internal/history/route");
    const agent = bearer("agent-secret");

    expect((await POST(post({ userId: s.user.id, role: "user", text: "hi" }, bearer("wrong")))).status).toBe(401);
    await POST(post({ userId: s.user.id, role: "user", text: "hi" }, agent));
    await POST(post({ userId: s.user.id, role: "assistant", text: "hello!" }, agent));

    const res = await GET(new Request(`http://test/api/internal/history?userId=${s.user.id}&limit=10`, { headers: agent }));
    expect((await res.json()).messages).toEqual([
      { role: "user", text: "hi" },
      { role: "assistant", text: "hello!" },
    ]);
  });
});
