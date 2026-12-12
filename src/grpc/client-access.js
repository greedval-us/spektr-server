import { lockSql } from '../db/lock-keys.js';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { APPROVAL_CODE_BYTES, APPROVAL_CODE_PATTERN, clientAccessLimits, ENROLLMENT_PROOF_PATTERN,
  PROOF_HASH_PATTERN } from '../config/client-access.js';
import { transaction } from '../db/pool.js';

/** @typedef {{approval_code: string, nonce: Buffer, approved: boolean}} AccessRow */
const tokenPattern = /^sc1\.[A-Za-z0-9_-]{43}$/;

/** @param {string} value */
function digest(value) {
  return createHash('sha256').update(value).digest();
}

/** @param {string} code */
function problem(code) {
  return Object.assign(new Error('Не удалось получить доступ к серверу.'), { code });
}

/** @param {import('pg').Pool | import('pg').PoolClient} client @param {Buffer} proofHash */
async function findRequest(client, proofHash) {
  const result = /** @type {import('pg').QueryResult<AccessRow>} */ (await client.query(`
    SELECT approval_code, nonce, approved FROM client_access_requests
    WHERE proof_hash = $1 AND expires_at > now()
  `, [proofHash]));
  return result.rows[0];
}

/** @param {import('pg').Pool} pool @param {Buffer} proofHash @param {Buffer} peerHash */
async function newRequest(pool, proofHash, peerHash) {
  return transaction(pool, async client => {
    // Serialize admission, including simultaneous polls with the same proof.
    await client.query(`SELECT pg_advisory_xact_lock(${lockSql.admission})`);
    await client.query('DELETE FROM client_access_requests WHERE expires_at <= now()');
    const existing = await findRequest(client, proofHash);
    if (existing) return existing;
    const limits = /** @type {import('pg').QueryResult<{total: number, peer: number}>} */ (await client.query(`
      SELECT count(*)::integer AS total, (count(*) FILTER (WHERE peer_hash = $1))::integer AS peer
      FROM client_access_requests
    `, [peerHash]));
    if (!limits.rows[0]) throw problem('UNAVAILABLE');
    const { total, peer } = limits.rows[0];
    if (total >= clientAccessLimits.maxRequests || peer >= clientAccessLimits.maxRequestsPerPeer) {
      throw problem('RESOURCE_EXHAUSTED');
    }
    for (let attempt = 0; attempt < clientAccessLimits.approvalCodeAttempts; attempt++) {
      const code = randomBytes(APPROVAL_CODE_BYTES).toString('hex').toUpperCase();
      const result = /** @type {import('pg').QueryResult<AccessRow>} */ (await client.query(`
        INSERT INTO client_access_requests (proof_hash, peer_hash, approval_code, nonce)
        VALUES ($1, $2, $3, $4) ON CONFLICT (approval_code) DO NOTHING
        RETURNING approval_code, nonce, approved
      `, [proofHash, peerHash, code, randomBytes(32)]));
      if (result.rows[0]) return result.rows[0];
    }
    throw problem('UNAVAILABLE');
  });
}

/** @param {import('pg').Pool} pool */
export function createClientAccess(pool) {
  let pendingCalls = 0;
  return {
    /** @param {import('../../.cache/grpc/spektr/v1/RequestAccessRequest.js').RequestAccessRequest__Output} request @param {string} peer */
    async request({ proof }, peer) {
      if (typeof proof !== 'string' || !ENROLLMENT_PROOF_PATTERN.test(proof)) throw problem('INVALID_ARGUMENT');
      if (pendingCalls >= clientAccessLimits.maxConcurrentCalls) throw problem('RESOURCE_EXHAUSTED');
      pendingCalls++;
      try {
        const proofHash = digest(proof);
        const row = await findRequest(pool, proofHash) ??
          await newRequest(pool, proofHash, digest(peer.replace(/:\d+$/, '')));
        if (!row.approved) return { approvalCode: row.approval_code };
        // A lost reply can be reissued using the requesting client's secret. Only the
        // verifier and a per-request nonce cross the database boundary.
        const token = 'sc1.' + createHmac('sha256', Buffer.from(proof, 'hex')).update(row.nonce).digest('base64url');
        await pool.query('INSERT INTO client_access_tokens (token_hash) VALUES ($1) ON CONFLICT DO NOTHING', [digest(token)]);
        return { token };
      } finally {
        pendingCalls--;
      }
    },
    /** @param {string} token */
    async accepts(token) {
      if (!tokenPattern.test(token)) return false;
      const result = await pool.query('SELECT 1 FROM client_access_tokens WHERE token_hash = $1', [digest(token)]);
      return result.rowCount === 1;
    },
    /** @param {string} code @param {string} [expectedProofHash] */
    async approve(code, expectedProofHash) {
      if (!APPROVAL_CODE_PATTERN.test(code) || (expectedProofHash !== undefined && !PROOF_HASH_PATTERN.test(expectedProofHash))) {
        throw problem('INVALID_ARGUMENT');
      }
      const result = await pool.query(`
        UPDATE client_access_requests SET approved = true, expires_at = DEFAULT
        WHERE approval_code = $1 AND expires_at > now()
          AND ($2::bytea IS NULL OR proof_hash = $2)
      `, [code, expectedProofHash === undefined ? null : Buffer.from(expectedProofHash, 'hex')]);
      return result.rowCount === 1;
    },
  };
}
