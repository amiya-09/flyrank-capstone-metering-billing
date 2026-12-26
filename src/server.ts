import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createPool } from "./data/pool.js";

const config = loadConfig(process.env);
const pool = createPool(config.databaseUrl);

const server = buildApp(pool).listen(config.port, (error) => {
  if (error) {
    throw error;
  }
  console.log(`Listening on port ${config.port}`);
});

// Docker sends SIGTERM to stop the app. Finish the open requests first, then close the database.
function shutDown(): void {
  console.log("Shutting down");
  server.close(() => {
    void pool.end();
  });
}
process.once("SIGTERM", shutDown);
process.once("SIGINT", shutDown);
