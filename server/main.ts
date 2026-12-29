import { createApp, listen } from "./app";
import { loadConfig } from "./config";
import { openDb } from "./db";
import { GitHub, PersonalRunnersApp, RunnerApps, RunnersApp } from "./github";
import { createPump } from "./sponsor-pump";
import { createJitPump } from "./jit-pump";
import { capacityFeed } from "./capacity";

const loaded = loadConfig(process.env);
if (!loaded.ok) {
  console.error(`OpenCI cannot start. Missing environment: ${loaded.missing.join(", ")}`);
  process.exit(1);
}
const { config } = loaded;

const db = openDb(config.dbPath);
const github = new GitHub({ ...config.github, origin: config.origin });
const runners = config.runners ? new RunnersApp(config.runners) : null;
const personalRunners = config.personalRunners ? new PersonalRunnersApp(config.personalRunners) : null;
const runnerApps = runners || personalRunners ? new RunnerApps(runners, personalRunners) : null;
const app = createApp({ config, db, github, runners, personalRunners, runnerApps, capacity: capacityFeed(db, Date.now) });
const pump = createPump(config, db, github, process.env);
const jitPump = createJitPump(config, db, runnerApps, process.env, (message) => console.error(`OpenCI: ${message}`));
const server = listen(app, config.port);
let delivery: Promise<void> | undefined;
// Ticks overlap while a machine starts, so running jobs are still synced and stopped; JitPump keeps each stage to one tick.
const jitting = new Set<Promise<void>>();
let visibility: Promise<void> | undefined;
const timer = setInterval(() => {
  try {
    app.tick();
  } catch (error) {
    console.error("OpenCI: tick pending", error instanceof Error ? error.message : error);
  }
  if (pump && !delivery) {
    delivery = pump.tick().catch(() => console.error("OpenCI: dispatch sync pending"))
      .finally(() => { delivery = undefined; });
  }
  if (jitPump) {
    const pass = jitPump.tick().catch((error) => console.error(`OpenCI: runner sync pending (${error instanceof Error ? error.message : "error"})`))
      .finally(() => { jitting.delete(pass); });
    jitting.add(pass);
  }
}, 5000);
const refresh = setInterval(() => {
  if (pump && !visibility) {
    visibility = pump.refresh().catch(() => console.error("OpenCI: public verification pending"))
      .finally(() => { visibility = undefined; });
  }
}, 30_000);

let crediting: Promise<void> | undefined;
const credit = () => {
  if (pump && !crediting) {
    crediting = pump.credits().catch((error) => console.error(`OpenCI: contribution sync pending (${error instanceof Error ? error.message : error})`))
      .finally(() => { crediting = undefined; });
  }
};
const credits = setInterval(credit, 600_000);
credit();

let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(timer);
  clearInterval(refresh);
  clearInterval(credits);
  app.stop();
  void server.stop().then(async () => {
    await Promise.all([delivery, ...jitting, visibility, crediting]);
    await app.settle();
    db.close();
    process.exit(0);
  });
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

console.log(`OpenCI control plane listening on http://127.0.0.1:${server.port} (origin ${config.origin})`);
