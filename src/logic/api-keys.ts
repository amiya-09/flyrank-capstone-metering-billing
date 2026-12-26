import { createHash, randomBytes } from "node:crypto";

/** What this layer needs from the place where the keys are saved. It only ever sees the hash. */
export interface ApiKeyStore {
  /** The tenant this key belongs to, or undefined if the key is unknown or cancelled. */
  findTenantId(keyHash: string): Promise<string | undefined>;
}

/** The "mk_" at the start makes a leaked key easy to recognise. */
export function generateApiKey(): string {
  return `mk_${randomBytes(32).toString("base64url")}`;
}

/**
 * A fast hash is enough here. Slow ones like bcrypt protect passwords, which people choose and
 * others can guess. Nobody can guess 32 random bytes.
 */
export function hashApiKey(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex");
}

export function findTenantId(store: ApiKeyStore, apiKey: string): Promise<string | undefined> {
  return store.findTenantId(hashApiKey(apiKey));
}
