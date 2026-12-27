/*
 * run_sessions_ws.ts — Phase 4B: Session Runner (direct WebSocket).
 *
 * Connects straight to Ziila's WS endpoint per ZIILA_WEBSOCKET_INTEGRATION.pdf
 * (WS /audio/{token}) instead of driving the browser UI. One connection per
 * session; each turn's question is sent as {"text": question} (WS_MODE=text —
 * see .env), the streamed sentence-by-sentence reply is buffered until it
 * settles, then the next turn is sent.
 *
 * Output is written in the SAME shape Phase 4A (run_sessions.ts) produces —
 * data/runs/<session_id>/summary-<stamp>.json and data/runs/run-results-<stamp>.json —
 * so capture-answers, evaluate, and the dashboard all work against whichever
 * runner ran last without any changes.
 *
 * Usage:
 *   npm run run-sessions-ws
 *   npm run run-sessions-ws -- --sessions S001_ar,S002_en
 *   npm run run-sessions-ws -- --concurrency 4
 */
import fs from "fs";
import path from "path";
import os from "os";
import dotenv from "dotenv";
import WebSocket from "ws";
import { openBrowserChat, startBrowserChat, stopBrowserChat } from "./browser_chat";

dotenv.config();

interface SessionTurn {
  turn: number;
  question_id: string;
  question: string;
  expected_answer: string;
  audio_file: string;
}
interface Session {
  session_id: string;
  language: "ar" | "en";
  agent_id: string | null;
  messages: SessionTurn[];
}
interface Check {
  clip: string;
  responded: boolean;
  latencyMs: number | null;
  answerText: string;
  error?: string | null;
}
interface SessionResult {
  session_id: string;
  language: string;
  agent_id: string;
  turns: number;
  passed: boolean;
  reason: string;
  replies: number;
  wallMs: number;
  conversationId: string | null;
  callUrl: string;
  flags: { zillaReply: boolean; transcriptSaved: boolean; recordingUrl: boolean };
  latencyMs: { max: number | null; avg: number | null };
  transcriptMatch: string;
}

const ROOT = process.cwd();
const SESSIONS_PATH = path.join(ROOT, "data", "sessions.json");
const RUNS_DIR = process.env.RUNS_DIR ? path.resolve(process.env.RUNS_DIR) : path.join(ROOT, "data", "runs");

// Connect target: --url overrides WS_URL (used by "relay" mode which talks to
// the same Ziila protocol through a relay gateway). Empty WS_URL + empty --url
// is a hard error, so the relay must supply its URL explicitly.
const WS_URL = arg("url", "") || process.env.WS_URL || "";
const WS_MODE = (process.env.WS_MODE || "text").toLowerCase();
const WS_SETTLE_MS = intEnv("WS_SETTLE_MS", 5000);
const WS_TURN_TIMEOUT_MS = intEnv("WS_TURN_TIMEOUT_MS", 20000);
const WS_INTER_TURN_MS = intEnv("WS_INTER_TURN_MS", 400);
// How long the turn must stay totally silent (no frames at all) BEFORE we
// finalize the answer and move on. This confirm pass is what prevents a late
// sentence of answer N from bleeding into question N+1's buffer: we only treat
// the answer as final once a full confirm window passes with zero frames.
const WS_CONFIRM_MS = intEnv("WS_CONFIRM_MS", 500);
// How long to wait for one WS handshake to reach OPEN before counting that
// attempt as failed (the proxy can reject/drop simultaneous connects).
const WS_CONNECT_TIMEOUT_MS = intEnv("WS_CONNECT_TIMEOUT_MS", 10000);
// Max connect attempts per session. Each failed attempt is a fresh socket.
const WS_CONNECT_ATTEMPTS = intEnv("WS_CONNECT_ATTEMPTS", 3);
// Session-level retries: when the relay/backend rejects the session request
// before ANY turn ran (e.g. transient "MCP session request failed"), the whole
// run is empty (no conversation id). Retry the session from scratch up to this
// many TIMES (fresh socket + handshake), so a one-off backend hiccup — common
// while several concurrent sessions start at once — doesn't nuke the call.
const WS_SESSION_ATTEMPTS = intEnv("WS_SESSION_ATTEMPTS", 3);
// Sent as `chatType` in the handshake alongside agentId + token. Defaults to
// "chat_assistant"; set WS_CHAT_TYPE= (empty) in .env to omit the field.
const WS_CHAT_TYPE = process.env.WS_CHAT_TYPE ?? "chat_assistant";
// --browser-chat: drive the real web chat page in Chromium instead of opening
// our own socket (see browser_chat.ts). The page does its own handshake.
const BROWSER_CHAT = process.argv.includes("--browser-chat");
// The rest of the handshake the Zilla web chat sends (copied from its browser
// handshake): agentConfig {language, dialect}, audioCodec,
// receive_speech_response, sessionMode. Set any of these to empty in .env to
// omit that field. agentConfig is JSON per language.
const WS_AUDIO_CODEC = process.env.WS_AUDIO_CODEC ?? "opus";
const WS_SESSION_MODE = process.env.WS_SESSION_MODE ?? "chat";
const WS_RECEIVE_SPEECH = process.env.WS_RECEIVE_SPEECH ?? "false";
function jsonEnv(name: string, def: string): unknown {
  const raw = process.env[name] ?? def;
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${name} must be JSON, e.g. {"language":"ARABIC","dialect":"JORDANIAN"} — got: ${raw}`);
  }
}
const WS_AGENT_CONFIG: Record<"ar" | "en", unknown> = {
  ar: jsonEnv("WS_AGENT_CONFIG_AR", '{"language":"ARABIC","dialect":"JORDANIAN"}'),
  en: jsonEnv("WS_AGENT_CONFIG_EN", '{"language":"ENGLISH","dialect":null}'),
};
// Random stagger (ms) applied before the first connect of a session and
// between retries, so a whole batch doesn't hammer the proxy at once.
const WS_CONNECT_STAGGER_MS = intEnv("WS_CONNECT_STAGGER_MS", 2500);
const CONCURRENCY = intEnv("CONCURRENCY", 1);
const CONCURRENT_AR = intEnv("CONCURRENT_AR", 0);
const CONCURRENT_EN = intEnv("CONCURRENT_EN", 0);
const MIXED = CONCURRENT_AR > 0 || CONCURRENT_EN > 0;

// Source-provenance key aliases for OTHER clients. Different Ziila deployments
// report the source files that produced each answer under different frame keys
// (e.g. "file_ids" for the bank client, but "doc_ids"/"source_ids"/... for
// another client). WS_SOURCE_KEYS maps each canonical bucket to a list of
// alternate keys to also read, e.g.:
//   WS_SOURCE_KEYS={"file_ids":["doc_ids","source_ids"],"play_id":["voice_id"]}
// The canonical keys (file_ids / loaded_files / play_id) are ALWAYS read first,
// so the bank behavior is unchanged when nothing is configured.
function sourceKeyAliases(): Record<string, string[]> {
  const raw = process.env.WS_SOURCE_KEYS || "";
  const out: Record<string, string[]> = {};
  if (!raw.trim()) return out;
  try {
    const parsed = JSON.parse(raw);
    for (const bucket of ["file_ids", "loaded_files", "play_id"]) {
      const keys = parsed[bucket];
      if (Array.isArray(keys)) out[bucket] = keys.map(String);
    }
  } catch (e) {
    console.warn(`[run_sessions_ws] WS_SOURCE_KEYS is not valid JSON ("${raw}") — ignoring.`);
  }
  return out;
}
const WS_SOURCE_KEY_ALIASES = sourceKeyAliases();

// Reads a canonical source bucket from msg: tries the canonical key first, then
// any configured aliases. Returns { value, key } so we can also report WHICH
// frame key actually carried the data (useful to confirm a client's key).
function readSourceBucket(
  msg: any,
  bucket: "file_ids" | "loaded_files" | "play_id",
  aliases: Record<string, string[]>
): { value: any; key: string | null } {
  const candidates = [bucket, ...(aliases[bucket] || [])];
  for (const k of candidates) {
    if (Object.prototype.hasOwnProperty.call(msg, k)) return { value: msg[k], key: k };
  }
  return { value: undefined, key: null };
}

// Event-based source provenance for OTHER clients: some Ziila deployments send
// the source files as a standalone frame, e.g.
//   {"event": "knowledge_files", "files": ["6_en.md", "5_en.md"]}
// instead of (or in addition to) the inline file_ids/loaded_files/play_id keys.
// WS_SOURCE_EVENT_KEYS maps an event name to the field that carries the file
// list (default: knowledge_files -> files). BOTH mechanisms are captured — the
// bank's inline keys and any configured event — whichever the server sends.
function sourceEventKeys(): Record<string, string> {
  const def: Record<string, string> = { knowledge_files: "files" };
  const raw = process.env.WS_SOURCE_EVENT_KEYS || "";
  if (!raw.trim()) return def;
  try {
    const parsed = JSON.parse(raw);
    return { ...def, ...parsed };
  } catch (e) {
    console.warn(`[run_sessions_ws] WS_SOURCE_EVENT_KEYS is not valid JSON ("${raw}") — using default.`);
    return def;
  }
}
const WS_SOURCE_EVENT_KEYS = sourceEventKeys();

// Memory guard: don't start another WS session when free RAM is critically low.
// WS clients are much lighter than browsers, so the default floor is lower.
// Any concurrency target is safe — sessions simply wait for RAM to free up.
const MIN_FREE_RAM_GB = parseFloat(process.env.MIN_FREE_RAM_GB || "") || 0.8;
const RAM_CHECK_MS = parseInt(process.env.RAM_CHECK_MS || "", 10) || 2000;

function freeRamGb(): number {
  return os.freemem() / 1024 ** 3;
}

async function waitForRam(): Promise<void> {
  while (freeRamGb() < MIN_FREE_RAM_GB) {
    console.log(
      `  [ram] ${freeRamGb().toFixed(1)}GB free < ${MIN_FREE_RAM_GB}GB — waiting ${RAM_CHECK_MS / 1000}s before the next session...`
    );
    await sleep(RAM_CHECK_MS);
  }
}

function intEnv(name: string, def: number): number {
  const n = parseInt(process.env[name] || "", 10);
  return Number.isNaN(n) || n < 1 ? def : n;
}

function arg(name: string, def = ""): string {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--")
    ? process.argv[i + 1]
    : def;
}

// Every value of a repeatable flag: --file a.json --file b.json → [a, b].
function argAll(name: string): string[] {
  return process.argv.flatMap((a, i) => {
    const v = process.argv[i + 1];
    return a === `--${name}` && v && !v.startsWith("--") ? [v] : [];
  });
}

// Concatenate sessions files in order; a session_id seen twice is skipped so
// results, run folders and capture stay one-to-one.
function loadSessions(paths: string[]): Session[] {
  const seen = new Set<string>();
  const out: Session[] = [];
  for (const p of paths) {
    for (const s of JSON.parse(fs.readFileSync(p, "utf8")) as Session[]) {
      if (seen.has(s.session_id)) {
        console.warn(`  [skip] duplicate session_id ${s.session_id} in ${path.basename(p)}`);
        continue;
      }
      seen.add(s.session_id);
      out.push(s);
    }
  }
  return out;
}

// WS_TOKEN takes precedence over the URL path token (needed for the new
// intella.digital proxy which requires a full JWT instead of the short token).
function resolveToken(): string {
  return process.env.WS_TOKEN || "";
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// Opens a single WS connection and resolves once `open` fires. Rejects if the
// socket closes before opening, errors, or the handshake doesn't complete in
// WS_CONNECT_TIMEOUT_MS — the caller decides whether to retry.
function openSocketOnce(): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL);
    let opened = false;
    let errMsg = "";
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeAllListeners("open");
      ws.removeAllListeners("error");
      ws.removeAllListeners("close");
    };
    const fail = (why: string) => {
      if (opened) return;
      opened = true;
      cleanup();
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
      reject(new Error(why));
    };
    const timer = setTimeout(() => fail("handshake timeout"), WS_CONNECT_TIMEOUT_MS);
    ws.on("open", () => {
      if (opened) return;
      opened = true;
      cleanup();
      resolve(ws);
    });
    ws.on("error", (e: Error) => {
      errMsg = e.message || "ws error";
    });
    ws.on("close", () => fail(errMsg ? `refused: ${errMsg}` : "closed before open"));
  });
}

// Tries WS_CONNECT_ATTEMPTS fresh sockets, with a jittered pause between them.
// Throws only when every attempt failed — the caller marks the session failed.
async function connectWithRetry(sessionId: string): Promise<WebSocket> {
  const attempts = Math.max(WS_CONNECT_ATTEMPTS, 1);
  let lastErr = "";
  for (let a = 1; a <= attempts; a++) {
    if (a > 1) await sleep(500 + Math.round(Math.random() * Math.max(WS_CONNECT_STAGGER_MS - 500, 0)));
    try {
      return await openSocketOnce();
    } catch (e) {
      lastErr = (e as Error).message;
      console.warn(`  [${sessionId}] connect attempt ${a}/${attempts} failed: ${lastErr}`);
    }
  }
  throw new Error(`connection did not open (${attempts} attempts${lastErr ? `: ${lastErr}` : ""})`);
}

function agentIdFor(session: Session): string {
  if (session.agent_id) return session.agent_id;
  const byLang = session.language === "ar" ? "ZILLA_AGENT_ID_AR" : "ZILLA_AGENT_ID_EN";
  return process.env[byLang] || "";
}

// Handshake = the web chat's fields (see WS_AUDIO_CODEC etc.) plus our token.
function handshakeFor(session: Session, agentId: string, token: string): Record<string, unknown> {
  const lang = session.language === "en" ? "en" : "ar";
  const hs: Record<string, unknown> = { agentId };
  if (token) hs.token = token;
  if (WS_AGENT_CONFIG[lang]) hs.agentConfig = WS_AGENT_CONFIG[lang];
  if (WS_AUDIO_CODEC) hs.audioCodec = WS_AUDIO_CODEC;
  if (WS_CHAT_TYPE) hs.chatType = WS_CHAT_TYPE;
  if (WS_RECEIVE_SPEECH) hs.receive_speech_response = WS_RECEIVE_SPEECH === "true";
  if (WS_SESSION_MODE) hs.sessionMode = WS_SESSION_MODE;
  return hs;
}

async function refreshToken(): Promise<void> {
  const { chromium } = await import("playwright");
  const appUrl = process.env.APP_URL || "";
  const email = process.env.ZILLA_EMAIL || "";
  const password = process.env.ZILLA_PASSWORD || "";
  const loginPath = process.env.LOGIN_PATH || "{locale}/auth/login";
  const locale = process.env.APP_LOCALE || "en";

  if (!appUrl || !email || !password) {
    throw new Error("APP_URL, ZILLA_EMAIL, ZILLA_PASSWORD must be set for --auto-token");
  }

  const loginUrl = `${appUrl}/${loginPath.replace("{locale}", locale)}`;
  console.log(`[auto-token] Logging in to ${loginUrl} ...`);

  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  page.setDefaultTimeout(30_000);

  try {
    await page.goto(loginUrl, { waitUntil: "domcontentloaded" });
    await page.locator('input[type="email"]').fill(email);
    await page.locator('input[type="password"]').fill(password);
    await page.locator('button[type="submit"]').click();
    await page.waitForURL((u: URL) => !u.pathname.includes("/auth/login"), { timeout: 20_000 });

    const cookies = await ctx.cookies();
    const token = cookies.find((c) => c.name === "accessToken")?.value;
    if (!token) throw new Error("no accessToken cookie found after login");

    // Update .env
    const envPath = path.join(ROOT, ".env");
    let raw = fs.readFileSync(envPath, "utf8");
    const re = /^WS_TOKEN=.*$/m;
    if (re.test(raw)) raw = raw.replace(re, `WS_TOKEN=${token}`);
    else raw += `\nWS_TOKEN=${token}\n`;
    fs.writeFileSync(envPath, raw, "utf8");
    process.env.WS_TOKEN = token;

    try {
      const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
      const exp = new Date(payload.exp * 1000);
      console.log(`[auto-token] ✓ Token refreshed (expires ${exp.toISOString()}, ${Math.round((payload.exp * 1000 - Date.now()) / 60_000)} min from now)`);
    } catch {
      console.log(`[auto-token] ✓ Token refreshed (length=${token.length})`);
    }
  } finally {
    await browser.close();
  }
}

interface TurnOutcome {
  question_id: string;
  question: string;
  answerText: string;
  responded: boolean;
  latencyMs: number | null;
  sessionIdFromServer: string | null;
  error: string | null;
  fileIds?: string[];
  loadedFiles?: string[];
  playId?: string | null;
  sourceKeys?: string[];
  sawSource?: boolean;
}

// Runs every turn of one session over a single WS connection. Resolves with
// per-turn outcomes plus whatever session id Ziila reported (if any).
function runSessionOverWs(session: Session, agentId: string): Promise<TurnOutcome[]> {
  return new Promise(async (resolve) => {
    if (WS_MODE !== "text") {
      resolve(
        session.messages.map((m) => ({
          question_id: m.question_id,
          question: m.question,
          answerText: "",
          responded: false,
          latencyMs: null,
          sessionIdFromServer: null,
          error: `WS_MODE=${WS_MODE} not implemented yet (only "text" is built)`,
        }))
      );
      return;
    }
    if (!WS_URL && !BROWSER_CHAT) {
      resolve(
        session.messages.map((m) => ({
          question_id: m.question_id,
          question: m.question,
          answerText: "",
          responded: false,
          latencyMs: null,
          sessionIdFromServer: null,
          error: "WS_URL is not set in .env",
        }))
      );
      return;
    }

    const outcomes: TurnOutcome[] = [];
    const token = resolveToken();

    let ws: WebSocket;
    try {
      // BrowserChatSocket implements the on/send/readyState/close subset used below.
      ws = BROWSER_CHAT
        ? ((await openBrowserChat(agentId)) as unknown as WebSocket)
        : await connectWithRetry(session.session_id);
    } catch (e) {
      const err = (e as Error).message;
      for (const m of session.messages) {
        outcomes.push({
          question_id: m.question_id,
          question: m.question,
          answerText: "",
          responded: false,
          latencyMs: null,
          sessionIdFromServer: null,
          error: err,
        });
      }
      resolve(outcomes);
      return;
    }

    let settled = false;
    let settleTimer: NodeJS.Timeout | null = null;
    let hardTimer: NodeJS.Timeout | null = null;
    let confirmTimer: NodeJS.Timeout | null = null;
    let fatalError: string | null = null;
    let sentAt = 0;
    let firstFrameAt: number | null = null;
    let sentences: string[] = [];
    let sessionIdFromServer: string | null = null;
    // Source provenance Ziila reports per turn (file_ids / loaded_files /
    // play_id, plus event-based frames like {"event":"knowledge_files",
    // "files":[...]}) — reset on every turn start, captured from whatever
    // frames arrive while that turn is in flight.
    let ctxFileIds: string[] = [];
    let ctxLoadedFiles: string[] = [];
    let ctxPlayId: string | null = null;
    let ctxSourceKeys: Set<string> = new Set();
    let ctxSawSource = false;

    const clearTimers = () => {
      if (settleTimer) clearTimeout(settleTimer);
      if (hardTimer) clearTimeout(hardTimer);
      if (confirmTimer) clearTimeout(confirmTimer);
      settleTimer = null;
      hardTimer = null;
      confirmTimer = null;
    };

    // Resolved once per pending turn (or once for the initial welcome-drain).
    let resolveWaiting: (() => void) | null = null;
    // Separate waiter for the final "answer complete?" confirm pass.
    let resolveConfirm: (() => void) | null = null;

    function armSettle() {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        if (resolveWaiting) {
          const r = resolveWaiting;
          resolveWaiting = null;
          clearTimers();
          r();
        }
      }, WS_SETTLE_MS);
    }

    function armHardTimeout() {
      hardTimer = setTimeout(() => {
        if (resolveWaiting) {
          const r = resolveWaiting;
          resolveWaiting = null;
          clearTimers();
          r();
        }
      }, WS_TURN_TIMEOUT_MS);
    }

    // Waits either for the settle window to close after the last frame, or
    // for the hard timeout if nothing ever arrives.
    function waitForSettle(): Promise<void> {
      return new Promise((res) => {
        resolveWaiting = res;
        armHardTimeout();
      });
    }

    // A short quiet window used to CONFIRM the answer is final. Resolves early
    // (via the message handler) the moment a frame arrives — meaning the answer
    // is still flowing and the confirm has failed. Resolves on its own after
    // WS_CONFIRM_MS of total silence — the answer is final.
    function waitForConfirm(): Promise<void> {
      return new Promise((res) => {
        resolveConfirm = res;
        if (confirmTimer) clearTimeout(confirmTimer);
        confirmTimer = setTimeout(() => {
          const r = resolveConfirm;
          resolveConfirm = null;
          confirmTimer = null;
          r && r();
        }, WS_CONFIRM_MS);
      });
    }

    function notifyFrames() {
      if (resolveConfirm) {
        // A frame arrived during the confirm window - the answer wasn't done.
        const r = resolveConfirm;
        resolveConfirm = null;
        if (confirmTimer) clearTimeout(confirmTimer);
        confirmTimer = null;
        r();
      }
    }

    ws.on("message", (raw: WebSocket.RawData) => {
      let msg: any;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return; // binary/audio frame we don't need in text mode
      }
      if (msg.session_id && !sessionIdFromServer) {
        sessionIdFromServer = msg.session_id;
        console.log(`[${session.session_id}] session confirmed: ${msg.session_id}`);
      }
      // Source provenance: capture the bank's inline keys AND any event-based
      // source frames (other clients) — whichever the server sends. We also
      // record which frame keys actually carried data so a new client's key
      // name is visible in the summary without guessing.
      const fIds = readSourceBucket(msg, "file_ids", WS_SOURCE_KEY_ALIASES);
      if (Array.isArray(fIds.value)) { ctxFileIds = fIds.value; ctxSawSource = true; if (fIds.key) ctxSourceKeys.add(fIds.key); }
      const lFiles = readSourceBucket(msg, "loaded_files", WS_SOURCE_KEY_ALIASES);
      if (Array.isArray(lFiles.value)) { ctxLoadedFiles = lFiles.value; ctxSawSource = true; if (lFiles.key) ctxSourceKeys.add(lFiles.key); }
      const pId = readSourceBucket(msg, "play_id", WS_SOURCE_KEY_ALIASES);
      if (typeof pId.value === "string") { ctxPlayId = pId.value; ctxSawSource = true; if (pId.key) ctxSourceKeys.add(pId.key); }
      for (const [evKey, filesKey] of Object.entries(WS_SOURCE_EVENT_KEYS)) {
        if (msg.event === evKey && Array.isArray(msg[filesKey])) {
          ctxFileIds = msg[filesKey];
          ctxSawSource = true;
          ctxSourceKeys.add(`${evKey}.${filesKey}`);
        }
      }
      if (typeof msg.llm_message_sentence === "string") {
        if (firstFrameAt === null) firstFrameAt = Date.now();
        sentences.push(msg.llm_message_sentence);
        armSettle();
        notifyFrames();
      } else if (msg.chunk || msg.packets) {
        // audio frame: pcm16 {audio_id, chunk, seq} or opus {audio_id, codec, packets, seq}
        if (firstFrameAt === null) firstFrameAt = Date.now();
        armSettle();
        notifyFrames();
      } else if (msg.error) {
        fatalError = typeof msg.error === "string" ? msg.error : JSON.stringify(msg.error);
        armSettle();
        notifyFrames();
      } else if (msg.detection || msg.text) {
        // speech-detection / user-transcription echo — not relevant to text-input turns
        armSettle();
        notifyFrames();
      }
    });

    ws.on("error", (err: Error) => {
      fatalError = fatalError || `ws error: ${err.message}`;
      if (resolveWaiting) {
        const r = resolveWaiting;
        resolveWaiting = null;
        clearTimers();
        r();
      }
      if (resolveConfirm) {
        const r = resolveConfirm;
        resolveConfirm = null;
        if (confirmTimer) clearTimeout(confirmTimer);
        confirmTimer = null;
        r();
      }
    });

    ws.on("close", () => {
      if (resolveWaiting) {
        const r = resolveWaiting;
        resolveWaiting = null;
        clearTimers();
        r();
      }
      if (resolveConfirm) {
        const r = resolveConfirm;
        resolveConfirm = null;
        if (confirmTimer) clearTimeout(confirmTimer);
        confirmTimer = null;
        r();
      }
    });

    async function drainWelcome(): Promise<void> {
      sentences = [];
      firstFrameAt = null;
      await waitForSettle();
      sentences = [];
      firstFrameAt = null;
    }

    async function runTurns(): Promise<void> {
      await drainWelcome();
      let qIdx = 0;
      for (const m of session.messages) {
        if (fatalError && outcomes.length === 0) {
          // Auth/setup failed before we ever got a real turn out — bail the whole session.
          for (const rest of session.messages) {
            outcomes.push({
              question_id: rest.question_id,
              question: rest.question,
              answerText: "",
              responded: false,
              latencyMs: null,
              sessionIdFromServer,
              error: fatalError,
            });
          }
          return;
        }
        sentences = [];
        firstFrameAt = null;
        ctxFileIds = [];
        ctxLoadedFiles = [];
        ctxPlayId = null;
        ctxSourceKeys = new Set();
        ctxSawSource = false;
        const turnError = fatalError;
        fatalError = null;
        sentAt = Date.now();
        qIdx++;
        console.log(`[${session.session_id}] Q${qIdx}/${session.messages.length} → ${m.question.slice(0, 80)}`);
        try {
          ws.send(JSON.stringify({ text: m.question }));
        } catch (e) {
          outcomes.push({
            question_id: m.question_id,
            question: m.question,
            answerText: "",
            responded: false,
            latencyMs: null,
            sessionIdFromServer,
            error: `send failed: ${(e as Error).message}`,
          });
          break;
        }
        await waitForSettle();
        // Final-answer pass: the answer is only final once a full confirm window
        // passes with NO new sentences. If anything arrives during confirms we
        // settle again and reconfirm, so a slow tail of answer N can never be
        // misattributed to question N+1 (which we only send after this passes).
        for (;;) {
          const snapshot = sentences.length;
          await waitForConfirm();
          if (sentences.length === snapshot) break;
          await waitForSettle();
        }
        const answerText = sentences.join(" ").trim();
        const latencyMs = firstFrameAt !== null ? firstFrameAt - sentAt : null;
        const srcTag = ctxFileIds.length ? ` [src: ${ctxFileIds.join(", ")}]` : "";
        const srcKeyTag = ctxSourceKeys.size ? ` [via: ${[...ctxSourceKeys].join(", ")}]` : "";
        console.log(
          `[${session.session_id}]   ${answerText.length > 0 ? "✓" : "✗ no reply"}` +
            `${latencyMs !== null ? ` after ${latencyMs}ms` : ""}${srcTag}${srcKeyTag} → ${answerText.slice(0, 80) || "(empty)"}`
        );
        outcomes.push({
          question_id: m.question_id,
          question: m.question,
          answerText,
          responded: answerText.length > 0,
          latencyMs,
          sessionIdFromServer,
          error: answerText.length === 0 ? fatalError || turnError || "no reply" : null,
          fileIds: [...ctxFileIds],
          loadedFiles: [...ctxLoadedFiles],
          playId: ctxPlayId,
          sourceKeys: [...ctxSourceKeys],
          sawSource: ctxSawSource,
        });
        if (ws.readyState !== WebSocket.OPEN) break;
        await new Promise((r) => setTimeout(r, WS_INTER_TURN_MS));
      }
    }

    // Socket is OPEN already (connectWithRetry guarantees it) — handshake and
    // run the turns directly. Connection-open failures are handled above by the
    // retry loop; mid-session drops are covered by the hard turn timeouts.
    try {
      if (BROWSER_CHAT) {
        console.log(`[${session.session_id}] web chat open (agentId=${agentId || "<empty>"}) — the page sent its own handshake`);
        runTurns()
          .catch((e) => {
            fatalError = `runner error: ${(e as Error).message}`;
          })
          .finally(finish);
        return;
      }
      const hs = handshakeFor(session, agentId, token);
      ws.send(JSON.stringify(hs));
      ws.send(JSON.stringify({ type: "session", sessionId: session.session_id }));
      // Field names only for secrets — never log the token value.
      console.log(
        `[${session.session_id}] ws open → handshake sent (agentId=${agentId || "<empty>"}, ` +
          `fields: ${Object.keys(hs).join(", ")})`
      );
    } catch (e) {
      fatalError = `handshake send failed: ${(e as Error).message}`;
      settled = true;
      resolve(
        session.messages.map((m) => ({
          question_id: m.question_id,
          question: m.question,
          answerText: "",
          responded: false,
          latencyMs: null,
          sessionIdFromServer: null,
          error: fatalError,
        }))
      );
      return;
    }
    runTurns()
      .catch((e) => {
        fatalError = `runner error: ${(e as Error).message}`;
      })
      .finally(finish);

    function finish(): void {
      for (const m of session.messages) {
        if (!outcomes.find((o) => o.question_id === m.question_id)) {
          outcomes.push({
            question_id: m.question_id,
            question: m.question,
            answerText: "",
            responded: false,
            latencyMs: null,
            sessionIdFromServer,
            error: fatalError || "not attempted (connection closed early)",
          });
        }
      }
      settled = true;
      let closing: unknown;
      try {
        // Close like the web chat's End button: Zilla only saves the conversation
        // (history + DB) on 1000 "client_hangup"; a bare close() is treated as a
        // drop and never shows up.
        closing = ws.close(1000, "client_hangup");
      } catch {
        /* already closing */
      }
      // Browser chat returns a promise that settles once its tab is closed —
      // hold the pool slot until then so tabs never pile up. ws returns void.
      Promise.resolve(closing).finally(() => resolve(outcomes));
    }
  });
}

function buildTranscript(outcomes: TurnOutcome[]): Array<{ speaker: string; text: string }> {
  const t: Array<{ speaker: string; text: string }> = [];
  for (const o of outcomes) {
    t.push({ speaker: "customer", text: o.question });
    t.push({ speaker: "agent", text: o.responded ? o.answerText : "" });
  }
  return t;
}

// Stagger session starts inside a batch so the proxy isn't hit by a burst of
// simultaneous WS handshakes (each session also retries on open failure).
async function sessionWithStagger(session: Session): Promise<SessionResult> {
  await sleep(Math.round(Math.random() * WS_CONNECT_STAGGER_MS));
  return runSession(session);
}

async function runSession(session: Session): Promise<SessionResult> {
  await waitForRam();
  const agentId = agentIdFor(session);
  if (!agentId) {
    console.warn(
      `  [${session.session_id}] no agent id for language "${session.language}" ` +
        `(ZILLA_AGENT_ID_${session.language.toUpperCase()} unset) — handshake will send an empty agentId.`
    );
  }
  const started = Date.now();
  let outcomes = await runSessionOverWs(session, agentId);
  const wallMs = Date.now() - started;

  // A session that never started (backend rejected the MCP/session request
  // before any turn) produces a full batch of empty outcomes with no
  // conversation id — indistinguishable per-outcome from a real run, but its
  // signature is "0 replies + no sessionIdFromServer anywhere". Retry the
  // session from scratch (fresh socket + handshake) to ride out the transient.
  const neverStarted =
    outcomes.every((o) => !o.responded) && outcomes.every((o) => !o.sessionIdFromServer);
  if (neverStarted && outcomes.length > 0 && WS_SESSION_ATTEMPTS > 0) {
    const sessionAttempts = Math.max(WS_SESSION_ATTEMPTS, 1);
    for (let a = 1; a <= sessionAttempts; a++) {
      const reasonErr = outcomes.find((o) => o.error)?.error || "session request failed";
      console.warn(
        `  [${session.session_id}] session not started (attempt ${a}/${sessionAttempts}): ${reasonErr}` +
          ` — retrying the whole session...`
      );
      await sleep(Math.round(Math.random() * WS_CONNECT_STAGGER_MS) + 1000);
      outcomes = await runSessionOverWs(session, agentId);
      const againEmpty = outcomes.every((o) => !o.responded) && outcomes.every((o) => !o.sessionIdFromServer);
      if (!againEmpty) break;
    }
  }

  const checks: Check[] = outcomes.map((o) => ({
    clip: o.question_id,
    responded: o.responded,
    latencyMs: o.latencyMs,
    answerText: o.answerText,
    error: o.error || null,
  }));
  const replies = checks.filter((c) => c.responded).length;
  const passed = checks.length === session.messages.length && checks.every((c) => c.responded);
  const firstError = outcomes.find((o) => o.error)?.error || null;
  const reason = passed ? "ok" : firstError || `only ${replies}/${session.messages.length} turns answered`;
  const conversationId = outcomes.find((o) => o.sessionIdFromServer)?.sessionIdFromServer || null;

  const latencies = checks.map((c) => c.latencyMs).filter((n): n is number => n !== null);
  const maxMs = latencies.length ? Math.max(...latencies) : null;
  const avgMs = latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null;

  const outDir = path.join(RUNS_DIR, session.session_id);
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const sourceFilesByTurn = outcomes.map((o, i) => ({
      turn: i + 1,
      question_id: o.question_id,
      file_ids: o.fileIds || [],
      loaded_files: o.loadedFiles || [],
      play_id: o.playId || null,
      source_keys: o.sourceKeys || [],
      saw_source_frame: o.sawSource === true,
    }));
  const sourceFilesUsed = [
    ...new Set([
      ...sourceFilesByTurn.flatMap((r) => r.file_ids),
      ...sourceFilesByTurn.flatMap((r) => r.loaded_files),
    ]),
  ].sort();
  const summary = {
    passed,
    reason,
    agentId,
    conversationId,
    env: { appUrl: process.env.APP_URL || "" },
    checks,
    flags: { zillaReply: replies > 0, transcriptSaved: true, recordingUrl: false },
    latency: { maxMs, avgMs },
    transcriptMatch: {
      result: "N/A",
      reason: BROWSER_CHAT ? "web chat run — answers read from the page's socket" : "direct WebSocket run — no browser transcript to compare",
    },
    liveTranscript: buildTranscript(outcomes),
    ...(sourceFilesUsed.length ? { sourceFilesUsed } : {}),
    ...(sourceFilesByTurn.length ? { sourceFilesByTurn } : {}),
  };
  fs.writeFileSync(path.join(outDir, `summary-${stamp}.json`), JSON.stringify(summary, null, 2));

  console.log(
    `${passed ? "PASS" : "FAIL"}  ${session.session_id.padEnd(12)} ` +
      `${replies}/${session.messages.length} replies  avg ${avgMs ?? "-"}ms` +
      `${passed ? "" : `  (${reason})`}`
  );

  return {
    session_id: session.session_id,
    language: session.language,
    agent_id: agentId,
    turns: session.messages.length,
    passed,
    reason,
    replies,
    wallMs,
    conversationId,
    callUrl: "",
    flags: { zillaReply: replies > 0, transcriptSaved: true, recordingUrl: false },
    latencyMs: { max: maxMs, avg: avgMs },
    transcriptMatch: "N/A",
  };
}

async function pool<T>(tasks: Array<() => Promise<T>>, limit: number): Promise<T[]> {
  const results = new Array<T>(tasks.length);
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await tasks[i]();
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, tasks.length)) }, worker));
  return results;
}

async function main(): Promise<void> {
  // --file may repeat: sessions from every file run as one pool / one report.
  const fileArgs = argAll("file");
  const sessionsPaths = fileArgs.length ? fileArgs.map((f) => path.resolve(ROOT, f)) : [SESSIONS_PATH];

  // Refresh the WS token BEFORE opening any connection when asked to. Without
  // this the runner only ever uses the WS_TOKEN captured at startup, which
  // goes stale (HTTP 401 "Wrong authentication token").
  if (process.argv.includes("--auto-token") || process.env.AUTO_TOKEN === "1") {
    await refreshToken();
  }

  const missingPath = sessionsPaths.find((p) => !fs.existsSync(p));
  if (missingPath) {
    console.error(`No sessions file found at ${missingPath} — run build-sessions first.`);
    process.exitCode = 1;
    return;
  }
  if (!WS_URL && !BROWSER_CHAT) {
    console.error(`WS_URL is not set in .env — see ZIILA_WEBSOCKET_INTEGRATION.pdf for the expected format.`);
    process.exitCode = 1;
    return;
  }

  let sessions: Session[] = loadSessions(sessionsPaths);
  const only = arg("sessions", "");
  if (only) {
    const langs = only.split(",").map((x) => x.trim().toLowerCase());
    const langSet = new Set(langs);
    const isLang = langs.every((l) => l === "ar" || l === "en");
    if (isLang) {
      sessions = sessions.filter((s) => langSet.has(s.language));
    } else {
      const want = new Set(only.split(",").map((x) => x.trim()));
      sessions = sessions.filter((s) => want.has(s.session_id));
    }
  }
  if (!sessions.length) {
    console.error("No sessions to run (--sessions matched none).");
    process.exitCode = 1;
    return;
  }

  const sessionsPerRun = parseInt(arg("sessions-per-run", ""), 10) || parseInt(process.env.SESSIONS_PER_RUN || "0", 10);
  if (sessionsPerRun > 0 && sessionsPerRun < sessions.length) {
    sessions = sessions.slice(0, sessionsPerRun);
  }

  const totalARArg = parseInt(arg("total-ar", ""), 10) || 0;
  const totalENArg = parseInt(arg("total-en", ""), 10) || 0;
  if (totalARArg > 0) {
    const arSessions = sessions.filter((s) => s.language === "ar");
    const keepAR = new Set(arSessions.slice(0, totalARArg).map((s) => s.session_id));
    sessions = sessions.filter((s) => s.language !== "ar" || keepAR.has(s.session_id));
  }
  if (totalENArg > 0) {
    const enSessions = sessions.filter((s) => s.language === "en");
    const keepEN = new Set(enSessions.slice(0, totalENArg).map((s) => s.session_id));
    sessions = sessions.filter((s) => s.language !== "en" || keepEN.has(s.session_id));
  }

  const concAR = Math.max(parseInt(arg("concurrent-ar", ""), 10) || CONCURRENT_AR || 1, 1);
  const concEN = Math.max(parseInt(arg("concurrent-en", ""), 10) || CONCURRENT_EN || 1, 1);

  // --repeat N: run every selected session N times total (1 = as-is, 0 = same).
  // Each repeat gets a fresh session_id suffix ("#2", "#3", ...) so the new
  // handshake/call is a distinct session on Ziila's side and the results,
  // output folders and the capture/export step stay unambiguous.
  const repeat = Math.max(parseInt(arg("repeat", ""), 10) || 1, 1);
  const repeatSuffix = (s: Session, r: number): Session =>
    r === 1 ? s : { ...s, session_id: `${s.session_id}#${r}` };

  const arQueue = sessions.filter((s) => s.language === "ar");
  const enQueue = sessions.filter((s) => s.language === "en");
  // Effective concurrency: never run more calls per language than it has
  // sessions, even if the dashboard sent a concurrent-en for a language we're
  // not running (Arabic-only still sends --concurrent-en 3, which must not
  // turn into 3 idle AR-slots + 3 EN-slots = 6 parallel AR calls).
  const effAR = Math.min(concAR, arQueue.length);
  const effEN = Math.min(concEN, enQueue.length);
  const maxConc = (effAR + effEN) || 1;
  // Repeat cycles are the OUTER loop: [s1..sN, s1#2..sN#2, ...]. The first
  // window (slice 0..concAR) is then all base sessions, and the #N cycle only
  // starts after that cycle's sessions finish — never alongside their originals.
  const arQueueR = Array.from({ length: repeat }, (_, r) => r + 1).flatMap((r) => arQueue.map((s) => repeatSuffix(s, r)));
  const enQueueR = Array.from({ length: repeat }, (_, r) => r + 1).flatMap((r) => enQueue.map((s) => repeatSuffix(s, r)));
  const totalCalls = arQueueR.length + enQueueR.length;

  const connKind = BROWSER_CHAT ? "browser-chat" : arg("url", "") ? "relay" : "direct";
  console.log(
    `Running ${totalCalls} session call(s) (${arQueueR.length} AR + ${enQueueR.length} EN, repeat=${repeat}) over ` +
      (BROWSER_CHAT
        ? `the web chat page (${process.env.APP_URL || ""})`
        : `${connKind} WebSocket (${WS_URL.replace(/\/[^/]+$/, "/***")}) mode=${WS_MODE}`) +
      ` — conc AR=${effAR} + EN=${effEN} (max ${maxConc})...`
  );

  if (BROWSER_CHAT) await startBrowserChat();
  const started = Date.now();
  const results: SessionResult[] = [];

  // Sliding-window shared pool: total in-flight calls never exceed
  // maxConcurrent = effective AR + effective EN. The initial window starts
  // with up to concAR AR calls + concEN EN calls, then every finished call
  // (AR or EN) is immediately replaced by the next waiting one from EITHER
  // language — a language that runs out frees its slots to the other. The
  // total number of concurrent calls stays fixed the whole run.
  const taskList = [
    ...arQueueR.slice(0, effAR),
    ...enQueueR.slice(0, effEN),
    ...arQueueR.slice(effAR),
    ...enQueueR.slice(effEN),
  ];
  const done = await pool(taskList.map((s) => (): Promise<SessionResult> => sessionWithStagger(s)), maxConc);
  if (BROWSER_CHAT) await stopBrowserChat();
  results.push(...done);
  for (const r of done) {
    console.log(
      `    ${r.passed ? "PASS" : "FAIL"}  ${r.session_id}  ${r.replies}/${r.turns} replies  ` +
        `avg ${r.latencyMs.avg ?? "-"}ms${r.passed ? "" : `  (${r.reason})`}`
    );
  }

  results.sort((a, b) => a.session_id.localeCompare(b.session_id));
  const wallMs = Date.now() - started;

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const report = {
    stamp,
    startedAt: new Date().toISOString(),
    scheduling: {
      type: BROWSER_CHAT ? "sliding-browser-chat" : arg("url", "") ? "sliding-relay" : "sliding-ws",
      concurrentAR: effAR,
      concurrentEN: effEN,
      maxConcurrent: maxConc,
      repeat,
      batches: 1,
    },
    selection: { shuffleSessions: false, sessionsPerRun: null, picked: results.length },
    sessions: results.length,
    passed: results.filter((r) => r.passed).length,
    failed: results.filter((r) => !r.passed).length,
    wallMs,
    results,
  };
  fs.mkdirSync(RUNS_DIR, { recursive: true });
  const reportPath = path.join(RUNS_DIR, `run-results-${stamp}.json`);
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));

  console.log("\n===== WS SESSION RUN SUMMARY =====");
  console.log(`sessions: ${report.sessions}  passed ${report.passed}  failed ${report.failed}`);
  for (const r of results) {
    console.log(
      `  ${r.passed ? "PASS" : "FAIL"}  ${r.session_id}  ${r.replies}/${r.turns} replies  ` +
        `avg ${r.latencyMs.avg ?? "-"}ms${r.passed ? "" : `  (${r.reason})`}`
    );
  }
  console.log(`wall clock: ${(wallMs / 1000).toFixed(1)}s`);
  console.log(`report: ${path.relative(ROOT, reportPath)}`);

  if (report.failed > 0) process.exitCode = 1;
}

main().catch((e: Error) => {
  console.error(`[session-runner-ws] FAIL: ${e.message}`);
  process.exitCode = 1;
});
