import http from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

const root = "/opt/nexus-web-releases";
const stateFile = root + "/active.json";
const controlSocket = "/tmp/nexus-web-release.sock";
const baseline = process.env.NQ_RELEASE_ID;
const valid = value => typeof value === "string" && /^[a-z0-9][a-z0-9.-]{0,50}$/.test(value);
const config = id => id === baseline ? "/app/dist/server/wrangler.json" : root + "/" + id + "/server/wrangler.json";
let state;
try { state = JSON.parse(await readFile(stateFile, "utf8")); }
catch (error) { if (error.code !== "ENOENT") throw error; state = { active: baseline, previous: null }; }
if (!valid(state.active)) throw Error("Invalid active release");
let port = 3011;
let child, candidate, switching = false, closing = false, draining = true, inFlight = 0;
const waiting = new Set();
const socketOptions = { host: "127.0.0.1" };
const server = http.createServer((req, res) => {
  function forward() {
    if (res.destroyed) return;
    inFlight++;
    const upstream = http.request({ ...socketOptions, port, method: req.method, path: req.url, headers: req.headers }, reply => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
      reply.on("error", () => res.destroy());
    });
    upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    res.once("close", () => { upstream.destroy(); inFlight--; });
    req.pipe(upstream);
  }
  if (!draining) return forward();
  if (waiting.size >= 256) { res.writeHead(503); res.end(); return; }
  waiting.add(forward);
  res.once("close", () => waiting.delete(forward));
});
function resume() {
  draining = false;
  for (const forward of waiting) forward();
  waiting.clear();
}
function spawnWorker(id, targetPort) {
  const proc = spawn(process.execPath, ["/app/deploy/app-supervisor.mjs"], { stdio: "inherit", env: {
    ...process.env, HOST: "127.0.0.1", PORT: String(targetPort), NQ_WEB_GATE: "/tmp/nexus-active-port", NQ_WEB_RELEASE: id, NQ_WRANGLER_CONFIG: config(id),
  } });
  proc.once("exit", () => { if (proc === child && !switching && !closing) process.exit(1); });
  return proc;
}
async function stop(proc = child, targetPort = port) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = once(proc, "exit");
  proc.kill("SIGTERM");
  await exited;
  // Wait until the old workerd has released its listener before reusing D1.
  for (let n = 0; n < 100; n++) {
    try { const r = await fetch("http://127.0.0.1:" + targetPort + "/api/system/release", { signal: AbortSignal.timeout(500) }); await r.body?.cancel(); }
    catch { return; }
    await delay(50);
  }
  throw Error("Previous worker still listening");
}
async function ready(id, targetPort, checkDatabase = true) {
  const origin = "http://127.0.0.1:" + targetPort;
  for (let n = 0; n < 180; n++) {
    try {
      const get = path => fetch(origin + path, { signal: AbortSignal.timeout(1500) });
      const version = await get("/api/system/release");
      if (version.ok && (await version.json()).releaseId === id) {
        if (!checkDatabase) return;
        const auth = await get("/api/auth/status");
        if (auth.status === 401 && (await auth.json()).status === "LOGIN_REQUIRED") return;
      }
    } catch {}
    await delay(200);
  }
  throw Error("Release or database readiness failed");
}
async function activate(id) {
  if (!valid(id)) throw Error("Invalid release");
  if (id === state.active) return;
  await readFile(config(id));
  const old = state.active;
  // The release script verifies the bundle in an isolated container.
  // A retained previous release can be restored directly.
  if (id !== state.previous) {
    const receipt = JSON.parse(await readFile(root + "/" + id + "/verified.json", "utf8"));
    if (receipt.release !== id) throw Error("Candidate verification missing");
  }
  const nextPort = port === 3011 ? 3012 : 3011;
  candidate = spawnWorker(id, nextPort);
  try {
    // This endpoint has no D1 binding access. Only the active supervisor may
    // call runtime-control. Production DB ownership transfers after stop().
    await ready(id, nextPort, false);
    draining = true;
    const deadline = Date.now() + 10000;
    while (inFlight && Date.now() < deadline) await delay(25);
    if (inFlight) throw Error("Busy requests still running; old version retained");
    await stop();
    try {
      await ready(id, nextPort);
      const next = { active: id, previous: old };
      await writeFile(stateFile + ".tmp", JSON.stringify(next), { mode: 0o600 });
      await rename(stateFile + ".tmp", stateFile);
      port = nextPort;
      child = candidate;
      candidate = undefined;
      state = next;
      await writeFile("/tmp/nexus-active-port", String(port));
    } catch (error) {
      await stop(candidate, nextPort);
      candidate = undefined;
      child = spawnWorker(old, port);
      await ready(old, port).catch(() => process.exit(1));
      throw error;
    }
  } finally {
    if (candidate) { await stop(candidate, nextPort); candidate = undefined; }
    if (child.exitCode !== null || child.signalCode !== null) process.exit(1);
    resume();
  }
}
await writeFile("/tmp/nexus-active-port", String(port));
child = spawnWorker(state.active, port);
await ready(state.active, port);
resume();
server.listen(Number(process.env.PORT || 3000), "0.0.0.0");
await rm(controlSocket, { force: true });
process.umask(0o077);
const admin = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/status") return res.end(JSON.stringify(state));
  const id = req.url?.slice(1);
  if (req.method !== "POST" || !valid(id) || switching || closing) { res.writeHead(409); res.end(); return; }
  switching = true;
  try { await activate(id); res.end(JSON.stringify(state)); }
  catch (err) { res.writeHead(503); res.end(err.message); }
  finally { switching = false; }
});
admin.listen(controlSocket);
process.on("SIGTERM", async () => { closing = true; server.close(); admin.close(); await stop(); process.exit(0); });
