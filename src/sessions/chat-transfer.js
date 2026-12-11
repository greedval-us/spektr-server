const covered = new Set(['joined', 'already_member']);
const scheduled = new Set(['pending', 'assigned', 'joining', 'awaiting_approval']);

export function isCovered(row) {
  return covered.has(row.status);
}

export function isScheduled(row) {
  return scheduled.has(row.status);
}

export function chatsForTransfer(owned, memberships) {
  const chats = new Map();
  for (const target of owned) {
    if (target.chat_id && (isScheduled(target) || (isCovered(target) && !target.departed))) {
      chats.set(target.chat_id, { chat_id: target.chat_id, title: target.title, username: null });
    }
  }
  for (const membership of memberships) {
    const username = /^[a-z][a-z0-9_]{0,31}$/.test(membership.username) ? membership.username : null;
    chats.set(membership.chat_id, { ...membership, username, fromSnapshot: true });
  }
  return chats.values();
}

// Prefer a reservation, then the current public name, then a verified invitation.
// Keep a fallback in case the public name moves between selection and insertion.
export function planTransfer(chat, candidates, publicNameTaken) {
  const reservation = candidates.find(row => row.chat_id === chat.chat_id && isScheduled(row));
  const named = candidates.find(row => row.target_kind === 'username' && row.target_value === chat.username);
  if (reservation || named) return { tryUsername: false, row: reservation ?? named };

  const row = candidates.find(candidate => candidate.target_kind === 'invite_hash')
    ?? candidates.find(candidate => candidate.target_kind === 'username' && !chat.fromSnapshot)
    ?? candidates.find(candidate => candidate.target_kind === 'chat_id');
  return { tryUsername: Boolean(chat.username && !publicNameTaken), row };
}
