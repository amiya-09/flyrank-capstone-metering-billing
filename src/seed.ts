import { loadConfig } from "./config.js";
import { addDemoData, fillAlmostToLimit } from "./data/demo-data.js";
import { migrate } from "./data/migrate.js";
import { createPool } from "./data/pool.js";
import { formatCount, PLAN_NAMES } from "./logic/format.js";

const pool = createPool(loadConfig(process.env).databaseUrl);
try {
  // The app may not have run yet, so make sure that the tables exist.
  await migrate(pool);
  const customers = await addDemoData(pool);
  const { plan, apiCalls } = await fillAlmostToLimit(pool, new Date());

  console.log("The demo customers are ready. Copy their API keys now, because they are shown only once.\n");
  for (const { name, apiKey } of customers) {
    console.log(`  ${name.padEnd(20)}${apiKey}`);
  }
  const { used, limit } = apiCalls;
  console.log(
    `\nCopper Lane Bakery has used ${formatCount(used)} of ${formatCount(limit)} calls on the ${PLAN_NAMES[plan]} plan.`,
  );
  console.log("Any older keys of these customers have stopped working.");
} finally {
  await pool.end();
}
