import type { Pool, PoolClient } from "pg";

export interface Tx {
  query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
}

export function asTx(client: PoolClient): Tx {
  return {
    async query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]> {
      const result = await client.query(sql, params as unknown[] | undefined);
      return result.rows as T[];
    },
  };
}

export async function withTransaction<T>(pool: Pool, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const value = await fn(asTx(client));
    await client.query("COMMIT");
    return value;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // The original error is the one the caller must see.
    }
    throw error;
  } finally {
    client.release();
  }
}
