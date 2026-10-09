import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { pathToFileURL } from "node:url";

export async function migrate(connectionString: string, migrationsDirectory: string, appPassword: string): Promise<string[]> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  const applied: string[] = [];
  try {
    const names = (await readdir(migrationsDirectory)).filter((name) => name.endsWith(".sql")).sort();
    for (const name of names) {
      const version = name.replace(/\.sql$/, "");
      const existing = await client.query("SELECT to_regclass('public.schema_migrations') AS reg");
      const table = (existing.rows[0] as { reg: string | null }).reg;
      if (table) {
        const seen = await client.query("SELECT 1 FROM schema_migrations WHERE version = $1", [version]);
        if (seen.rowCount) {
          continue;
        }
      }
      const sql = await readFile(path.join(migrationsDirectory, name), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [version]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
      applied.push(version);
    }
    await client.query(`ALTER ROLE seats_app PASSWORD ${pg.escapeLiteral(appPassword)}`);
    return applied;
  } finally {
    await client.end();
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(path.resolve(entry)).href) {
  const connectionString = process.env.DATABASE_URL;
  const appPassword = process.env.APP_PASSWORD;
  if (!connectionString || !appPassword) {
    throw new Error("DATABASE_URL and APP_PASSWORD are required");
  }
  const directory = path.resolve(path.dirname(entry), "..", "migrations");
  const versions = await migrate(connectionString, directory, appPassword);
  process.stdout.write(`${JSON.stringify({ applied: versions })}\n`);
}
