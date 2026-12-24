import { dirname } from "node:path";
import { Miniflare } from "miniflare";
import { unstable_getMiniflareWorkerOptions } from "wrangler";

const host = process.env.HOST || "0.0.0.0";
const port = Number(process.env.PORT || 3000);
const configPath =
  process.env.NQ_WRANGLER_CONFIG || "/app/dist/server/wrangler.json";
const persistRoot =
  process.env.NQ_MINIFLARE_PERSIST_ROOT ||
  "/var/lib/nexus-quant/wrangler/state/v3/v3";
const envFile = process.env.NQ_RUNTIME_ENV_FILE || "/app/.runtime.env";

const { workerOptions, main, externalWorkers } =
  unstable_getMiniflareWorkerOptions(configPath, undefined, {
    // Wrangler's public type currently omits envFiles, but its runtime API
    // accepts the same env-file list used by `wrangler dev`.
    envFiles: [envFile],
  });

if (!main) {
  throw new Error("Production Worker entrypoint is missing");
}

// Explicit local binding only. Keep the server credentials file out of the build and worker.
if (process.env.NQ_LOCAL_KRAKEN_FILE) {
  if (host !== "127.0.0.1" || !process.env.NQ_KRAKEN_FUTURES_OWNER) {
    throw new Error("Kraken 本机账户要求绑定 127.0.0.1 并指定管理员");
  }
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(process.env.NQ_LOCAL_KRAKEN_FILE, "utf8");
  const entries = [...source.matchAll(/^.*kraken.*合约.*\r?\n[ \t]*公钥[：: \t]+([A-Za-z0-9_+/=-]+)[ \t]*\r?\n[ \t]*密钥[：: \t]+([A-Za-z0-9+/=]+)[ \t]*\r?$/gim)];
  if (entries.length !== 1) throw new Error("无法唯一识别 Kraken 合约密钥");
  if (process.env.NQ_KRAKEN_FORWARD_PORT) {
    const { localKrakenRead } = await import("./kraken-local-read.mjs");
    workerOptions.serviceBindings = {
      ...workerOptions.serviceBindings,
      KRAKEN_READ: localKrakenRead(Number(process.env.NQ_KRAKEN_FORWARD_PORT)),
      ...(process.env.NQ_KRAKEN_LIVE === "true" ? {
        KRAKEN_TRADE: localKrakenRead(Number(process.env.NQ_KRAKEN_FORWARD_PORT), true),
      } : {}),
    };
  }
  workerOptions.bindings = {
    ...workerOptions.bindings,
    NQ_KRAKEN_FUTURES_OWNER: process.env.NQ_KRAKEN_FUTURES_OWNER,
    NQ_KRAKEN_MAX_USD: process.env.NQ_KRAKEN_MAX_USD ?? "0",
    NQ_KRAKEN_FUTURES_KEY: entries[0][1],
    NQ_KRAKEN_FUTURES_SECRET: entries[0][2],
  };
}

// Hosted reads and authenticated order execution use separate transports.
if (!process.env.NQ_LOCAL_KRAKEN_FILE) {
  const { existsSync, readFileSync } = await import("node:fs");
  const path = "/run/kraken/flex.enc";
  if (existsSync(path)) {
    const { hostedKrakenRead, krakenDeskTransport } = await import("./kraken-local-read.mjs");
    workerOptions.serviceBindings = {
      ...workerOptions.serviceBindings,
      KRAKEN_READ: hostedKrakenRead,
      KRAKEN_DESK: (await import("./kraken-market.mjs")).marketDesk(krakenDeskTransport),
    };
    workerOptions.bindings = {
      ...workerOptions.bindings,
      NQ_KRAKEN_FUTURES_OWNER: process.env.NQ_KRAKEN_FUTURES_OWNER || "admin@nexusquant.local",
      NQ_KRAKEN_FLEX_ENVELOPE: readFileSync(path, "utf8"),
    };
  }
}

if (process.env.NQ_WEB_RELEASE) {
  workerOptions.bindings = { ...workerOptions.bindings, NQ_RELEASE_ID: process.env.NQ_WEB_RELEASE };
}

const runtime = new Miniflare({
  host,
  port,
  defaultPersistRoot: persistRoot,
  workers: [
    {
      name: "nexus-quant-contract-trader",
      ...workerOptions,
      modules: true,
      scriptPath: main,
      modulesRoot: dirname(main),
    },
    ...externalWorkers,
  ],
});

let stopping = false;

async function stop(signal, exitCode = 0) {
  if (stopping) return;
  stopping = true;
  try {
    await runtime.dispose();
  } catch (error) {
    console.error(
      JSON.stringify({
        level: "error",
        service: "production-runtime",
        code: "RUNTIME_DISPOSE_FAILED",
        signal,
        message: error instanceof Error ? error.message : String(error),
        at: new Date().toISOString(),
      }),
    );
    exitCode = 1;
  }
  process.exit(exitCode);
}

try {
  const address = await runtime.ready;
  console.info(
    JSON.stringify({
      level: "info",
      service: "production-runtime",
      code: "RUNTIME_READY",
      address: address.origin,
      at: new Date().toISOString(),
    }),
  );
} catch (error) {
  console.error(
    JSON.stringify({
      level: "error",
      service: "production-runtime",
      code: "RUNTIME_START_FAILED",
      message: error instanceof Error ? error.message : String(error),
      at: new Date().toISOString(),
    }),
  );
  await runtime.dispose().catch(() => undefined);
  process.exit(1);
}

process.on("SIGTERM", () => void stop("SIGTERM"));
process.on("SIGINT", () => void stop("SIGINT"));
process.on("uncaughtException", (error) => {
  console.error(
    JSON.stringify({
      level: "error",
      service: "production-runtime",
      code: "UNCAUGHT_EXCEPTION",
      message: error.message,
      at: new Date().toISOString(),
    }),
  );
  void stop("UNCAUGHT_EXCEPTION", 1);
});
process.on("unhandledRejection", (reason) => {
  console.error(
    JSON.stringify({
      level: "error",
      service: "production-runtime",
      code: "UNHANDLED_REJECTION",
      message: reason instanceof Error ? reason.message : String(reason),
      at: new Date().toISOString(),
    }),
  );
  void stop("UNHANDLED_REJECTION", 1);
});
