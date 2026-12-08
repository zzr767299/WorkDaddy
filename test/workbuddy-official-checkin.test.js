'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { readWorkBuddyCheckinReceipt, isOfficialWorkBuddyCheckinSource, workBuddyCheckinPanel, runWorkBuddyCheckin } = require('../scripts/workbuddy-official-checkin');
const automation = require('../scripts/automation');

test('only explicit official check-in messages confirm a reward or an already signed account', () => {
  assert.equal(readWorkBuddyCheckinReceipt('[Checkin] claimDailyCheckin success'), 'claimed');
  assert.equal(readWorkBuddyCheckinReceipt('[pc_fusion_carousel] 校正：本地与后端一致(已签)，移除签到卡，剩余='), 'already');
  for (const text of ['[Checkin] fetchCheckinStatus success', '[Checkin] claimDailyCheckin start',
    '[pc_fusion_carousel] 本地判定今日未签（隔天/无记录），乐观展示可签到卡']) {
    assert.equal(readWorkBuddyCheckinReceipt(text), null);
  }
  const renderer = 'file:///D:/WorkBuddy/versions/5.12.3/resources/app.asar/renderer/';
  assert.equal(isOfficialWorkBuddyCheckinSource(renderer + 'index.html', renderer + 'assets/home.js'), true);
  assert.equal(isOfficialWorkBuddyCheckinSource(renderer + 'index.html', 'https://example.test/home.js'), false);
  assert.equal(isOfficialWorkBuddyCheckinSource(renderer + 'index.html', renderer + 'index.html'), false);
});

test('official UI click is limited to a unique, visible check-in card for the active personal account', async () => {
  function createPage({ label = '立即签到', focused = true, blocked = false, duplicate = false, enterprise = false } = {}) {
    let clicks = 0;
    const button = {
      innerText: label, closest: () => null, contains: el => el === button,
      getAttribute: () => null, getBoundingClientRect: () => ({ left: 10, top: 10, width: 30, height: 20 }),
      click: () => { clicks++; },
    };
    const page = { visibilityState: 'visible', hasFocus: () => focused, querySelectorAll: () => duplicate ? [button, button] : [button],
      elementFromPoint: () => blocked ? {} : button, defaultView: { getComputedStyle: () => ({ visibility: 'visible', display: 'block' }) } };
    const account = { profile: async () => ({ uid: 'active', ...(enterprise ? { enterpriseId: 'org' } : {}) }) };
    return { page, account, clicks: () => clicks };
  }
  const ok = createPage();
  assert.equal((await workBuddyCheckinPanel('active', true, ok.page, ok.account)).state, 'clicked');
  assert.equal(ok.clicks(), 1);
  for (const options of [{ label: '提醒我今天领 WorkBuddy 签到积分' }, { label: '去邀约' }, { focused: false },
    { blocked: true }, { duplicate: true }, { enterprise: true }]) {
    const p = createPage(options);
    assert.notEqual((await workBuddyCheckinPanel('active', true, p.page, p.account)).state, 'clicked');
    assert.equal(p.clicks(), 0);
  }
  const wrong = createPage();
  assert.equal((await workBuddyCheckinPanel('other', true, wrong.page, wrong.account)).state, 'other-account');
  assert.equal(wrong.clicks(), 0);
});

test('one click must be confirmed; card disappearance, account switch, and read-only sync cannot click again', async () => {
  async function simulate(states, receiptAt, readOnly = false) {
    let time = 0;
    const calls = [];
    const result = await runWorkBuddyCheckin({
      readOnly, timeoutMs: 800, now: () => time, wait: async ms => { time += ms; },
      inspect: async click => {
        calls.push(click);
        if (click) return states.shift() || 'absent';
        if (states[0] === 'other-account') return states.shift();
        return 'ready';
      },
      receipt: () => receiptAt != null && time >= receiptAt ? 'claimed' : null,
    });
    return { result, calls };
  }
  const claimed = await simulate(['clicked', 'absent', 'absent'], 400);
  assert.equal(claimed.result.ok, true);
  assert.equal(claimed.calls.filter(Boolean).length, 1);
  assert.equal((await simulate(['clicked', 'absent'])).result.reason, 'unconfirmed');
  assert.equal((await simulate(['clicked', 'other-account'], 200)).result.reason, 'other-account');
  const read = await simulate(['absent'], null, true);
  assert.deepEqual(read.calls, [false]);
  assert.equal(read.result.ok, false);
});

test('upgrading preserves the managed schedule and reports a failed account honestly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-official-checkin-'));
  const base = path.join(__dirname, '../scripts/builtin/automations');
  try {
    automation.installBuiltinTask(dir, path.join(base, 'daily-account-checkin.json'));
    const tasks = automation.readAutomations(dir);
    tasks[0].enabled = true;
    tasks[0].schedule = { type: 'interval', minutes: 45 };
    automation.writeAutomations(dir, tasks);
    const upgraded = automation.installBuiltinTask(dir, path.join(base, 'daily-account-checkin.json'), { id: 'workbuddy-cn' });
    assert.equal(upgraded.status, 'upgraded');
    const [task] = automation.readAutomations(dir);
    assert.equal(task.enabled, true);
    assert.equal(task.schedule.minutes, 45);
    const seen = [];
    await assert.rejects(automation.executeTask(task, {
      currentAccount: async () => ({ uid: 'current' }),
      listAccounts: async () => [{ uid: 'current' }, { uid: 'second' }],
      accountCheckin: async account => { seen.push(account.uid); return { ok: account.uid === 'second' }; },
    }), /签到未确认|部分账号签到失败/);
    assert.deepEqual(seen, process.platform === 'win32' ? ['current', 'second'] : ['current']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the daemon uses official status only when reconciling WorkBuddy and never falls back to a backup', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../scripts/daemon.js'), 'utf8');
  const start = source.indexOf('const checkinClaims = new Map()');
  const end = source.indexOf('/** 通过 CDP 把右下角组件', start);
  const sock = {};
  const writes = [];
  const ctx = {
    PROFILE: { id: 'workbuddy-cn', capabilities: { accounts: true, checkin: true } },
    clientRewards: null,
    cdp: { ws: sock }, mainFrameNavigationSerial: 4, todayStr: () => '2026-12-07',
    officialCheckinReceipt: { uid: 'personal', socket: sock, navigation: 4, date: '2026-12-07', kind: 'already' },
    runWorkBuddyCheckin,
    inspectWorkBuddyCheckin: async (uid, click) => {
      assert.equal(click, false);
      return { state: uid === 'personal' ? 'ready' : 'other-account' };
    },
    CREDIT_USAGE_STORE: {
      getDailyCheckin: async () => null,
      saveDailyCheckin: async ({ uid }) => writes.push(uid),
    },
    loadCheckinCache: () => ({}),
    saveCheckinCache() {},
    refreshAccountBackupToken: () => assert.fail('WorkBuddy UI check-in must not read saved account credentials'),
  };
  const claim = vm.runInNewContext(source.slice(start, end) + '\nclaimDailyForUid', ctx);
  assert.equal((await claim('personal', { readOnly: true })).ok, true);
  assert.equal((await claim('backup', { readOnly: true })).reason, 'other-account');
  ctx.mainFrameNavigationSerial++;
  assert.equal((await claim('personal', { readOnly: true })).ok, false);
  assert.deepEqual(writes, ['personal']);
});
