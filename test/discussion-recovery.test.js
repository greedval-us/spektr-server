import assert from 'node:assert/strict';
import test from 'node:test';
import { Api, utils } from 'teleproto';
import { SessionHealth } from '../src/modules/sessions/domain/session-health.ts';
import { DiscussionRotation } from '../src/modules/matches/domain/discussion-rotation.ts';
import { SweepBudget } from '../src/modules/matches/domain/sweep-budget.ts';
import { readInRounds } from '../src/modules/matches/infrastructure/telegram/history-rounds.ts';
import { createMonitoring, SourceModes } from '../src/modules/monitoring/service.ts';

test('a two-day backlog gets extra pages without starving any of 200 channels', async () => {
  const { discussions: progress } = new SessionHealth(900000);
  const discussions = new Map();
  for (let i = 1; i <= 200; i++) {
    const entity = new Api.Channel({id: BigInt(i), broadcast: true, hasLink: true});
    discussions.set(utils.getPeerId(entity), { entity, discussion: true });
  }
  const hot = discussions.keys().next().value;
  let after = null, cursor = 0;
  const checked = new Set();
  for (let sweep = 0; sweep < 15; sweep++) {
    const budget = new SweepBudget();
    const rotation = new DiscussionRotation(discussions.keys(), after, 16, new Set(), new Set(), progress);
    const before = cursor;
    await readInRounds({ discussions, pending: [] }, {
      visitors: [], priority: new Set(), after: null, rotation, check() {}, async replay() {},
      async savePosition(id) { after = id; }, async saveHistory() {},
      available: () => budget.available(true), availableHistory: () => true,
      async readPage(chat) {
        const id = utils.getPeerId(chat.entity);
        checked.add(id);
        budget.request(true);
        budget.request(true);
        if (id !== hot) return [];
        cursor += 100;
        progress.history(id, '-300', cursor, cursor, true);
        progress.recent(id, '-300', 500000, 500000);
        return [chat];
      },
    });
    assert.equal(cursor - before, 1700);
    assert.equal(rotation.deferred, 185);
    assert.ok(budget.requests <= 96);
  }
  assert.equal(checked.size, 200);
});

test('the extra page allowance is shared, bounded and reflects observed delay', () => {
  const { discussions: progress } = new SessionHealth(900000);
  for (const [id, lag, pages] of [['-1', 60, 2], ['-2', 400, 8], ['-3', 86400, 16]]) {
    progress.history(id, '-42', 100, 1000, true);
    progress.recent(id, '-42', 500, 1000 + lag);
    assert.equal(progress.allowance(id), pages);
  }
  const rotation = new DiscussionRotation(['-1','-2','-3'], null, 3, new Set(), new Set(), progress);
  for (const id of rotation.selected) assert.ok(rotation.takePage(id));
  for (let i=0; i<2; i++) assert.ok(rotation.takePage('-1'));
  assert.equal(rotation.takePage('-1'), false);
  for (let i=0; i<14; i++) assert.ok(rotation.takePage('-3'));
  assert.equal(rotation.takePage('-3'), false);
  progress.history('-3', '-42', 501, 200000, false);
  assert.equal(progress.allowance('-3'), 0);
  assert.equal(progress.report('-3').lagSeconds, 0);
  progress.history('-2', '-43', 10, 30, true);
  assert.equal(progress.report('-2').lagSeconds, undefined);
  progress.retain(new Map());
  assert.equal(progress.report('-3'), undefined);
});

test('monitoring exposes independent timeline and discussion delay without message text', async () => {
  const health = new SessionHealth(900000);
  const chatId = '-123';
  health.chat(chatId, 'checking');
  health.timeline(chatId, 900, true);
  health.timelinePage(chatId, 500, true);
  health.comments(chatId, 'lagging');
  health.discussions.history(chatId, '-12', 100, 100, true);
  health.discussions.recent(chatId, '-12', 800, 8000);
  const row = { accountName: 'work', userId: '12', mode: 'all', chatId, pending: 0, exhausted: 0 };
  const store = { list: async () => [row] };
  const monitor = createMonitoring(store, new SourceModes(store), { healthFor: () => health }, () => true);
  const report = await monitor.list('', 0);
  assert.equal(report.delayed, 1);
  assert.equal(report.sources[0].historyLagSeconds, 400);
  assert.equal(report.sources[0].discussion.lagSeconds, 7900);
  assert.equal(report.sources[0].discussion.cursorAt, new Date(100000).toISOString());
  health.timelinePage(chatId, 900, false);
  row.mode = 'messages';
  const result = (await monitor.list('', 0)).sources[0];
  assert.equal(result.historyLagSeconds, 0);
  assert.equal(result.discussion, undefined);
});

test('waiting for rotation is distinct from a measured comment delay', async () => {
  const health = new SessionHealth(900000);
  health.chat('-1','current');
  health.comments('-1','pending');
  const store = {list:async()=>[{accountName:'a',chatId:'-1',userId:'1',mode:'all',pending:0,exhausted:0}]};
  const monitor=createMonitoring(store,new SourceModes(store),{healthFor:()=>health},()=>true);
  assert.equal((await monitor.list('',0)).delayed,0);
  health.discussions.history('-1','-2',3,100,true);
  health.discussions.recent('-1','-2',200,500);
  const page=await monitor.list('',0);
  assert.equal(page.delayed,1);
  assert.equal(page.sources[0].commentsState,'recovering');
  assert.equal(page.sources[0].discussion.lagSeconds,400);
});
