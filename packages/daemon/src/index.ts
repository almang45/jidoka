import "./legacyEnv.js";
import { startServer } from "./server.js";
import { errorMessage, logEvent } from "./log.js";

// Backstop for a child or socket that ignores close: a supervisor must see the process exit.
const SHUTDOWN_TIMEOUT_MS = 5000;

function parseArgs(argv: string[]): { host: string; port: number; dataDir?: string } {
  let host = process.env.NAKHODA_HOST || "127.0.0.1";
  let port = Number(process.env.NAKHODA_PORT || 3210);
  let dataDir = process.env.NAKHODA_DATA;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--host" && argv[i + 1]) host = argv[++i];
    else if (arg === "--port" && argv[i + 1]) port = Number(argv[++i]);
    else if (arg === "--data" && argv[i + 1]) dataDir = argv[++i];
    else if (arg === "--bind" && argv[i + 1]) {
      const [h, p] = argv[++i].split(":");
      if (h) host = h;
      if (p) port = Number(p);
    }
  }

  return { host, port, dataDir };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const { harness, loginUrl, close } = await startServer(opts);

  console.log(`⚓ Nakhoda Harness daemon listening on http://${opts.host}:${opts.port}`);
  console.log(`   Control socket: ${harness.store.socketPath}`);
  // Jupyter-style: the URL carries the bearer token once; the web UI moves it to sessionStorage.
  console.log(`   Open the Web UI (contains your access token — keep it private):`);
  console.log(`   NAKHODA_LOGIN_URL=${loginUrl}`);

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      // Second Ctrl-C: the operator wants out now.
      process.exit(130);
    }
    shuttingDown = true;
    logEvent("info", "daemon", "shutdown_started", { signal });
    setTimeout(() => {
      logEvent("error", "daemon", "shutdown_timeout", { timeoutMs: SHUTDOWN_TIMEOUT_MS });
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS).unref();
    close().then(
      () => process.exit(0),
      (err: unknown) => {
        logEvent("error", "daemon", "shutdown_failed", { error: errorMessage(err) });
        process.exit(1);
      }
    );
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("Fatal daemon error:", err);
  process.exit(1);
});
