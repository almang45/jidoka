import { startServer } from "./server.js";

function parseArgs(argv: string[]): { host: string; port: number; dataDir?: string } {
  let host = process.env.JIDOKA_HOST || "127.0.0.1";
  let port = Number(process.env.JIDOKA_PORT || 3210);
  let dataDir = process.env.JIDOKA_DATA;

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
  const { harness, httpServer, unixServer, loginUrl } = await startServer(opts);

  console.log(`⚓ Jidoka Harness daemon listening on http://${opts.host}:${opts.port}`);
  console.log(`   Control socket: ${harness.store.socketPath}`);
  // Jupyter-style: the URL carries the bearer token once; the web UI moves it to sessionStorage.
  console.log(`   Open the Web UI (contains your access token — keep it private):`);
  console.log(`   JIDOKA_LOGIN_URL=${loginUrl}`);

  const shutdown = () => {
    harness.stop();
    unixServer.close();
    httpServer.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("Fatal daemon error:", err);
  process.exit(1);
});
