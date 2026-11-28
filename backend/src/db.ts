import { drizzle } from "drizzle-orm/d1";
import type { Env } from "./env";
import * as schema from "./schema";

export type Db = ReturnType<typeof drizzle<typeof schema>>;

/** D1 client. The table definitions live in schema.ts (sqlite-core builders);
 *  only the driver binding comes from drizzle-orm/d1. */
export function db(env: Env): Db {
  return drizzle(env.DB, { schema });
}
