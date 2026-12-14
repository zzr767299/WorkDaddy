'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const daemon = fs.readFileSync(path.join(__dirname, '../scripts/daemon.js'), 'utf8');
const inject = fs.readFileSync(path.join(__dirname, '../scripts/inject.js'), 'utf8');

function daemonHarness(options = {}) {
  const start = daemon.indexOf('function officialSwitchAccountKey(');
  const end = daemon.indexOf('async function switchAccountForProfile(', start);
  const calls = [];
  let backups = 0;
  let settled = 0;
  let active = { uid: 'personal-raw' };
  const state = options.state || {
    supported: true,
    current: { uid: 'personal-raw', enterpriseId: 'personal' },
    accounts: [
      { uid: 'personal-raw', enterpriseId: 'personal', isTencent: false },
      { uid: 'enterprise-raw', enterpriseId: 'company-id', isTencent: false },
    ],
  };
  const pending = { ready: Promise.resolve(true), settled: false };
  let fakeNow = Date.now();
  const ctx = vm.createContext({
    PROFILE: { kind: 'workbuddy' },
    DATA_DIR: 'fixture',
    cdp: { connected: true },
    cdpSend: async (method, params) => {
      calls.push({ method, params });
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Runtime.evaluate') {
        if (params.expression.includes('account.profile')) {
          return { result: { value: options.rendererProfile || {
            uid: 'personal-raw', nickname: '个人版', type: 'personal', enterpriseId: '',
          } } };
        }
        if (params.expression.includes('accountSwitch.switchTo')) {
          if (options.switchThrows) {
            active = { uid: 'wdent_enterprise' };
            throw new Error('Execution context was destroyed');
          }
          return { result: { value: options.switchResult || { success: true } } };
        }
        return { result: { value: state } };
      }
      throw new Error('unexpected CDP method');
    },
    listAccounts: () => [{ uid: 'wdent_enterprise', rawUid: 'enterprise-raw', enterpriseId: 'company-id', nickname: '教育版' }],
    currentAccount: () => active,
    sleep: async () => {},
    log() {},
    accountIdentity: account => account.enterpriseId ? 'wdent_' + account.enterpriseId : account.uid,
    Date: { now: () => (fakeNow += 250) },
    armPendingReloadInjection: () => { backups++; return pending; },
    settlePendingReloadInjection: () => { settled++; },
  });
  vm.runInContext(daemon.slice(start, end), ctx);
  return { ctx, calls, state, stats: () => ({ backups, settled }) };
}

test('official multi-account switch uses the official target and arms reload injection', async () => {
  const h = daemonHarness();
  const result = await h.ctx.switchWorkBuddyWithOfficial('wdent_enterprise');
  assert.equal(result.uid, 'wdent_enterprise');
  assert.equal(result.officialMultiAccount, true);
  assert.equal(result.reloadPending.ready instanceof Promise, true);
  assert.deepEqual(h.stats(), { backups: 1, settled: 0 });
  const switchCall = h.calls.find(call => call.method === 'Runtime.evaluate' && call.params.expression.includes('accountSwitch.switchTo'));
  assert.match(switchCall.params.expression, /"uid":"enterprise-raw"/);
  assert.match(switchCall.params.expression, /"enterpriseId":"company-id"/);
});

test('switch source identity comes from the live renderer rather than a lagging auth file', async () => {
  const h = daemonHarness({
    rendererProfile: {
      uid: 'aade8cf0-personal',
      nickname: '个人版',
      type: 'personal',
      enterpriseId: '',
    },
  });
  const profile = await h.ctx.readRendererAccountProfile();
  assert.equal(profile.uid, 'aade8cf0-personal');
  assert.equal(profile.rawUid, 'aade8cf0-personal');
  assert.match(daemon, /liveSourceAccount = typeof readRendererAccountProfile === 'function' \? await readRendererAccountProfile\(\) : null/);
});

test('legacy official clients remain on the existing file-switch fallback', async () => {
  const h = daemonHarness({ state: { supported: false } });
  assert.equal(await h.ctx.switchWorkBuddyWithOfficial('wdent_enterprise'), null);
  assert.deepEqual(h.stats(), { backups: 0, settled: 0 });
  assert.equal(h.calls.some(call => call.params && String(call.params.expression || '').includes('accountSwitch.switchTo')), false);
});

test('official switch failures release the pending reload injection', async () => {
  const h = daemonHarness({ switchResult: { success: false, reason: 'invalid-target' } });
  await assert.rejects(h.ctx.switchWorkBuddyWithOfficial('wdent_enterprise'), /invalid-target/);
  assert.deepEqual(h.stats(), { backups: 1, settled: 1 });
});

test('official reload can destroy the evaluate context after the account already changed', async () => {
  const h = daemonHarness({ switchThrows: true });
  const result = await h.ctx.switchWorkBuddyWithOfficial('wdent_enterprise');
  assert.equal(result.officialMultiAccount, true);
  assert.equal(result.reloadPending.ready instanceof Promise, true);
  assert.deepEqual(h.stats(), { backups: 1, settled: 0 });
});

function injectHarness(config = {}) {
  const start = inject.indexOf('    function installOfficialAccountSwitchBridge()');
  const end = inject.indexOf('\n    installOfficialAccountSwitchBridge();', start);
  assert.ok(start >= 0 && end > start);
  const calls = [], apiCalls = [], disposers = [], toasts = [];
  const original = function (channel, payload) {
    calls.push({ channel, payload, receiver: this });
    return Promise.resolve({ passthrough: true });
  };
  const window = { wb: { invoke: original } };
  const ctx = vm.createContext({
    window,
    PROFILE_ID: 'workbuddy-cn',
    root: {},
    toast: (...args) => toasts.push(args),
    acSwitchConversationId: () => 'conversation-1',
    registerDisposer: fn => disposers.push(fn),
    api: async (route, requestOptions) => {
      apiCalls.push({ route, options: requestOptions });
      if (config.rejectMessage) throw new Error(config.rejectMessage);
      if (route === '/api/accounts') {
        return {
          accounts: [{
            uid: 'wdent_enterprise',
            rawUid: 'enterprise-raw',
            enterpriseId: 'company-id',
          }],
        };
      }
      return { ok: true, autoCopy: { jobId: 'sync-job' } };
    },
    Object,
    Promise,
  });
  vm.runInContext(inject.slice(start, end), ctx);
  const handle = ctx.installOfficialAccountSwitchBridge();
  return { window, original, handle, calls, apiCalls, disposers, toasts };
}

test('injected official account menu is routed through WorkDaddy without recursive invoke', async () => {
  const h = injectHarness();
  const passthrough = await h.window.wb.invoke('other.channel', { value: 1 });
  assert.equal(passthrough.passthrough, true);
  assert.equal(h.calls.length, 1);

  const switched = await h.window.wb.invoke('accountSwitch.switchTo', {
    uid: 'enterprise-raw',
    enterpriseId: 'company-id',
    isTencent: false,
    navigateTo: '/home',
  });
  assert.equal(switched.success, true);
  assert.equal(switched.ok, true);
  assert.equal(h.calls.length, 1, 'the intercepted call must not invoke the old official handler');
  assert.equal(h.apiCalls.length, 2);
  assert.equal(h.apiCalls[0].route, '/api/accounts');
  const body = JSON.parse(h.apiCalls[1].options.body);
  assert.equal(body.uid, 'wdent_enterprise');
  assert.deepEqual(body.officialTarget, {
    uid: 'enterprise-raw',
    enterpriseId: 'company-id',
    isTencent: false,
    navigateTo: '/home',
  });
  assert.equal(body.currentConversationId, 'conversation-1');
  assert.equal(h.disposers.length, 1);
});

test('reinjection restores the original official invoke function', async () => {
  const h = injectHarness();
  assert.notEqual(h.window.wb.invoke, h.original);
  h.handle.dispose();
  h.handle.dispose();
  assert.equal(h.window.wb.invoke, h.original);
});

test('a renderer reload during switch is treated as success without a false toast', async () => {
  const h = injectHarness({ rejectMessage: 'Failed to fetch' });
  const result = await h.window.wb.invoke('accountSwitch.switchTo', {
    uid: 'enterprise-raw',
    enterpriseId: 'company-id',
  });
  assert.equal(result.success, true);
  assert.equal(result.reloading, true);
  assert.equal(h.toasts.length, 0);
});

test('WorkDaddy-initiated official switches confirm only the native task prompt', () => {
  const start = inject.indexOf('    function installOfficialAccountSwitchPromptBridge()');
  const end = inject.indexOf('\n    installOfficialAccountSwitchPromptBridge();', start);
  assert.ok(start >= 0 && end > start);
  const replies = [], disposers = [];
  let listener = null;
  const window = {
    __wbOn(channel, fn) {
      assert.equal(channel, 'workbuddy:accountSwitch:prompt');
      listener = fn;
      return () => { listener = null; };
    },
    workbuddyDesktop: {
      invoke: async (channel, payload) => replies.push({ channel, payload }),
    },
  };
  const ctx = vm.createContext({
    window,
    PROFILE_ID: 'workbuddy-cn',
    registerDisposer: fn => disposers.push(fn),
  });
  vm.runInContext(inject.slice(start, end), ctx);
  ctx.installOfficialAccountSwitchPromptBridge();
  window.__wbsOfficialSwitchAutoAccept = true;
  listener({ requestId: 'request-1', kind: 'confirm' });
  window.__wbsOfficialSwitchAutoAccept = true;
  listener({ requestId: 'request-2', kind: 'mfa' });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].channel, 'accountSwitchPrompt.reply');
  assert.equal(replies[0].payload.requestId, 'request-1');
  assert.equal(replies[0].payload.accepted, true);
  assert.equal(disposers.length, 1);
});
