import { z } from "zod";
import type { Language } from "@/db/schema";
import { Place } from "./location";

// Structured actions: what the character does with her body besides speaking.
//
// The app sends, with each message, what she can do right now and how things stand (ChatContext). When
// actions are offered, the model may start its reply with one tag,
//   <act>{"action":"approach_player","distance":0.8,"emotion":"happy"}</act>
// which is cut out of the spoken text (ActionTagParser) and sent to the app as its own event, so she
// starts moving while the sentence is still being synthesized. Only whitelisted actions the app said are
// available pass; anything else (unknown names, bad parameters, broken JSON) is dropped, never an error.

export const ACTIONS = ["wave", "look_at_player", "approach_player", "move_to_point", "follow_player", "stop"] as const;
export const EMOTIONS = ["neutral", "happy", "sad", "surprised", "angry", "shy"] as const;
export const DIRECTIONS = ["left", "right", "forward", "back"] as const;

export type ActionName = (typeof ACTIONS)[number];
export type Emotion = (typeof EMOTIONS)[number];

export const ChatContext = z
  .object({
    mode: z.enum(["normal", "ar"]).catch("normal"),
    // Actions she can do now; the rest are refused.
    actions: z.array(z.string()).max(16).catch([]),
    // Actions she can't do now, with why (shown to the model so it says so instead of pretending).
    unavailable: z
      .array(z.object({ action: z.string().max(40), reason: z.string().max(200) }))
      .max(16)
      .catch([]),
    // The city the app uses (picked in settings or from /api/location); overrides the IP estimate.
    location: Place.optional().catch(undefined),
    // Metres from her to the user, < 0 when unknown.
    distance: z.number().catch(-1),
    following: z.boolean().catch(false),
    walking: z.boolean().catch(false),
    // How her previous action went (status: started, done, failed, stopped).
    lastAction: z
      .object({ action: z.string().max(40), status: z.string().max(20), reason: z.string().max(200).catch("") })
      .partial()
      .catch({}),
  })
  .partial();
export type ChatContext = z.infer<typeof ChatContext>;

// One parsed tag: an action (with parameters) and/or an emotion.
export type Act = {
  action?: ActionName;
  emotion?: Emotion;
  distance?: number;
  direction?: (typeof DIRECTIONS)[number];
};

const Distance = z.number().min(0.2).max(5);

// Validates one tag body against the whitelist (and what the app offered). Each part stands alone: a
// bad action doesn't lose a good emotion.
export function validateAct(json: string, allowed: readonly string[]): Act | null {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const act: Act = {};
  const emotion = z.enum(EMOTIONS).safeParse(o.emotion);
  if (emotion.success) act.emotion = emotion.data;
  const action = z.enum(ACTIONS).safeParse(o.action);
  if (action.success && allowed.includes(action.data)) {
    act.action = action.data;
    const distance = Distance.safeParse(o.distance);
    if (distance.success && (act.action === "approach_player" || act.action === "move_to_point")) act.distance = distance.data;
    const direction = z.enum(DIRECTIONS).safeParse(o.direction);
    if (act.action === "move_to_point") {
      if (!direction.success) delete act.action; // nowhere to go
      else act.direction = direction.data;
    }
  }
  return act.action || act.emotion ? act : null;
}

const OPEN = "<act>";
const CLOSE = "</act>";
const MAX_TAG = 400;

// Cuts <act>…</act> tags out of streamed text. push() returns the text that is safe to speak so far and
// the tags completed so far; a possible tag start at the end is held back until it is decided.
export class ActionTagParser {
  private buffer = "";

  constructor(private readonly allowed: readonly string[]) {}

  push(delta: string): { text: string; acts: Act[] } {
    this.buffer += delta;
    return this.drain(false);
  }

  flush(): { text: string; acts: Act[] } {
    return this.drain(true);
  }

  private drain(final: boolean) {
    let text = "";
    const acts: Act[] = [];
    for (;;) {
      const lower = this.buffer.toLowerCase();
      const open = lower.indexOf(OPEN);
      if (open < 0) {
        // Keep a tail that could still become "<act>"; at the end, a cut-off tag start ("<ac") is dropped.
        const partial = partialSuffix(lower, OPEN);
        if (final) {
          text += partial >= 2 ? this.buffer.slice(0, this.buffer.length - partial) : this.buffer;
          this.buffer = "";
          break;
        }
        text += this.buffer.slice(0, this.buffer.length - partial);
        this.buffer = this.buffer.slice(this.buffer.length - partial);
        break;
      }
      text += this.buffer.slice(0, open);
      const close = lower.indexOf(CLOSE, open + OPEN.length);
      if (close < 0) {
        // Unfinished tag: wait for the rest, unless it is clearly not coming.
        if (final || this.buffer.length - open > MAX_TAG) this.buffer = "";
        else this.buffer = this.buffer.slice(open);
        break;
      }
      const act = validateAct(this.buffer.slice(open + OPEN.length, close).trim(), this.allowed);
      if (act) acts.push(act);
      this.buffer = this.buffer.slice(close + CLOSE.length);
    }
    return { text, acts };
  }
}

function partialSuffix(s: string, token: string) {
  for (let n = Math.min(token.length - 1, s.length); n > 0; n--) if (s.endsWith(token.slice(0, n))) return n;
  return 0;
}

const ACTION_HELP: Record<ActionName, string> = {
  wave: "wave a hand (greeting, goodbye)",
  look_at_player: "turn to face the user and look at them",
  approach_player: 'walk up to the user; "distance" = metres to stop from them (default 0.8)',
  move_to_point:
    'walk a little in a direction seen from the user: "direction" = left | right | forward (away from the user) | back (toward the user), "distance" = metres (default 0.5)',
  follow_player: "keep following the user as they walk around",
  stop: "stop walking and stop following",
};

// The part of the instructions about acting, built from what the app says she can do now.
export function actionInstructions(context: ChatContext | undefined, language: Language): string {
  if (!context) return "";
  const allowed = (context.actions ?? []).filter((a): a is ActionName => (ACTIONS as readonly string[]).includes(a));
  const lines: string[] = [];
  lines.push(
    context.mode === "ar"
      ? "You appear in the user's real room through their phone camera (AR) and can move about on the floor."
      : "You appear on the user's screen.",
  );
  lines.push(
    "To act or show a feeling, begin your reply with exactly one tag, then speak normally, for example:",
    '<act>{"emotion":"happy"}</act>' + (allowed.includes("wave") ? ' or <act>{"action":"wave","emotion":"happy"}</act>' : ""),
    `Emotions: ${EMOTIONS.join(", ")}. Use a tag only at the very start, never mention it, and leave it out when nothing fits.`,
  );
  if (allowed.length) {
    lines.push("Actions you can do right now:");
    for (const a of allowed) lines.push(`- ${a}: ${ACTION_HELP[a]}`);
    lines.push("Only act when the user asks for it or it clearly fits; one action per reply.");
    lines.push(
      "Walking starts while you speak and can still fail (something in the way), so talk as if setting off (\"coming!\"), never as if already there.",
    );
  } else {
    lines.push("You can't move right now; only the emotion part of the tag applies.");
  }
  for (const u of context.unavailable ?? []) {
    lines.push(`Not possible right now: ${u.action} (${u.reason}). If asked, say so kindly instead of pretending.`);
  }
  const state: string[] = [];
  if (context.distance !== undefined && context.distance >= 0) state.push(`you are ${context.distance.toFixed(1)} m from the user`);
  if (context.following) state.push("you are following the user");
  if (context.walking) state.push("you are walking");
  if (state.length) lines.push(`Now: ${state.join(", ")}.`);
  const last = context.lastAction;
  if (last?.action && last.status) {
    lines.push(
      `Your last action "${last.action}" ${last.status}${last.reason ? ` (${last.reason})` : ""}.` +
        (last.status === "failed" ? " Don't claim it worked." : ""),
    );
  }
  lines.push(
    language === "zh"
      ? "动作标签只用于控制身体，说出来的话仍然用简体中文，不要描述标签本身。"
      : "The tag only drives your body; what you say stays natural speech.",
  );
  return lines.join("\n");
}
