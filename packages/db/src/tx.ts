import type { Pool, PoolClient } from "pg";
import {normalChoiceQualification} from "./normal-choice-transaction.ts";

export interface Tx {
  query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
}

/** The caller cannot safely classify or replay an unconfirmed transaction. */
export class TransactionUncertainError extends Error {
  constructor(readonly phase: "begin" | "commit" | "rollback") {
    super("Transaction outcome is uncertain; automatic retry is unavailable.");
    this.name = "TransactionUncertainError";
  }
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
  const native = normalChoiceQualification(pool);
  native?.beforeConnect();
  const client = await pool.connect();
  let qualified: ReturnType<NonNullable<typeof native>["acquired"]> | null = null;
  let began = false;
  let commitAttempted = false;
  let discard = false;
  try {
    qualified = native?.acquired(client) ?? null;
    const tx = qualified ? Object.freeze({query: qualified.query}) : asTx(client);
    await tx.query("BEGIN");
    began = true;
    const value = await fn(tx);
    commitAttempted = true;
    await tx.query("COMMIT");
    return value;
  } catch (error) {
    // Native acquisition rejected before BEGIN and discarded its own client.
    if (native && !qualified) throw error;
    // A rejected BEGIN response leaves an acquired client in an unknown state.
    // The body was never invoked, and this connection must not be reused.
    if (!began) discard = true;
    try {
      if (qualified) await qualified.query("ROLLBACK");
      else await client.query("ROLLBACK");
    } catch {
      discard = true;
      throw new TransactionUncertainError(commitAttempted ? "commit" : began ? "rollback" : "begin");
    }
    // Successful cleanup cannot establish that a submitted COMMIT did not apply.
    if (commitAttempted) {
      discard = true;
      throw new TransactionUncertainError("commit");
    }
    if (!began) throw new TransactionUncertainError("begin");
    throw error;
  } finally {
    if (qualified) qualified.release(discard);
    else if (!native) { if (discard) client.release(true); else client.release(); }
  }
}
