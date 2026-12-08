'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
let chromium;
try { chromium = require('../scripts/official-rewards-runtime/node_modules/playwright-core').chromium; }
catch (_) {}
const { ORIGIN, GROWTH, createOfficialUi, sameOfficialPage, runBuddyTravel } = require('../scripts/workbuddy-rewards-site');
const { createClientRewards } = require('../scripts/workbuddy-rewards-browser');

test('navigation guard accepts only the WorkBuddy HTTPS growth page', () => {
  assert.equal(sameOfficialPage(ORIGIN + GROWTH), true);
  for (const url of ['https://workbuddy.cn.evil.test/profile/growth-center', 'https://www.workbuddy.cn:444/profile/growth-center',
    'https://www.workbuddy.cn/profile/settings', 'http://www.workbuddy.cn/profile/growth-center']) {
    assert.equal(sameOfficialPage(url), false);
  }
});

test('client loops select each verified web identity and never act on an unrelated session', async t => {
  const profiles = await fs.mkdtemp(path.join(os.tmpdir(), 'wd-client-rewards-'));
  t.after(() => fs.rm(profiles, { recursive: true, force: true }));
  for (const name of ['one', 'two']) {
    await fs.mkdir(path.join(profiles, name));
    await fs.writeFile(path.join(profiles, name, '.registered'), '');
  }
  const calls = [];
  const rewards = createClientRewards({
    profiles, listAccounts: () => [],
    openBrowser: async folder => {
      const uid = path.basename(folder);
      const page = {
        url: () => ORIGIN + GROWTH,
        getByRole: () => ({ waitFor: async () => {} }),
        evaluate: async (_, args) => {
          if (args.operation === 'identity') return { uid, personal: true };
          calls.push([uid, args.operation]);
          return { success: true };
        },
      };
      return { pages: () => [page], close: async () => {} };
    },
  });
  await Promise.all([rewards.checkIn('two'), rewards.checkIn('one')]);
  await assert.rejects(rewards.checkIn('not-registered'), /还没有绑定/);
  assert.deepEqual(calls, [['two', 'checkIn'], ['one', 'checkIn']]);
});

test('Edge verifies official check-in, travel reward, and departure without handling credentials', { skip: !chromium || process.platform !== 'win32' }, async t => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  let state = 'arrived', claimed = 0, departed = 0, signin = 0;
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    const method = route.request().method();
    if (url.pathname === GROWTH && method === 'GET') return route.fulfill({
      contentType: 'text/html; charset=utf-8', body: `<!doctype html>
      <h1>WorkBuddy 成长计划</h1>
      <button onclick="document.querySelector('.gs-travel-modal').hidden=false">派猫猫旅行</button>
      <div hidden class="gs-travel-modal"><p>想让 Buddy 今天去哪里逛逛？</p>
      <button onclick="fetch('/fixture/official-ui-depart',{method:'POST'}); this.parentNode.hidden=true">确定派出</button></div>`,
    });
    if (url.pathname === '/billing/meter/daily-checkin' && method === 'POST') {
      return ++signin === 1 ? route.fulfill({ json: { code: 0 } })
        : route.fulfill({ status: 400, json: { code: 10001, msg: '今天已签到，请明天再来' } });
    }
    if (url.pathname === '/activity/growth/buddy/travel/status' && method === 'GET') return route.fulfill({ json: { code: 0, data: { state } } });
    if (url.pathname === '/activity/growth/buddy/travel/claim' && method === 'POST') {
      claimed++;
      state = 'idle';
      return route.fulfill({ json: { code: 0 } });
    }
    if (url.pathname === '/fixture/official-ui-depart' && method === 'POST') {
      departed++;
      state = 'traveling';
      return route.fulfill({ json: { code: 0 } });
    }
    return route.abort();
  });
  const page = await context.newPage();
  const ui = createOfficialUi(page, { actionTimeoutMs: 3500 });
  assert.equal(await ui.submitCheckIn(), '签到成功');
  assert.equal(await ui.submitCheckIn(), '已签到');
  assert.equal(await runBuddyTravel(ui), '已领取礼物并派出 Buddy');
  assert.equal(await runBuddyTravel(ui), '旅行中');
  assert.deepEqual([signin, claimed, departed], [2, 1, 1]);
});

test('the linked personal account returns credit package expiry and independent growth and streak data', { skip: !chromium || process.platform !== 'win32' }, async t => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    const queries = {
      '/billing/meter/get-user-resource-summary': { TotalCredits: '33', Packages: [{ PackageCode: 'pkg-a' }, { PackageCode: 'pkg-b' }] },
      '/billing/meter/get-user-resource-free-packages': { Accounts: [{ PackageCode: 'pkg-a', CycleCapacityRemainPrecise: '10',
        CycleCapacitySizePrecise: '20', CycleEndTime: '2027-01-03 12:30:00', DeductionEndTime: 1810000000000, token: 'discard-this' }], TotalCount: 1 },
      '/billing/meter/get-user-resource-paid-packages': { Accounts: [{ PackageCode: 'pkg-b', CycleCapacityRemainPrecise: '23',
        CycleEndTime: '2027-01-05 12:30:00' }], TotalCount: 1 },
      '/v2/activity/growth/tasks': { tasks: [{ task_code: 'chat_5', title: '聊天', accept_status: 'completed', progress: { current: 5, target: 5 } }] },
      '/activity/growth/buddy/travel/status': { state: 'traveling', arrive_at: 1790000000, daily_limit_reached: false },
      '/activity/growth/buddy/info': { buddy: {} },
      '/activity/growth/buddy/quota': { affordable: 0 },
      '/activity/growth/lottery/summary': { chances: 0, module: { enabled: true } },
      '/activity/growth/streak': { streak: { days: 6 }, redemption_status: { tier_7d_status: 'locked' } },
      '/activity/growth/heatmap': { today: { date: '2026-12-08', is_active: true } },
    };
    if (url.pathname === GROWTH) return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<h1>WorkBuddy 成长计划</h1>' });
    if (url.pathname.endsWith('-packages')) {
      const body = route.request().postDataJSON();
      assert.deepEqual(body.PackageCodes, ['pkg-a', 'pkg-b']);
      assert.deepEqual(body.Status, [0]);
    }
    if (queries[url.pathname]) return route.fulfill({ json: { code: 0, data: queries[url.pathname] } });
    return route.abort();
  });
  const ui = createOfficialUi(await context.newPage());
  const [credits, growth, streak, today] = await Promise.all([ui.readCredits(), ui.readDailyGrowth(), ui.readGrowthStreak(), ui.readGrowthToday()]);
  assert.equal(Number(credits.remaining), credits.segments.reduce((sum, s) => sum + s.remaining, 0));
  assert.equal(credits.segments[0].expiresAt, Date.parse('2027-01-03T12:30:00+08:00'));
  assert.doesNotMatch(JSON.stringify(credits), /discard-this/);
  assert.equal(growth.growth.completed, 1);
  assert.equal(growth.cat.state, 'traveling');
  assert.equal(streak.days, 6);
  assert.equal(today.is_active, true);
});
