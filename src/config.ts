export interface Config {
  port: number;
  databaseUrl: string;
}

/** Reads the settings once, at startup, so a missing one stops the app right away. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  return {
    port: readPort(env.PORT ?? "3000"),
    databaseUrl: readDatabaseUrl(env.DATABASE_URL),
  };
}

function readPort(value: string): number {
  const port = Number(value);
  if (!/^\d+$/.test(value) || port < 1 || port > 65_535) {
    throw new Error(`PORT must be a whole number from 1 to 65535, but it is "${value}".`);
  }
  return port;
}

function readDatabaseUrl(value: string | undefined): string {
  if (!value) {
    throw new Error("DATABASE_URL is missing. See .env.example.");
  }
  // The value holds a password, so it must never be part of the message.
  if (!/^postgres(ql)?:\/\//.test(value)) {
    throw new Error("DATABASE_URL must start with postgres://");
  }
  return value;
}
