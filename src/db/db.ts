import mysql from 'mysql2/promise';

/**
 * The little the app needs from MySQL (FlightDeck's tables in the empower database, MySQL 8.4 on Amazon RDS).
 *
 * Every FlightDeck connection sets, for itself only: UTC (the server's own clock is India time) and strict mode
 * (so a value that does not fit is refused, never silently cut). Nothing else on the server is affected.
 *
 * Statements are written with $1, $2… placeholders; each becomes ? here, with its value, so a value can be used
 * twice. Values always go in params, never into the SQL text. An array value becomes a list, for IN (…).
 */

export type Row = Record<string, unknown>;

export interface QueryResult<T> {
  rows: T[];
  /** INSERT, UPDATE, DELETE: how many rows were written. */
  affectedRows: number;
  /** INSERT into a table with AUTO_INCREMENT: the new id. */
  insertId: number;
}

export interface Queryable {
  /** One parameterised statement. */
  query<T extends object = Row>(sql: string, params?: readonly unknown[]): Promise<QueryResult<T>>;
}

export interface TransactionOptions {
  /** A named lock (per database) held around the whole transaction (GET_LOCK): two of the same never run at once, on any server. */
  lock?: string;
  /** How long to wait for the lock. */
  lockWaitSeconds?: number;
}

export interface Db extends Queryable {
  /** fn's statements in one transaction on one connection: all or nothing. */
  transaction<R>(fn: (tx: Queryable) => Promise<R>, opts?: TransactionOptions): Promise<R>;
  /** A script of several statements with no parameters, on its own connection (migrations and tests only). */
  exec(sql: string): Promise<void>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

/** MySQL refused a row whose key (primary or unique) is already there: ER_DUP_ENTRY. */
export function isDuplicateKey(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { errno?: unknown }).errno === 1062;
}

/** off: plain (a laptop or test MySQL). rds: TLS checked against Amazon RDS's certificates. require: TLS, not checked. */
export type DbSsl = 'off' | 'rds' | 'require';

export interface MysqlDbOptions {
  url: string;
  max: number;
  ssl: DbSsl;
  onError?: (err: Error) => void;
}

const SESSION = "SET time_zone = '+00:00', sql_mode = 'STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION,ONLY_FULL_GROUP_BY'";

/** The right TLS for a host: Amazon RDS gets its certificates checked; anything else is plain unless told. */
export function sslFor(url: string, setting: '' | DbSsl): DbSsl {
  if (setting) return setting;
  try {
    return new URL(url).hostname.endsWith('.rds.amazonaws.com') ? 'rds' : 'off';
  } catch {
    return 'off';
  }
}

function valueOf(v: unknown): unknown {
  if (v === undefined) return null;
  if (Array.isArray(v)) return v.length ? v.map(valueOf) : [null]; // IN (NULL) matches nothing
  if (v !== null && typeof v === 'object' && !(v instanceof Date) && !Buffer.isBuffer(v)) {
    throw new Error('Send an object to MySQL as JSON.stringify(value), never as an object.');
  }
  return v;
}

/** $1, $2… become ?, in the order used, outside quoted text. */
export function placeholdersIn(sql: string, params: readonly unknown[]): { sql: string; values: unknown[] } {
  const values: unknown[] = [];
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < sql.length; i++) {
    const c = sql.charAt(i);
    if (quote) {
      out += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '`' || c === '"') {
      quote = c;
      out += c;
      continue;
    }
    if (c === '$' && /\d/.test(sql.charAt(i + 1))) {
      let j = i + 1;
      while (/\d/.test(sql.charAt(j))) j++;
      const n = Number(sql.slice(i + 1, j));
      if (n < 1 || n > params.length) throw new Error(`The statement uses $${n} but has ${params.length} values.`);
      values.push(valueOf(params[n - 1]));
      out += '?';
      i = j - 1;
      continue;
    }
    out += c;
  }
  return { sql: out, values };
}

type Conn = mysql.Pool | mysql.PoolConnection | mysql.Connection;

async function run<T extends object>(conn: Conn, sql: string, params: readonly unknown[] = []): Promise<QueryResult<T>> {
  const q = placeholdersIn(sql, params);
  const [result] = await conn.query(q.sql, q.values);
  if (Array.isArray(result)) return { rows: result as T[], affectedRows: 0, insertId: 0 };
  const header = result as mysql.ResultSetHeader;
  return { rows: [], affectedRows: header.affectedRows ?? 0, insertId: Number(header.insertId ?? 0) };
}

const queryable = (conn: Conn): Queryable => ({ query: (sql, params) => run(conn, sql, params) });

/** TINYINT(1) is MySQL's boolean: read it as true/false, not 1/0. */
const typeCast: mysql.TypeCast = (field, next) => {
  if (field.type === 'TINY' && field.length === 1) {
    const v = field.string();
    return v === null ? null : v === '1';
  }
  return next();
};

function connectionOptions(url: string, ssl: DbSsl): mysql.ConnectionOptions {
  return {
    uri: url,
    timezone: 'Z',
    dateStrings: false,
    decimalNumbers: true,
    supportBigNumbers: true,
    charset: 'utf8mb4',
    connectTimeout: 15_000,
    typeCast,
    ...(ssl === 'rds' ? { ssl: 'Amazon RDS' } : ssl === 'require' ? { ssl: { rejectUnauthorized: false } } : {}),
  };
}

/** A mysql2 pool. Each new connection is set to UTC and strict mode before its first statement. */
export function createMysqlDb({ url, max, ssl, onError }: MysqlDbOptions): Db {
  const options = connectionOptions(url, ssl);
  const pool = mysql.createPool({ ...options, connectionLimit: max, maxIdle: max, idleTimeout: 30_000, enableKeepAlive: true, waitForConnections: true });
  pool.pool.on('connection', (conn) => {
    conn.query(SESSION, (err: unknown) => {
      if (err) onError?.(err instanceof Error ? err : new Error(String(err)));
    });
  });

  return {
    ...queryable(pool),
    exec: async (sql: string) => {
      const conn = await mysql.createConnection({ ...options, multipleStatements: true });
      try {
        await conn.query(SESSION);
        await conn.query(sql);
      } finally {
        await conn.end();
      }
    },
    transaction: async (fn, opts = {}) => {
      const conn = await pool.getConnection();
      let broken = false;
      let locked = false;
      try {
        if (opts.lock) {
          const [rows] = await conn.query('SELECT GET_LOCK(LEFT(CONCAT(DATABASE(), ?), 64), ?) AS got', [`:${opts.lock}`, opts.lockWaitSeconds ?? 60]);
          if ((rows as { got: number | null }[])[0]?.got !== 1) throw new Error(`Another server is busy with ${opts.lock}; try again.`);
          locked = true;
        }
        await conn.beginTransaction();
        try {
          const out = await fn(queryable(conn));
          await conn.commit();
          return out;
        } catch (err) {
          try {
            await conn.rollback();
          } catch {
            broken = true; // the connection itself failed: keep the first error, and never hand it out again
          }
          throw err;
        }
      } finally {
        if (locked && !broken) {
          await conn.query('SELECT RELEASE_LOCK(LEFT(CONCAT(DATABASE(), ?), 64))', [`:${opts.lock}`]).catch(() => {
            broken = true;
          });
        }
        if (broken) conn.destroy();
        else conn.release();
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
