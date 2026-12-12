import type { Pool, PoolClient } from 'pg';
import type { CheckedAssignment, SelectedChat, Selection } from '../../domain/capture.ts';
import type { Mutation } from '../../ports/repository.ts';
import type { Membership } from '../../../../shared/membership.ts';
import { failure } from '../../../../errors.js';
import { lockMembershipPublication } from '../../../../db/membership-lock.ts';

// A missing left join is distinct from a missing snapshot: only the latter is a conflict.
type SelectedRow = (Membership | { chatId: null }) & { paused: boolean | null } & (
  | { scenarioId: null; scenarioName: null; scenarioVersion: null }
  | { scenarioId: string; scenarioName: string; scenarioVersion: string }
);
type AssignmentRow = { chat_id: string; paused: boolean | null; scenario_id: string | null };

export async function selectedMemberships(db: Pool, { accountName, userId, chatIds }: Selection) {
  const { rows } = await db.query<SelectedRow>(`
    SELECT m.chat_id AS "chatId", m.title, m.username, m.kind, c.paused,
      p.id AS "scenarioId", p.name AS "scenarioName", p.version AS "scenarioVersion"
    FROM telegram_membership_snapshots s
    LEFT JOIN telegram_memberships m ON m.account=s.account AND m.chat_id=ANY($3::bigint[])
    LEFT JOIN chat_capture_settings c ON c.account=m.account AND c.chat_id=m.chat_id AND c.telegram_user_id=s.telegram_user_id
    LEFT JOIN capture_scenarios p ON p.id=c.scenario_id
    WHERE s.account=$1 AND s.telegram_user_id=$2
    ORDER BY array_position($3::bigint[], m.chat_id)`, [accountName, userId, chatIds]);
  if (!rows.length) throw failure('ABORTED');
  const memberships: SelectedChat[] = [];
  for (const row of rows) {
    if (row.chatId === null) continue;
    const { paused, scenarioId, scenarioName, scenarioVersion, ...chat } = row;
    memberships.push({ ...chat, ...(paused && { paused }),
      ...(scenarioId !== null && { scenarioId, scenarioName, scenarioVersion }) });
  }
  return { memberships };
}

// Only explicit resets to the default state remove an override.
export function planAssignments(rows: AssignmentRow[], { paused, scenarioId, expected }: CheckedAssignment) {
  const reset = [];
  const changed = [];
  for (const row of rows) {
    const previous = expected?.get(row.chat_id);
    if (previous && (previous.paused !== (row.paused ?? false) ||
        previous.scenarioId !== (row.scenario_id ?? ''))) throw failure('ABORTED');
    const nextPaused = paused ?? row.paused ?? false;
    const nextScenario = (scenarioId ?? row.scenario_id) || null;
    if (!nextPaused && !nextScenario) {
      if (row.paused !== null) reset.push(row.chat_id);
    } else if (nextPaused !== row.paused || nextScenario !== row.scenario_id) {
      changed.push({ chat_id: row.chat_id, paused: nextPaused, scenario_id: nextScenario });
    }
  }
  return { reset, changed };
}

async function lockScenario(db: PoolClient, { scenarioId, expectedScenarioVersion }: CheckedAssignment) {
  if (!scenarioId) return;
  // Editors lock the scenario before bumping account revisions. Use the same order.
  // FOR KEY SHARE from the foreign key alone would allow concurrent threshold edits.
  const { rows: [scenario] } = await db.query<{ version: string }>(
    'SELECT version::text FROM capture_scenarios WHERE id=$1 FOR SHARE', [scenarioId]);
  if (!scenario) throw failure('NOT_FOUND');
  if (scenario.version !== expectedScenarioVersion) throw failure('ABORTED');
}

export async function assignCapture(db: PoolClient, input: CheckedAssignment): Promise<Mutation<Record<string, never>>> {
  const { accountName, userId, chatIds } = input;
  await lockScenario(db, input);
  await lockMembershipPublication(db, accountName);
  const snapshot = await db.query(`SELECT 1 FROM telegram_membership_snapshots
    WHERE account=$1 AND telegram_user_id=$2 FOR UPDATE`, [accountName, userId]);
  if (!snapshot.rowCount) throw failure('ABORTED');
  const selected = await db.query<AssignmentRow>(`SELECT m.chat_id, c.paused, c.scenario_id FROM telegram_memberships m
    LEFT JOIN chat_capture_settings c ON c.account=m.account AND c.chat_id=m.chat_id AND c.telegram_user_id=$3
    WHERE m.account=$1 AND m.chat_id=ANY($2::bigint[]) ORDER BY m.chat_id FOR KEY SHARE OF m`, [accountName, chatIds, userId]);
  if (selected.rowCount !== chatIds.length) throw failure('NOT_FOUND');
  const { reset, changed } = planAssignments(selected.rows, input);
  if (reset.length) {
    await db.query('DELETE FROM chat_capture_settings WHERE account=$1 AND chat_id=ANY($2::bigint[])', [accountName, reset]);
  }
  if (changed.length) {
    await db.query(`INSERT INTO chat_capture_settings (account, chat_id, telegram_user_id, paused, scenario_id)
      SELECT $1, chat_id, $2, paused, scenario_id FROM jsonb_to_recordset($3::jsonb)
        AS selected(chat_id bigint, paused boolean, scenario_id bigint)
      ON CONFLICT (account, chat_id) DO UPDATE SET telegram_user_id=excluded.telegram_user_id,
        paused=excluded.paused, scenario_id=excluded.scenario_id`, [accountName, userId, JSON.stringify(changed)]);
  }
  return { result: {}, accounts: [accountName] };
}
