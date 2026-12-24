import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

/**
 * A D1 stand-in over Node's built-in SQLite with the real migrations, so the Worker's SQL runs
 * for real. `batch` runs in a transaction, like D1.
 */
export function sqliteEnv() {
  const db = new DatabaseSync(":memory:");
  for (const f of readdirSync("migrations").sort()) db.exec(readFileSync(`migrations/${f}`, "utf8"));
  const statement = (sql: string, args: unknown[] = []) => ({
    bind: (...a: unknown[]) => statement(sql, a),
    first: async () => (db.prepare(sql).get(...(args as never[])) as unknown) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...(args as never[])) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...(args as never[])).changes) } }),
    exec: () => ({ results: db.prepare(sql).all(...(args as never[])) }),
  });
  const started: string[] = [];
  const stopped: string[] = [];
  const env = {
    DB: {
      prepare: (sql: string) => statement(sql),
      batch: async (stmts: ReturnType<typeof statement>[]) => {
        db.exec("BEGIN");
        try {
          const out = stmts.map((s) => s.exec());
          db.exec("COMMIT");
          return out;
        } catch (e) {
          db.exec("ROLLBACK");
          throw e;
        }
      },
    },
    URGENT: {
      idFromName: (name: string) => name,
      get: (id: string) => ({ start: async () => void started.push(id), stop: async () => void stopped.push(id) }),
    },
  } as unknown as Env;
  return { db, env, started, stopped };
}
