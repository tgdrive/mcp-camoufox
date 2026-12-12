import { BrowserWorker } from "./worker-client.js";
import { SessionGet } from "./session-get.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { createHash, timingSafeEqual, randomUUID } from "node:crypto";
import { mkdtemp, rm, mkdir, symlink, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { PKG_VERSION } from "./helpers.js";
import { scrubErrorText } from "./redact.js";
import { camoufoxInstall } from "./install.js";
import { processesOnProfile } from "./lifecycle.js";
const restRequest = z.discriminatedUnion("cmd", [
    z.object({ cmd: z.literal("sessions.create") }).strict(),
    z.object({ cmd: z.literal("sessions.list") }).strict(),
    z.object({ cmd: z.literal("sessions.destroy"), session: z.string().uuid() }).strict(),
    z.object({
        cmd: z.literal("request.get"),
        url: z.url().refine(value => /^https?:\/\//i.test(value)),
        session: z.string().uuid().optional(),
        maxTimeout: z.number().int().min(5000).max(180000).default(60000),
    }).strict(),
    z.object({
        cmd: z.literal("request.fetch"),
        url: z.url().refine(value => /^https?:\/\//i.test(value)),
        session: z.string().uuid().optional(),
        method: z.string().default("GET"),
        headers: z.record(z.string(), z.string()).default({}),
        body: z.string().default(""),
        maxTimeout: z.number().int().min(1000).max(120000).default(30000),
    }).strict(),
]);
// The parent serializes tool execution because native mouse/X11 focus is global.
export async function startHttp() {
  const token = process.env.MCP_CAMOUFOX_API_KEY;
  if (!token || token.length < 24) throw new Error("MCP_CAMOUFOX_API_KEY must contain at least 24 characters");
  const digest = (s: string) => createHash("sha256").update(s).digest();
  const expected = digest(`Bearer ${token}`);
  const origins = new Set((process.env.MCP_CAMOUFOX_ALLOWED_ORIGINS || "").split(",").filter(Boolean));
  const desktopHome = process.env.MCP_CAMOUFOX_DESKTOP_HOME;
  if (desktopHome && !isAbsolute(desktopHome)) throw new Error("MCP_CAMOUFOX_DESKTOP_HOME must be absolute");
  type Worker = {
    client: BrowserWorker; home: string; persistent: boolean;
    touched: number; busy: number; closed: boolean;
    getter?: SessionGet;
  };
  type McpSession = {
    worker: Worker; server: Server; transport: WebStandardStreamableHTTPServerTransport;
    touched: number; busy: number;
  };
  const rest = new Map<string, Worker>(), mcp = new Map<string, McpSession>();
  const workers = new Set<Worker>();
  let tail: Promise<unknown> = Promise.resolve(), queued = 0, creating = 0, stopping = false;
  async function closeSession(id: string) {
    const session = mcp.get(id);
    if (!session) return;
    mcp.delete(id);
    await session.server.close().catch(() => {});
    if (!session.worker.persistent) await close(session.worker);
  }
  async function close(worker: Worker) {
    if (worker.closed) return;
    worker.closed = true;
    for (const [id, value] of rest) if (value === worker) rest.delete(id);
    for (const [id, session] of mcp) if (session.worker === worker) await closeSession(id);
    await worker.client.close().catch(() => {});
    if (!worker.persistent) {
      const profiles = await readdir(join(worker.home, ".camoufox-mcp")).catch(() => []);
      if (!profiles.some(profile => processesOnProfile(join(worker.home, ".camoufox-mcp", profile)).length))
        await rm(worker.home, { recursive: true, force: true });
      else console.error("[http] Preserving temporary profile: browser process still running");
    }
    workers.delete(worker);
  }
  async function createWorker(persistentHome?: string) {
    if (stopping || workers.size + creating >= 8) throw new Error("Session capacity reached");
    creating++;
    let home: string | undefined;
    try {
      home = persistentHome ?? await mkdtemp(join(tmpdir(), "mcp-camoufox-session-"));
      await mkdir(join(home, ".cache"), { recursive: true, mode: 0o700 });
      const install = await camoufoxInstall();
      try {
        await symlink(process.env.CAMOUFOX_INSTALL_DIR || install.dir, join(home, ".cache", "camoufox"));
      } catch (error) {
        if (!persistentHome || (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    } catch (error) {
      if (home && !persistentHome) await rm(home, { recursive: true, force: true });
      throw error;
    } finally { creating--; }
    const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] =>
      entry[1] !== undefined && !["MCP_CAMOUFOX_API_KEY", "MCP_CAMOUFOX_DESKTOP_HOME"].includes(entry[0])));
    const client = new BrowserWorker({
      ...env, HOME: home, XDG_CACHE_HOME: join(home, ".cache"),
      ...(persistentHome ? { MCP_CAMOUFOX_DESKTOP_HOME: persistentHome } : {}),
    });
    const worker: Worker = { client, home, persistent: !!persistentHome, touched: Date.now(), busy: 0, closed: false };
    workers.add(worker);
    try { await worker.client.connect(); }
    catch (error) { await close(worker); throw error; }
    return worker;
  }
  const CONCURRENT_SAFE = new Set(["browser_fetch"]);
  async function call(worker: Worker, name: string, args: Record<string, unknown>, signal?: AbortSignal) {
    if (queued >= 64) throw new Error("Request queue is full");
    queued++; worker.busy++;
    const enqueued = Date.now();
    const run = async () => {
      if (worker.closed) throw new Error("Session is closed");
      signal?.throwIfAborted();
      if (Date.now() - enqueued > 30000) throw new Error("Queue wait exceeded 30 seconds");
      try {
        // A disconnected MCP client must not cancel an in-flight desktop operation
        // and let the next queued operation run beside it.
        const result = await worker.client.callTool({ name, arguments: args }, {
          timeout: 200000, signal: worker.persistent ? undefined : signal,
        });
        if (!worker.persistent && result.isError && JSON.stringify(result.content).includes("so it was abandoned")) await close(worker);
        return result;
      } catch (error) {
        // Admission failures are not worker failures: never tear down other calls.
        if (!worker.persistent && !/Worker is busy|Fetch capacity reached/.test(String(error))) await close(worker);
        throw error;
      }
    };
    const work = CONCURRENT_SAFE.has(name) ? run() : tail.then(run);
    if (!CONCURRENT_SAFE.has(name)) tail = work.catch(() => {});
    try { return await work; }
    finally { queued--; worker.busy--; worker.touched = Date.now(); }
  }
  const desktop = desktopHome ? await createWorker(desktopHome) : undefined;
  if (desktop) {
    try {
      const launch = await call(desktop, "browser_launch", {});
      if (launch.isError) throw new Error(JSON.stringify(launch.content));
    } catch (error) {
      await close(desktop);
      throw error;
    }
  }
  const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
  const listener = Bun.serve({
    hostname: process.env.MCP_CAMOUFOX_HOST || "127.0.0.1",
    port: Number(process.env.MCP_CAMOUFOX_PORT || 9377),
    idleTimeout: 255,
    maxRequestBodySize: 1024 * 1024,
    async fetch(request) {
      if (!timingSafeEqual(expected, digest(request.headers.get("authorization") || "")))
        return json({ error: "Unauthorized" }, 401);
      const origin = request.headers.get("origin");
      if (origin && !origins.has(origin)) return json({ error: "Origin not allowed" }, 403);
      const path = new URL(request.url).pathname;
      try {
        if (path === "/health" && request.method === "GET") return json({ status: "ok", version: PKG_VERSION });
        if (path === "/v1" && request.method === "POST") {
          const startTimestamp = Date.now();
          const parsed = restRequest.safeParse(await request.json());
          if (!parsed.success) return json({ status: "error", message: "Invalid or unsupported command/parameters" }, 400);
          const body = parsed.data;
          if (body.cmd === "sessions.create") {
            const id = randomUUID(); rest.set(id, await createWorker());
            return json({ status: "ok", session: id });
          }
          if (body.cmd === "sessions.list") return json({ status: "ok", sessions: [...rest.keys()] });
          if (body.cmd === "sessions.destroy") {
            const worker = rest.get(body.session);
            if (!worker) return json({ status: "error", message: "Unknown session" }, 404);
            if (worker.busy) return json({ status: "error", message: "Session is busy" }, 409);
            await close(worker);
            return json({ status: "ok" });
          }
          const worker = body.session ? rest.get(body.session) : await createWorker();
          if (!worker) return json({ status: "error", message: "Unknown session" }, 404);
          try {
            if (body.cmd === "request.fetch") {
              const result = await call(worker, "browser_fetch", { url: body.url, method: body.method, headers_json: JSON.stringify(body.headers || {}), body: body.body, timeout_ms: body.maxTimeout }, request.signal);
              const text = (result.content as Array<{ type: string; text?: string }>).find(c => c.type === "text")?.text || "";
              if (result.isError) return json({ status: "error", message: text, startTimestamp, endTimestamp: Date.now() }, 502);
              let solution: any;
              try { solution = JSON.parse(text); }
              catch { return json({ status: "error", message: "Invalid browser_fetch response", startTimestamp, endTimestamp: Date.now() }, 502); }
              const isJson = typeof solution.response !== "string";
              const respBody = isJson ? JSON.stringify(solution.response) : solution.response;
              const upstream = (solution.headers || {}) as Record<string, string>;
              const headers = new Headers();
              for (const [k, v] of Object.entries(upstream)) {
                if (/^(content-length|transfer-encoding|content-encoding|connection)$/i.test(k)) continue;
                try { headers.set(k, String(v)); } catch {}
              }
              if (isJson) headers.set("content-type", "application/json; charset=utf-8");
              else if (!headers.get("content-type")) headers.set("content-type", "text/plain; charset=utf-8");
              return new Response(respBody, { status: Number(solution.status) || 200, headers });
            }
            const invoke = async (name: string, args: Record<string, unknown>) => {
              const result = await call(worker, name, args);
              const text = (result.content as Array<{ type: string; text?: string }>).find(c => c.type === "text")?.text || "";
              if (result.isError) throw new Error(text);
              return JSON.parse(text);
            };
            worker.getter ??= new SessionGet(
              async url => {
                for (let attempt = 0; ; attempt++) {
                  try { return await invoke("browser_fetch", { url, timeout_ms: 90000 }); }
                  catch (error) {
                    // A challenge can finish with a delayed document reload.
                    // Retrying GET is safe; do not solve again for this race.
                    if (attempt >= 2 || !/Execution context was destroyed/.test(String(error))) throw error;
                    await new Promise(resolve => setTimeout(resolve, 500));
                  }
                }
              },
              async url => { await invoke("solve", { url, maxTimeout: 90000, reveal_values: true }); },
            );
            // Count requests waiting for shared recovery as busy too.
            worker.busy++;
            try {
              const solution = await worker.getter.get(body.url);
              return json({ status: "ok", message: "Request completed", solution, startTimestamp, endTimestamp: Date.now(), version: PKG_VERSION });
            } finally { worker.busy--; }
          } finally { if (!body.session) await close(worker); }
        }
        if (path === "/mcp") {
          const id = request.headers.get("mcp-session-id");
          let session = id ? mcp.get(id) : undefined;
          if (!session) {
            if (id) return json({ error: "Unknown session" }, 404);
            if (request.method !== "POST") return json({ error: "Initialize a session first" }, 400);
            const body = await request.clone().json();
            if (!isInitializeRequest(body)) return json({ error: "Initialize a session first" }, 400);
            const worker = desktop ?? await createWorker();
            const server = new Server({ name: "camoufox-browser", version: PKG_VERSION }, { capabilities: { tools: {} } });
            server.setRequestHandler(ListToolsRequestSchema, () => worker.client.listTools());
            server.setRequestHandler(CallToolRequestSchema, (req, extra) =>
              call(worker, req.params.name, req.params.arguments || {}, extra.signal));
            const transport = new WebStandardStreamableHTTPServerTransport({
              sessionIdGenerator: randomUUID, enableJsonResponse: true,
              onsessioninitialized: sessionId => { mcp.set(sessionId, current); },
              onsessionclosed: sessionId => { void closeSession(sessionId); },
            });
            const current: McpSession = { worker, server, transport, touched: Date.now(), busy: 0 };
            try { await server.connect(transport); }
            catch (error) {
              await server.close().catch(() => {});
              if (!worker.persistent) await close(worker);
              throw error;
            }
            session = current;
          }
          session.busy++;
          try { return await session.transport.handleRequest(request); }
          finally {
            session.busy--;
            session.touched = Date.now();
            if (!id && !session.transport.sessionId) {
              await session.server.close().catch(() => {});
              if (!session.worker.persistent) await close(session.worker);
            }
          }
        }
        return json({ error: "Not found" }, 404);
      } catch (error) {
        console.error("[http]", scrubErrorText(String(error)));
        return json({ status: "error", message: "Request failed; consult server diagnostics" }, 500);
      }
    },
  });
  const sweep = setInterval(() => {
    const cutoff = Date.now() - 15 * 60 * 1000;
    for (const [id, session] of mcp)
      if (!session.busy && session.touched < cutoff) void closeSession(id);
    for (const worker of rest.values())
      if (!worker.busy && worker.touched < cutoff) void close(worker);
  }, 60000);
  sweep.unref();
  async function shutdown(code: number) {
    if (stopping) return;
    stopping = true;
    clearInterval(sweep);
    await listener.stop(true);
    await Promise.allSettled([...workers].map(close));
    process.exit(code);
  }
  process.once("SIGTERM", () => { void shutdown(0); });
  process.once("SIGINT", () => { void shutdown(0); });
  if (desktop) void desktop.client.process.exited.then(() => shutdown(1));
  console.error(`[mcp-camoufox] Authenticated REST /v1 and MCP /mcp listening on ${listener.hostname}:${listener.port}`);
}
