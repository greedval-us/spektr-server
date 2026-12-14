import type { Pool } from 'pg';
import type { WorkspaceSettings } from '../../../.cache/grpc/spektr/v1/WorkspaceSettings.js';
import { positiveId } from '../../request-validation.js';
import { failure } from '../../errors.js';

type Item = { id: string; time: string; event: string; actor?: string; subject?: string; captureId?: string };
type Backup = {
  backupState: string; backupAt: string; backupOnline: boolean; backupRetryAt: string;
  backupFreePercent: string; databaseFreePercent: string; databaseSize: string; backupOverdue: boolean;
};
type Settings = { preferences: WorkspaceSettings; revision: string };

const matchingCapture = `c.id IS NOT NULL AND $2 AND c.priority >= $3
  AND (NOT $4 OR jsonb_typeof(c.message_details->'discussion')='object')
  AND ($5='' OR c.sender_id::text=$5)`;

function alertFilters(settings: WorkspaceSettings) {
  return [settings.alerts, settings.priority ?? 0, settings.commentsOnly ?? false, settings.senderId ?? ''];
}

export class Activity {
  #pool: Pool;
  constructor(pool: Pool) { this.#pool = pool; }

  async record(viewer: string, path: string, input: unknown) {
    const event = path.split('/').at(-1);
    if (!event || !/^(Save|Set|Replace|Import|Delete|Control|Clean|Request|Add|Leave|Retry|Connect)/.test(event)) return;
    const data = input as Record<string, unknown>;
    const subject = [data.accountName, data.chatId, data.id, data.action].filter(value =>
      typeof value === 'string' && /^[\p{L}\p{N}_.-]{1,80}$/u.test(value)).join(' · ');
    await this.#pool.query('INSERT INTO workspace_audit(actor,event,subject) VALUES ($1,$2,$3)',
      [viewer.slice(0, 12), event, subject]);
  }

  async preferences(viewer: string, input: WorkspaceSettings) {
    const { alerts = false, errors = false, commentsOnly = false, priority = 0, senderId = '',
      startHour = 0, endHour = 0, revision } = input;
    if (revision !== '0') positiveId(revision);
    if (senderId) positiveId(senderId);
    if (priority > 2147483647 || startHour > 23 || endHour > 23) throw failure('INVALID_ARGUMENT');
    const result = await this.#pool.query(`INSERT INTO workspace_settings AS s(viewer,preferences)
      SELECT $1,$2::jsonb WHERE $3::bigint=0 OR EXISTS(SELECT FROM workspace_settings WHERE viewer=$1 AND revision=$3)
      ON CONFLICT(viewer) DO UPDATE SET preferences=excluded.preferences, revision=s.revision+1 WHERE s.revision=$3`,
    [viewer, JSON.stringify({ alerts, errors, commentsOnly, priority, senderId, startHour, endHour }), revision]);
    if (!result.rowCount) throw failure('ABORTED');
    return {};
  }

  async backup() {
    const result = await this.#pool.query(`UPDATE backup_control SET state='requested',retry_at=NULL
      WHERE heartbeat > now()-interval '2 minutes' AND state IN ('idle','ready','failed')`);
    if (!result.rowCount) throw failure('FAILED_PRECONDITION');
    return {};
  }

  async #settings(viewer: string) {
    const { rows: [stored] } = await this.#pool.query<Settings>(
      'SELECT preferences,revision::text FROM workspace_settings WHERE viewer=$1', [viewer]);
    return { alerts: true, errors: true, ...stored?.preferences, revision: stored?.revision ?? '0' };
  }

  async matchAlerts(viewer: string, afterId: string) {
    if (afterId && afterId !== '0') positiveId(afterId);
    const settings = await this.#settings(viewer);
    const hours = { startHour: settings.startHour ?? 0, endHour: settings.endHour ?? 0 };
    if (!afterId || !settings.alerts) {
      const { rows } = await this.#pool.query<{ id: string }>('SELECT coalesce(max(id),0)::text AS id FROM workspace_alerts');
      return { ...hours, lastId: rows[0]?.id ?? '0', priorities: [] };
    }

    // Advance across filtered events too, including warnings. Bound each read
    // independently of the 50 most recent items displayed in the activity panel.
    const { rows } = await this.#pool.query<{ id: string; priority: number | null }>(`
      SELECT a.id::text, CASE WHEN a.event='match' AND ${matchingCapture} THEN c.priority END AS priority
      FROM (SELECT id,event,capture_id FROM workspace_alerts WHERE id > $1 ORDER BY id LIMIT 500) a
      LEFT JOIN visible_captured_messages c ON c.id=a.capture_id ORDER BY a.id`, [afterId, ...alertFilters(settings)]);
    return { ...hours, lastId: rows.at(-1)?.id ?? afterId,
      priorities: rows.flatMap(row => row.priority === null ? [] : [row.priority]) };
  }

  async list(viewer: string) {
    const settings = await this.#settings(viewer);
    const { rows: alerts } = await this.#pool.query<Item>(`SELECT a.id::text, a.created_at::text AS time,
      a.event, coalesce(a.account,c.account,'') AS subject, a.capture_id::text AS "captureId"
      FROM workspace_alerts a LEFT JOIN visible_captured_messages c ON c.id=a.capture_id
      WHERE (a.capture_id IS NULL AND $1) OR (${matchingCapture})
      ORDER BY a.id DESC LIMIT 50`, [settings.errors, ...alertFilters(settings)]);
    const { rows: audit } = await this.#pool.query<Item>(`SELECT id::text, created_at::text AS time, actor,event,subject
      FROM workspace_audit ORDER BY workspace_audit.id DESC LIMIT 100`);
    const { rows: [backup] } = await this.#pool.query<Backup>(`SELECT state AS "backupState",
      coalesce(completed_at::text,'') AS "backupAt",coalesce(heartbeat>now()-interval '2 minutes',false) AS "backupOnline",
      coalesce(retry_at::text,'') AS "backupRetryAt",
      CASE WHEN heartbeat>now()-interval '2 minutes' THEN coalesce(backup_free_percent::text,'') ELSE '' END AS "backupFreePercent",
      CASE WHEN measured_at>now()-interval '2 minutes' THEN coalesce(database_free_percent::text,'') ELSE '' END AS "databaseFreePercent",
      pg_size_pretty(pg_database_size(current_database())) AS "databaseSize",
      coalesce(completed_at < now()-interval '25 hours',false) AS "backupOverdue"
      FROM backup_control`);
    return { settings, audit, alerts, ...backup };
  }
}
