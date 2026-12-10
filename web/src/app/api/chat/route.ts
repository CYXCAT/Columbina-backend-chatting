import { isStepCount, streamText } from "ai";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { type Language, messages } from "@/db/schema";
import { type Act, ActionTagParser, actionInstructions, ChatContext, type Emotion } from "@/lib/actions";
import { requireUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { handler, parseBody } from "@/lib/http";
import { getLlm } from "@/lib/llm";
import { describePlace, type LocationResult, locationFromRequest } from "@/lib/location";
import { CHARACTERS, characterVoice, DEFAULT_CHARACTER, personaFor } from "@/lib/persona";
import { SentenceSplitter } from "@/lib/sentences";
import { chatTools, toolInstructions, type ToolEvent } from "@/lib/tools";
import { getTts, type TtsProvider } from "@/lib/tts";
import { todayIn } from "@/lib/weather";

const HISTORY_LIMIT = 20;

// Either a user message, or `greeting: true` to have the character say hello (not stored). `context`
// tells what she can do and how things stand (lib/actions.ts); without it she only talks. `character`
// picks who answers (personality, voice and her own history); older apps send none: the default one.
const Character = z.enum(CHARACTERS).catch(DEFAULT_CHARACTER).default(DEFAULT_CHARACTER);
const Body = z.union([
  z.object({
    text: z.string().trim().min(1).max(4000),
    context: ChatContext.optional().catch(undefined),
    character: Character,
  }),
  z.object({ greeting: z.literal(true), character: Character }),
]);

// The response is NDJSON, one event per line:
//   {"t":"start","sampleRate":24000}
//   {"t":"action","action":"approach_player","distance":0.8}   (as soon as the model chose it)
//   {"t":"emotion","emotion":"happy"}                         (applies from the next text event on)
//   {"t":"weather","place":"Worcester, MA, US","weather":{...}}    (a tool fetched live data: a card)
//   {"t":"places","place":"...","query":"parks","places":[{id,name,address,rating,maps_url,distance_km}],"note":"..."}
//   {"t":"text","text":"<reply so far, sentence by sentence, sent just before that sentence's audio>"}
//   {"t":"audio","pcm":"<base64 16-bit LE mono PCM>"}
//   {"t":"error","message":"..."}         (non-fatal: e.g. TTS failed, the text still arrives)
//   {"t":"done","text":"<full reply>","emotion":"happy","action":"approach_player"}
// Closing the connection cancels the LLM and TTS requests (how the app interrupts her).
type Event =
  | { t: "start"; sampleRate: number }
  | ({ t: "action" } & Omit<Act, "emotion">)
  | { t: "emotion"; emotion: Emotion }
  | ToolEvent
  | { t: "text"; text: string }
  | { t: "audio"; pcm: string }
  | { t: "error"; message: string }
  | { t: "done"; text: string; emotion?: Emotion; action?: string };

export const runtime = "nodejs";
export const maxDuration = 60;

export const POST = handler(async (req: Request) => {
  const user = await requireUser(req);
  const body = await parseBody(req, Body);
  const tts = getTts();
  const character = body.character;
  const persona = personaFor(user.language, character);
  const voice = characterVoice(character);
  const db = await getDb();

  let history: { role: "user" | "assistant"; content: string }[] = [];
  if ("text" in body) {
    const rows = await db
      .select({ role: messages.role, content: messages.text })
      .from(messages)
      .where(and(eq(messages.userId, user.id), eq(messages.character, character)))
      .orderBy(desc(messages.id))
      .limit(HISTORY_LIMIT);
    history = rows.reverse();
    await db.insert(messages).values({ userId: user.id, role: "user", text: body.text, character });
  }

  const cancel = new AbortController();
  const signal = AbortSignal.any([req.signal, cancel.signal]);
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: Event) => {
        try {
          controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
        } catch {
          // The client went away; `signal` stops the remaining work.
        }
      };
      send({ t: "start", sampleRate: tts.sampleRate });

      const sentences = new Queue<string>();
      const spoken = speak(sentences, tts, user.language, voice, signal, send);
      let reply = "";
      let failed = false;
      let emotion: Emotion | undefined;
      let action: string | undefined;
      let llmError: unknown;

      if ("greeting" in body) {
        reply = persona.greeting;
        sentences.push(reply);
      } else {
        try {
          const context = body.context;
          const where: LocationResult = context?.location
            ? { available: true, source: "user", approximate: true, ...context.location }
            : locationFromRequest(req);
          const place = where.available
            ? `The user is around ${describePlace(where)} (city-level estimate). Their local date is ${todayIn(where.timezone)}.`
            : `The user's location is unknown (${where.reason}).`;
          const extra = [actionInstructions(context, user.language), toolInstructions(), place].filter(Boolean).join("\n\n");
          const tags = new ActionTagParser(context?.actions ?? []);
          // The first action and the first emotion of a reply count (one tag is asked for).
          const take = (acts: Act[]) => {
            for (const a of acts) {
              if (a.action && !action) {
                action = a.action;
                send({ t: "action", action: a.action, distance: a.distance, direction: a.direction });
              }
              if (a.emotion && !emotion) {
                emotion = a.emotion;
                send({ t: "emotion", emotion: a.emotion });
              }
            }
          };
          const result = streamText({
            ...getLlm(user.id),
            instructions: persona.instructions + "\n\n" + extra,
            tools: chatTools(where, user.language, send, signal),
            // Tool call(s), then the spoken answer.
            stopWhen: isStepCount(4),
            messages: [...history, { role: "user", content: body.text }],
            abortSignal: signal,
            // textStream ends quietly on a model error instead of throwing.
            onError: ({ error }) => {
              llmError = error;
            },
          });
          const splitter = new SentenceSplitter();
          for await (const delta of result.textStream) {
            const { text, acts } = tags.push(delta);
            take(acts);
            reply += text;
            for (const s of splitter.push(text)) sentences.push(s);
          }
          const rest = tags.flush();
          take(rest.acts);
          reply += rest.text;
          for (const s of splitter.push(rest.text)) sentences.push(s);
          for (const s of splitter.flush()) sentences.push(s);
          if (llmError) throw llmError;
        } catch (e) {
          if (!signal.aborted) console.error(e);
          failed = true;
          if (!reply && !signal.aborted) sentences.push(persona.failure);
        }
      }
      sentences.close();
      const shown = await spoken;

      // Keep what she actually said, even if she was interrupted, so the next turn has context.
      if ("text" in body && reply.trim() && !failed) {
        await db.insert(messages).values({ userId: user.id, role: "assistant", text: reply.trim(), character });
      }
      send({ t: "done", text: shown, emotion, action });
      try {
        controller.close();
      } catch {
        // already cancelled
      }
    },
    cancel() {
      cancel.abort();
    },
  });

  return new Response(stream, {
    headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" },
  });
});

// Synthesizes sentences one after another (while the LLM keeps generating) so audio stays in order.
// Returns the text that was shown.
async function speak(
  sentences: Queue<string>,
  tts: TtsProvider,
  language: Language,
  voice: string | undefined,
  signal: AbortSignal,
  send: (event: Event) => void,
) {
  const separator = language === "zh" ? "" : " ";
  let shown = "";
  for await (const sentence of sentences) {
    if (signal.aborted) break;
    shown = shown ? shown + separator + sentence : sentence;
    send({ t: "text", text: shown });
    try {
      for await (const pcm of tts.synthesize(sentence, language, signal, voice)) {
        send({ t: "audio", pcm: Buffer.from(pcm).toString("base64") });
      }
    } catch (e) {
      if (signal.aborted) break;
      console.error(e);
      send({ t: "error", message: "speech synthesis failed" });
    }
  }
  return shown;
}

// Minimal single-consumer async queue.
class Queue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private closed = false;
  private wake: (() => void) | null = null;

  push(item: T) {
    this.items.push(item);
    this.wake?.();
  }

  close() {
    this.closed = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator]() {
    for (;;) {
      if (this.items.length) yield this.items.shift()!;
      else if (this.closed) return;
      else await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }
}
