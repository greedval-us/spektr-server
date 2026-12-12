// @ts-check
import { createServer } from 'node:http';
import { databaseTimeouts } from '../config/database.js';
import { healthEndpoint } from '../contracts/transport.js';

/** @param {import('pg').Pool} pool */
export async function checkDatabase(pool) {
  const result = /** @type {PromiseWithResolvers<boolean>} */ (Promise.withResolvers());
  const fail = () => result.resolve(false);
  const timer = setTimeout(fail, databaseTimeouts.healthMs);
  /** @type {import('pg').PoolClient | undefined} */
  let client;
  let finished = false;
  async function probe() {
    const db = await pool.connect();
    // A timed-out checkout can still succeed later. Never query that connection.
    if (finished) return db.release();
    client = db;
    db.on('error', fail);
    await db.query('SELECT 1');
    result.resolve(true);
  }
  probe().catch(fail);
  const healthy = await result.promise;
  finished = true;
  clearTimeout(timer);
  client?.off('error', fail);
  client?.release(!healthy);
  return healthy;
}

/** @param {import('pg').Pool} pool */
export function createHealthServer(pool) {
  return createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store');
    if (request.method !== 'GET' || request.url !== healthEndpoint.path) {
      response.writeHead(404).end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    const { code, status } = await checkDatabase(pool) ? healthEndpoint.ok : healthEndpoint.unavailable;
    response.writeHead(code).end(JSON.stringify({ status }));
  });
}
