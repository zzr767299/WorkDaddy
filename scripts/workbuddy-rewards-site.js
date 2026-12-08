'use strict';

const { extractCreditSegments, mergeCreditSegments } = require('./credit-segments');
const { normalizeDailyProgress } = require('./growth-daily');
const { normalizeGrowthStreak } = require('./growth-active');

const ORIGIN = 'https://www.workbuddy.cn';
const GROWTH = '/profile/growth-center';
const SITE_OPERATIONS = Object.freeze({
  identity: { path: '/console/account', method: 'GET' },
  credits: { path: '/billing/meter/get-user-resource-summary', method: 'POST' },
  freePackages: { path: '/billing/meter/get-user-resource-free-packages', method: 'POST' },
  paidPackages: { path: '/billing/meter/get-user-resource-paid-packages', method: 'POST' },
  tasks: { path: '/v2/activity/growth/tasks', method: 'GET' },
  streak: { path: '/activity/growth/streak', method: 'GET' },
  today: { path: '/activity/growth/heatmap', method: 'GET' },
  buddy: { path: '/activity/growth/buddy/info', method: 'GET' },
  quota: { path: '/activity/growth/buddy/quota', method: 'GET' },
  lottery: { path: '/activity/growth/lottery/summary', method: 'GET' },
  status: { path: '/activity/growth/buddy/travel/status', method: 'GET' },
  checkIn: { path: '/billing/meter/daily-checkin', method: 'POST' },
  claim: { path: '/activity/growth/buddy/travel/claim', method: 'POST' },
});

function sameOfficialPage(raw) {
  try {
    const url = new URL(raw);
    return url.origin === ORIGIN && url.pathname === GROWTH && !url.username && !url.password;
  } catch (_) { return false; }
}

function createOfficialUi(page, { actionTimeoutMs = 12000 } = {}) {
  let opened = false;
  let opening;
  const dialog = () => page.locator('.gs-travel-modal:visible');

  function assertInScope() {
    if (!sameOfficialPage(page.url())) throw new Error('独立浏览器账号未登录或不在官方成长页');
  }

  async function open() {
    if (!opened) {
      if (!opening) opening = (async () => {
        if (!sameOfficialPage(page.url())) await page.goto(ORIGIN + GROWTH, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await page.getByRole('heading', { name: 'WorkBuddy 成长计划', exact: true })
          .waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
        assertInScope();
        opened = true;
      })().finally(() => { opening = null; });
      await opening;
    }
    assertInScope();
  }

  async function call(operation, body = {}) {
    const route = SITE_OPERATIONS[operation];
    if (!route) throw new Error('不支持此官方操作');
    await open();
    // Chrome sends its own normal same-origin session. No credential is
    // queried or copied, and neither redirects nor arbitrary URLs are allowed.
    return page.evaluate(async ({ route, operation, body, origin, pathname, timeout }) => {
      if (location.origin !== origin || location.pathname !== pathname) return { authenticated: false };
      try {
        const r = await fetch(route.path, {
          method: route.method, credentials: 'same-origin', redirect: 'error',
          headers: route.method === 'POST' ? { 'Content-Type': 'application/json' } : {},
          body: route.method === 'POST' ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(timeout),
        });
        const j = await r.json().catch(() => null);
        const msg = typeof j?.msg === 'string' ? j.msg : (typeof j?.message === 'string' ? j.message : '');
        const code = j?.code === null || j?.code === undefined || j?.code === '' ? null : Number(j.code);
        const result = {
          authenticated: r.status !== 401 && r.status !== 403,
          success: r.ok && code === 0,
          already: operation === 'checkIn' && code === 10001 && /^(?:(?:今天|今日|您)?已(?:经)?签到)(?:$|[，。！、！\s]|了)/.test(msg.trim()),
        };
        if (operation === 'identity' && r.ok && code === 0) {
          const uid = j?.data?.uid;
          if (typeof uid === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(uid)) result.uid = uid;
          result.personal = j?.data?.isCurrentOneIdEnterprise === false && !j?.data?.enterpriseId && !j?.data?.enterprise_id;
        }
        if (operation === 'credits' && result.success && ['string', 'number'].includes(typeof j?.data?.TotalCredits)) {
          result.remaining = j.data.TotalCredits;
          result.packageCodes = (Array.isArray(j.data.Packages) ? j.data.Packages : []).map(x => x?.PackageCode)
            .filter(x => typeof x === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(x));
        }
        if (result.success && ['freePackages', 'paidPackages'].includes(operation) && Array.isArray(j?.data?.Accounts)) {
          const allowed = /^(?:Package(?:Code|Name)|(?:SlicePeriod|Cycle)?Capacity(?:Remain|Size)(?:Precise)?|(?:DeductionEnd|Expired|SlicePeriodEnd|PackageEnd|CycleEnd|Expire|End)Time|EndAt|ExpireAt)$/;
          result.packages = j.data.Accounts.slice(0, 200).map(row => Object.fromEntries(
            Object.entries(row || {}).filter(([k, v]) => allowed.test(k) && (typeof v === 'number' || typeof v === 'string'))
              .map(([k, v]) => [k, typeof v === 'string' && /Time$/.test(k) && /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d$/.test(v)
                ? v.replace(' ', 'T') + '+08:00' : v])));
          result.count = Number(j.data.TotalCount);
        }
        if (result.success && operation === 'tasks' && Array.isArray(j?.data?.tasks)) {
          result.tasks = j.data.tasks.slice(0, 100).map(task => ({
            task_code: task.task_code, title: task.title, description: task.description, task_desc: task.task_desc,
            tag: task.tag, valid_end: task.valid_end, reward_credit: task.reward_credit, reward_energy: task.reward_energy,
            reward_buddy: task.reward_buddy === true, accept_status: task.accept_status,
            progress: { current: task.progress?.current, target: task.progress?.target },
          }));
        }
        if (result.success && operation === 'streak' && j?.data?.streak) {
          const d = j.data, s = d.streak, x = d.redemption_status || {};
          result.streak = { streak: { days: s.days, next_tier: s.next_tier, next_tier_remaining: s.next_tier_remaining },
            makeup_cards: { balance: d.makeup_cards?.balance },
            redemption_status: { remaining_days: x.remaining_days,
              tier_7d_status: x.tier_7d_status, tier_14d_status: x.tier_14d_status, tier_28d_status: x.tier_28d_status,
              tiers: Array.isArray(x.tiers) ? x.tiers.slice(0, 3).map(t => ({ tier: t.tier, days: t.days, status: t.status,
                credit: t.credit, energy: t.energy, cards: t.cards, chances: t.chances })) : [] } };
        }
        if (result.success && operation === 'today' && /^\d{4}-\d{2}-\d{2}$/.test(j?.data?.today?.date || '')) {
          result.today = { ok: true, date: j.data.today.date, is_active: j.data.today.is_active === true, score: Number(j.data.today.score) || 0 };
        }
        if (result.success && operation === 'buddy') result.activeBuddy = !!j?.data?.buddy;
        if (result.success && operation === 'quota') result.quota = { affordable: j?.data?.affordable, balance: j?.data?.balance, max_open_count: j?.data?.max_open_count };
        if (result.success && operation === 'lottery') result.lottery = { chances: j?.data?.chances, module: { enabled: j?.data?.module?.enabled === true } };
        if (operation === 'status' && result.success && j?.data && typeof j.data === 'object') {
          result.state = ['idle', 'arrived', 'traveling'].includes(j.data.state) ? j.data.state : null;
          result.finished = j.data.daily_limit_reached === true;
          result.unavailable = j.data.available === false;
          result.travel = { state: result.state, available: j.data.available, daily_limit_reached: result.finished,
            arrive_at: j.data.arrive_at, reward_credit: j.data.reward_credit, reward_energy: j.data.reward_energy };
        }
        return result;
      } catch (_) { return { failed: true }; }
    }, { route, operation, body, origin: ORIGIN, pathname: GROWTH, timeout: actionTimeoutMs });
  }

  function requireSession(result) {
    if (result.authenticated === false) throw new Error('请在独立浏览器中重新登录官方账号');
    if (result.failed) throw new Error('官方服务未响应，未确认本次操作');
  }

  async function submitCheckIn() {
    const result = await call('checkIn');
    requireSession(result);
    if (result.already) return '已签到';
    if (result.success) return '签到成功';
    throw new Error('官方没有确认签到或该账号不参与签到');
  }

  async function identify() {
    const result = await call('identity');
    if (!result.uid || !result.personal) return null;
    return result.uid;
  }

  async function readCredits() {
    const result = await call('credits');
    requireSession(result);
    if (!result.success || result.remaining == null) return null;
    if (Number(result.remaining) === 0) return { remaining: result.remaining, segments: [] };
    const codes = [...new Set(result.packageCodes || [])].slice(0, 100);
    if (!codes.length) return { remaining: result.remaining, segments: null };
    async function list(op, extra) {
      const records = [];
      for (let page = 1; page <= 8; page++) {
        const r = await call(op, { PageNumber: page, PageSize: 200, Status: [0], PackageCodes: codes, ...extra });
        if (!Array.isArray(r.packages)) return null;
        records.push(...r.packages);
        if (records.length >= r.count || r.packages.length < 200) return records;
      }
      return null;
    }
    const [free, paid] = await Promise.all([list('freePackages', { NeedInUsage: true }), list('paidPackages', {})]);
    return { remaining: result.remaining, segments: free && paid ? mergeCreditSegments(extractCreditSegments([...free, ...paid], '积分包')) : null };
  }

  async function readGrowthStreak() {
    const r = await call('streak');
    requireSession(r);
    return normalizeGrowthStreak(r.streak);
  }

  async function readGrowthToday() {
    const r = await call('today');
    requireSession(r);
    if (!r.today) throw new Error('今日活跃暂不可用');
    return r.today;
  }

  async function readDailyGrowth() {
    await open();
    const [tasks, status, buddy, quota, lottery] = await Promise.all(
      ['tasks', 'status', 'buddy', 'quota', 'lottery'].map(op => call(op)));
    requireSession(tasks);
    if (!Array.isArray(tasks.tasks) || !status.travel) throw new Error('成长计划暂不可用');
    return normalizeDailyProgress(tasks.tasks, { ...status.travel,
      ...(buddy.success && !buddy.activeBuddy ? { available: false } : {}) }, {
      buddyKnown: buddy.success, activeBuddy: buddy.activeBuddy, gacha: quota.quota, lottery: lottery.lottery,
    });
  }

  async function readTravel() {
    const result = await call('status');
    requireSession(result);
    if (!result.success) return 'unavailable';
    if (result.unavailable) return 'locked';
    if (result.state === 'arrived' || result.state === 'traveling') return result.state;
    if (result.finished) return 'finished';
    return result.state || 'unavailable';
  }

  async function exactlyOneClick(scope, name) {
    assertInScope();
    const target = scope.getByRole('button', { name, exact: true }).filter({ visible: true });
    if ((await target.count()) !== 1 || !(await target.isEnabled())) throw new Error('官方按钮不可用或不唯一');
    await target.click({ timeout: actionTimeoutMs });
  }

  async function click(action) {
    if (action === 'claim') {
      const result = await call('claim');
      requireSession(result);
      if (!result.success) throw new Error('官方没有确认旅行领奖');
      return;
    }
    if (action !== 'depart') throw new Error('未识别的官方操作');
    await open();
    if (await readTravel() !== 'idle') throw new Error('官方旅行状态已变化');
    await exactlyOneClick(page, '派猫猫旅行');
  }

  async function finishDeparture() {
    assertInScope();
    const modal = dialog().filter({ hasText: '想让 Buddy 今天去哪里逛逛？' });
    await modal.first().waitFor({ state: 'visible', timeout: actionTimeoutMs }).catch(() => {});
    if ((await modal.count()) !== 1) throw new Error('未找到官方旅行地点窗口');
    await exactlyOneClick(modal, '确定派出');
  }

  async function waitFor(area, states) {
    if (area !== 'travel') throw new Error('未识别的官方状态');
    const deadline = Date.now() + actionTimeoutMs;
    do {
      const state = await readTravel();
      if (states.includes(state)) return state;
      await new Promise(resolve => setTimeout(resolve, 350));
    } while (Date.now() < deadline);
    throw new Error('未收到官方确认，停止本次操作');
  }
  return { identify, submitCheckIn, readCredits, readGrowthStreak, readGrowthToday, readDailyGrowth, readTravel, click, finishDeparture, waitFor };
}

async function runBuddyTravel(ui) {
  let state = await ui.readTravel();
  if (state === 'traveling') return '旅行中';
  if (state === 'finished') return '今日旅行已用完';
  if (state === 'locked') return '未领养 Buddy，跳过';
  let claimed = false;
  if (state === 'arrived') {
    await ui.click('claim');
    state = await ui.waitFor('travel', ['idle', 'finished', 'traveling']);
    claimed = true;
  }
  if (state === 'finished' || state === 'traveling') return '已领取旅行礼物';
  if (state !== 'idle') throw new Error('无法确认官方 Buddy 旅行状态');
  await ui.click('depart');
  await ui.finishDeparture();
  await ui.waitFor('travel', ['traveling']);
  return claimed ? '已领取礼物并派出 Buddy' : '已派出 Buddy';
}

module.exports = { ORIGIN, GROWTH, sameOfficialPage, createOfficialUi, runBuddyTravel };
