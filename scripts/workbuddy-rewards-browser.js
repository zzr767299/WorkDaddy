'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const { ORIGIN, GROWTH, createOfficialUi, runBuddyTravel } = require('./workbuddy-rewards-site');

const PROFILE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const messages = {
  'unbound': '此账号还没有绑定有效的网页登录，请在自动化页绑定',
  'browser': '无法启动独立的 Edge 官方会话',
  'mismatch': '网页登录账号不在当前 WorkDaddy 个人账号列表中',
  'sign-in': '请完成官网登录后再试',
};

function createClientRewards({ profiles, listAccounts, openBrowser } = {}) {
  const known = new Map();
  const growthReads = new Map();
  let queue = Promise.resolve();
  let binding = { status: 'idle' };
  let bindingPromise = null;

  const assertActive = cancelled => {
    if (cancelled?.()) throw new Error('任务已停止');
  };
  function enqueue(action) {
    const next = queue.then(action);
    queue = next.catch(() => {});
    return next;
  }

  async function names() {
    const dirs = await fs.readdir(profiles, { withFileTypes: true })
      .catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    const available = [];
    for (const dir of dirs) {
      if (!PROFILE_NAME.test(dir.name) || !dir.isDirectory()) continue;
      try { await fs.access(path.join(profiles, dir.name, '.registered')); available.push(dir.name); }
      catch (_) {}
    }
    return available.sort();
  }

  async function open(name, interactive) {
    const folder = path.join(profiles, name);
    await fs.mkdir(folder, { recursive: true });
    if (!(await fs.lstat(folder)).isDirectory()) throw new Error(messages.browser);
    try {
      const launch = openBrowser || ((dir, options) => createRequire(path.join(__dirname, 'official-rewards-runtime', 'package.json'))('playwright-core')
        .chromium.launchPersistentContext(dir, options));
      const context = await launch(folder, {
        channel: 'msedge', headless: !interactive, acceptDownloads: false, timeout: 15000,
      });
      try {
        const page = context.pages()[0] || await context.newPage();
        return { page, folder, ui: createOfficialUi(page), close: () => context.close() };
      } catch (error) {
        await context.close().catch(() => {});
        throw error;
      }
    } catch (_) { throw new Error(messages.browser); }
  }

  async function withAccount(uid, cancelled, action) {
    return enqueue(async () => {
      assertActive(cancelled);
      const found = await names();
      const preferred = known.get(uid);
      const candidates = preferred && found.includes(preferred) ? [preferred, ...found.filter(name => name !== preferred)] : found;
      let browserError = null;
      for (const name of candidates) {
        assertActive(cancelled);
        let session;
        try { session = await open(name, false); }
        catch (error) { browserError = error; continue; }
        try {
          const active = await session.ui.identify().catch(() => null);
          if (active !== uid) {
            if (known.get(uid) === name) known.delete(uid);
            if (active) known.set(active, name);
            continue;
          }
          known.set(uid, name);
          assertActive(cancelled);
          return await action(session.ui);
        } finally { await session.close().catch(() => {}); }
      }
      throw browserError || new Error(messages.unbound);
    });
  }

  function takeAction(ui, cancelled) {
    return {
      ...ui,
      click: action => { assertActive(cancelled); return ui.click(action); },
      finishDeparture: () => { assertActive(cancelled); return ui.finishDeparture(); },
    };
  }

  async function enroll(accepted) {
    const name = 'account-' + randomUUID();
    const session = await open(name, true);
    try {
      await session.page.goto(ORIGIN + GROWTH, { waitUntil: 'domcontentloaded', timeout: 25000 });
      binding = { status: 'waiting' };
      const deadline = Date.now() + 180000;
      do {
        // Only the official origin may confirm identity; never handle the login form.
        const active = await session.ui.identify().catch(() => null);
        if (active) {
          if (!accepted.has(active)) throw new Error(messages.mismatch);
          await fs.writeFile(path.join(session.folder, '.registered'), 'official-browser-profile\n');
          known.set(active, name);
          return;
        }
        if (session.page.isClosed()) throw new Error(messages['sign-in']);
        await new Promise(resolve => setTimeout(resolve, 850));
      } while (Date.now() < deadline);
      throw new Error(messages['sign-in']);
    } finally { await session.close().catch(() => {}); }
  }

  function startEnrollment() {
    if (bindingPromise) return binding;
    const accepted = new Set(listAccounts().map(a => String(a.uid)).filter(uid => uid && !uid.startsWith('wdent_')));
    binding = { status: 'opening' };
    bindingPromise = enroll(accepted).then(() => { binding = { status: 'bound' }; },
      error => { binding = { status: 'failed', message: safeRewardError(error) }; })
      .finally(() => { bindingPromise = null; });
    return binding;
  }

  function growth(uid) {
    const cached = growthReads.get(uid);
    if (cached && cached.until > Date.now()) return cached.promise;
    const promise = withAccount(uid, null, async ui => {
      const [progress, streak, today] = await Promise.allSettled([ui.readDailyGrowth(), ui.readGrowthStreak(), ui.readGrowthToday()]);
      return { progress: progress.value, streak: streak.value, today: today.value };
    }).catch(error => { growthReads.delete(uid); throw error; });
    growthReads.set(uid, { promise, until: Date.now() + 15000 });
    if (growthReads.size > 100) growthReads.delete(growthReads.keys().next().value);
    return promise;
  }

  return {
    startEnrollment,
    enrollmentStatus: () => binding,
    checkIn: (uid, cancelled) => withAccount(uid, cancelled, ui => ui.submitCheckIn()),
    credits: uid => withAccount(uid, null, ui => ui.readCredits()),
    growth,
    travel: (uid, cancelled) => withAccount(uid, cancelled, ui => runBuddyTravel(takeAction(ui, cancelled))),
  };
}

function safeRewardError(error) {
  const text = error?.message;
  return typeof text === 'string' && /^[\p{Script=Han}BuddyEdge，、。 ]{2,80}$/u.test(text) ? text : '无法确认官方操作结果';
}

module.exports = { createClientRewards, safeRewardError };
