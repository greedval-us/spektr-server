import { createServer } from 'node:http';

export function createHealthServer(pool) {
  return createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store');
    if (request.method !== 'GET' || request.url !== '/health') {
      response.writeHead(404).end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    try {
      await pool.query('SELECT 1');
      response.end(JSON.stringify({ status: 'ok' }));
    } catch {
      response.writeHead(503).end(JSON.stringify({ status: 'database_unavailable' }));
    }
  });
}
