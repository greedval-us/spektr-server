// PostgreSQL session and transaction locks must use exactly the same namespaces.
// SQL fragments below contain only fixed identifiers. Values remain query parameters.
const account = ':spektr-account:';
const target = ':spektr-target:';
/** @param {string} expression */
const hash = expression => `hashtextextended(current_schema() || ${expression}, 0)`;

export const lockKeys = Object.freeze({
  /** @param {string} name */
  account: name => account + name,
  /** @param {string} id */
  target: id => target + id,
  /** @param {string} id */
  sharedChat: id => ':spektr-shared-chat:' + id,
  privateJoin: ':spektr-private-join',
});

export const lockSql = Object.freeze({
  // These locks are database-wide across all schemas.
  migrations: "hashtextextended('spektr-schema-migrations', 0)",
  admission: "hashtextextended('spektr-client-access-admission', 0)",
  session: "hashtextextended('spektr-mtproto:' || $1::text, 0)",
  key: hash('$1::text'),
  account: hash(`'${account}' || $1::text`),
  targetId: hash(`'${target}' || id::text`),
  distribution: hash("':spektr-distribution'"),
  snapshot: hash("':spektr-snapshot:' || $1"),
});
