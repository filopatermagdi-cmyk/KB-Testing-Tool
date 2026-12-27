/*
 * browser_chat.ts - "Browser (Chat)" transport for run_sessions_ws.ts.
 *
 * Drives the real Zilla web chat (Agents -> Test -> /agents/shopping-assistant/<id>,
 * which embeds the ziila-shopping app in an iframe) instead of opening our own
 * WebSocket. The page does its own handshake (agentId + agentConfig +
 * chatType ...); we only type questions and listen to the page's relay socket.
 *
 * BrowserChatSocket mimics the parts of a `ws` WebSocket the runner uses
 * (on message/error/close, send, readyState, close), so all turn timing,
 * retries and reporting in run_sessions_ws.ts work unchanged:
 *   send({"text": q})  -> type q into the chat box + Enter (other sends are ignored:
 *                         the page already sent its own handshake)
 *   "message"          <- every text frame the page's socket receives
 *   close()            -> click End + confirm (the page closes with 1000 "client_hangup")
 *
 * One Chromium + one login per run; each session gets its own browser context.
 * Labels are matched in Arabic and English. Set BROWSER_CHAT_HEADED=1 to watch.
 */
import { EventEmitter } from "events";
import type { Browser, BrowserContext, FrameLocator, Page, WebSocket as PwSocket } from "playwright";

const OPEN = 1;
const CLOSED = 3;

const CHAT_PATH = process.env.BROWSER_CHAT_PATH || "{locale}/agents/shopping-assistant/{agentId}";
const READY_MS = parseInt(process.env.BROWSER_CHAT_READY_MS || "", 10) || 45000;
const START_LABEL = /بدء محادثة جديدة|start (a )?new (conversation|chat)/i;
// The header End button (aria-label) and the confirm-dialog button share this
// name: AR "إنهاء المحادثة", EN "End chat".
const END_LABEL = /^\s*(إنهاء المحادثة|end (the )?(chat|conversation))\s*$/i;

let browser: Browser | null = null;
let storageState: Awaited<ReturnType<BrowserContext["storageState"]>> | null = null;
let locale = "/en";
const pendingCloses = new Set<Promise<void>>();

// Launch Chromium once and log in once; every session reuses the saved cookies.
export async function startBrowserChat(): Promise<void> {
  const appUrl = (process.env.APP_URL || "").replace(/\/+$/, "");
  const email = process.env.ZILLA_EMAIL || "";
  const password = process.env.ZILLA_PASSWORD || "";
  if (!appUrl || !email || !password) throw new Error("APP_URL, ZILLA_EMAIL, ZILLA_PASSWORD must be set for browser chat");
  const { chromium } = await import("playwright");
  browser = await chromium.launch({ headless: process.env.BROWSER_CHAT_HEADED !== "1" });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  page.setDefaultTimeout(30_000);
  const loginPath = (process.env.LOGIN_PATH || "{locale}/auth/login").replace("{locale}", process.env.APP_LOCALE || "en");
  console.log(`[browser-chat] logging in to ${appUrl}/${loginPath} ...`);
  await page.goto(`${appUrl}/${loginPath}`, { waitUntil: "domcontentloaded" });
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[type="password"]').fill(password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u: URL) => !u.pathname.includes("/auth/login"), { timeout: 30_000 });
  const seg = new URL(page.url()).pathname.split("/").filter(Boolean);
  locale = /^[a-z]{2}$/.test(seg[0] || "") ? `/${seg[0]}` : "";
  storageState = await ctx.storageState();
  await ctx.close();
  console.log("[browser-chat] ✓ logged in");
}

// Wait for every session's End/close to finish, then close Chromium.
export async function stopBrowserChat(): Promise<void> {
  await Promise.allSettled([...pendingCloses]);
  await browser?.close().catch(() => {});
  browser = null;
}

export class BrowserChatSocket extends EventEmitter {
  readyState = OPEN;
  private queue: Buffer[] = [];
  private typing: Promise<unknown> = Promise.resolve();

  constructor(
    private ctx: BrowserContext,
    private page: Page,
    private chat: FrameLocator,
    socket: PwSocket,
    early: string[]
  ) {
    super();
    // Frames that arrived before the runner attached its handler (the welcome)
    // are queued and flushed once a "message" listener exists.
    this.queue = early.map((s) => Buffer.from(s));
    socket.on("framereceived", (e) => {
      if (typeof e.payload !== "string") return;
      this.deliver(Buffer.from(e.payload));
    });
    socket.on("socketerror", (err) => this.emit("error", new Error(String(err))));
    socket.on("close", () => this.markClosed());
    page.on("close", () => this.markClosed());
  }

  on(event: string | symbol, listener: (...args: any[]) => void): this {
    super.on(event, listener);
    if (event === "message" && this.queue.length) {
      const q = this.queue;
      this.queue = [];
      setImmediate(() => q.forEach((b) => this.emit("message", b)));
    }
    return this;
  }

  private deliver(b: Buffer): void {
    if (this.listenerCount("message")) this.emit("message", b);
    else this.queue.push(b);
  }

  private markClosed(): void {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    this.emit("close");
  }

  send(data: string): void {
    if (this.readyState !== OPEN) throw new Error("browser chat is closed");
    let msg: any;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (typeof msg?.text !== "string") return; // handshake/session: the page already did its own
    const input = this.chat.locator('textarea, input[type="text"]').first();
    this.typing = this.typing.then(async () => {
      try {
        await input.fill(msg.text);
        await input.press("Enter");
      } catch (e) {
        this.emit("error", new Error(`could not type question: ${(e as Error).message.split("\n")[0]}`));
      }
    });
  }

  // End the conversation the way a user does (End -> confirm), then drop the context.
  // Returns when the tab is really gone, so the runner can hold the pool slot
  // until then (open tabs never exceed the concurrency).
  close(): Promise<void> {
    const done = (async () => {
      try {
        if (this.readyState === OPEN) {
          await this.typing;
          await this.chat.getByRole("button", { name: END_LABEL }).first().click({ timeout: 10_000 });
          // The confirm dialog is rendered by the OUTER page (it dims the whole app), not the iframe.
          await this.page.getByRole("button", { name: END_LABEL }).last().click({ timeout: 10_000 });
          const deadline = Date.now() + 5000;
          while (this.readyState === OPEN && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
          console.log(`[browser-chat] conversation ended via End${this.readyState === OPEN ? " (socket still open — closing page)" : ""}`);
        }
      } catch (e) {
        // End UI missing/changed — closing the context still drops the socket
        console.warn(`[browser-chat] End button failed (${(e as Error).message.split("\n")[0]}) — closing the page instead`);
      } finally {
        await this.ctx.close().catch(() => {});
        this.markClosed();
      }
    })();
    pendingCloses.add(done);
    done.finally(() => pendingCloses.delete(done));
    return done;
  }
}

// Open the agent's web chat in a fresh context, click "start new conversation",
// and resolve once the page's relay socket is open and the chat box is visible.
export async function openBrowserChat(agentId: string): Promise<BrowserChatSocket> {
  if (!browser || !storageState) throw new Error("browser chat not started");
  const appUrl = (process.env.APP_URL || "").replace(/\/+$/, "");
  const ctx = await browser.newContext({ storageState, viewport: { width: 1280, height: 900 } });
  console.log(`[browser-chat] tabs open: ${browser.contexts().length}`);
  try {
    const page = await ctx.newPage();
    page.setDefaultTimeout(30_000);
    const early: string[] = [];
    const socketP = new Promise<PwSocket>((resolve) => {
      page.on("websocket", (ws) => {
        ws.on("framereceived", (e) => {
          if (typeof e.payload === "string") early.push(e.payload);
        });
        resolve(ws);
      });
    });
    const url = `${appUrl}${CHAT_PATH.replace("{locale}", locale).replace("{agentId}", agentId)}`;
    await page.goto(url, { waitUntil: "domcontentloaded" });
    const chat = page.frameLocator('iframe[src*="ziila-shopping"]');
    const start = chat.getByRole("button", { name: START_LABEL }).first();
    await start.waitFor({ state: "visible", timeout: READY_MS });
    await start.click();
    const socket = await Promise.race([
      socketP,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("chat socket did not open")), READY_MS)),
    ]);
    await chat.locator('textarea, input[type="text"]').first().waitFor({ state: "visible", timeout: READY_MS });
    // The early-frame listener stays attached; hand its frames over and stop collecting.
    const s = new BrowserChatSocket(ctx, page, chat, socket, early.splice(0));
    socket.on("framereceived", () => early.splice(0));
    return s;
  } catch (e) {
    await ctx.close().catch(() => {});
    throw new Error(`browser chat did not start: ${(e as Error).message.split("\n")[0]}`);
  }
}
