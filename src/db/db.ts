import pg from 'pg';

/**
 * The little the app needs from Postgres. Production uses node-postgres against Neon; the tests use
 * PGlite (real Postgres compiled to WebAssembly) through the same interface.
 */

export type Row = Record<string, unknown>;

export interface Queryable {
  /** One parameterised statement. Values always go in params, never into the SQL text. */
  query<T extends object = Row>(sql: string, params?: readonly unknown[]): Promise<{ rows: T[] }>;
  /** A script of several statements with no parameters (migrations only). */
  exec(sql: string): Promise<void>;
}

export interface Db extends Queryable {
  /**
   * fn's statements in one transaction on one connection. Safe behind Neon's pooler (PgBouncer in
   * transaction mode), which keeps a transaction on one backend.
   */
  transaction<R>(fn: (tx: Queryable) => Promise<R>): Promise<R>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

const clientQueryable = (client: pg.PoolClient): Queryable => ({
  query: async <T extends object>(sql: string, params: readonly unknown[] = []) => {
    const r = await client.query(sql, params as unknown[]);
    return { rows: r.rows as T[] };
  },
  exec: async (sql: string) => {
    await client.query(sql);
  },
});

export interface PgDbOptions {
  connectionString: string;
  max: number;
  onError?: (err: Error) => void;
}

/** node-postgres pool. Neon needs TLS: keep sslmode=require in its connection string. */
export function createPgDb({ connectionString, max, onError }: PgDbOptions): Db {
  const pool = new pg.Pool({
    connectionString,
    max,
    idleTimeoutMillis: 30_000,
    // Neon wakes a suspended database in about a second; give a cold start room.
    connectionTimeoutMillis: 15_000,
    application_name: 'flight-deck-backend',
  });
  // An idle client can drop (Neon suspends idle databases). Log it instead of crashing the server.
  pool.on('error', (err) => onError?.(err));

  return {
    query: async <T extends object>(sql: string, params: readonly unknown[] = []) => {
      const r = await pool.query(sql, params as unknown[]);
      return { rows: r.rows as T[] };
    },
    exec: async (sql: string) => {
      await pool.query(sql);
    },
    transaction: async (fn) => {
      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query('BEGIN');
        const out = await fn(clientQueryable(client));
        await client.query('COMMIT');
        return out;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackErr) {
          // The connection itself failed: keep the first error, and don't hand this client out again.
          broken = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
        }
        throw err;
      } finally {
        client.release(broken);
      }
    },
    ping: async () => {
      try {
        await pool.query('SELECT 1');
        return true;
      } catch {
        return false;
      }
    },
    close: () => pool.end(),
  };
}
