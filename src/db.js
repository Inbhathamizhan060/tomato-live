import { readFile } from 'node:fs/promises';
import pg from 'pg';

pg.types.setTypeParser(1700, Number); // numeric -> number

export function createDb(url) {
  const pool = new pg.Pool({ connectionString: url, max: 20 });
  pool.on('error', (err) => console.error('postgres pool error', err.message));

  const query = async (text, params) => (await pool.query(text, params)).rows;
  const one = async (text, params) => (await query(text, params))[0];

  async function tx(fn) {
    const client = await pool.connect();
    const q = async (text, params) => (await client.query(text, params)).rows;
    q.one = async (text, params) => (await q(text, params))[0];
    try {
      await client.query('BEGIN');
      const result = await fn(q);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async function migrate() {
    const sql = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
    // Advisory lock so several instances can boot at once.
    await tx(async (q) => {
      await q('SELECT pg_advisory_xact_lock(727274)');
      await q(sql);
    });
  }

  return { query, one, tx, migrate, close: () => pool.end() };
}
