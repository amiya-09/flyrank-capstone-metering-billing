import { loadConfig } from "./config.js";
import { addDemoData } from "./data/demo-data.js";
import { migrate } from "./data/migrate.js";
import { createPool } from "./data/pool.js";

const pool = createPool(loadConfig(process.env).databaseUrl);
try {
  // The app may not have run yet, so make sure that the tables exist.
  await migrate(pool);
  const customers = await addDemoData(pool);

  console.log("The demo customers are ready. Copy their API keys now, because they are shown only once.\n");
  for (const { name, apiKey } of customers) {
    console.log(`  ${name.padEnd(20)}${apiKey}`);
  }
  console.log("\nAny older keys of these customers have stopped working.");
} finally {
  await pool.end();
}
