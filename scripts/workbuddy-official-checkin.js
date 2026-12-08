'use strict';

function readWorkBuddyCheckinReceipt(message) {
  if (message === '[Checkin] claimDailyCheckin success') return 'claimed';
  if (message === '[pc_fusion_carousel] 校正：本地与后端一致(已签)，移除签到卡，剩余=') return 'already';
  return null;
}

function isOfficialWorkBuddyCheckinSource(target, source) {
  try {
    const page = new URL(target);
    const script = new URL(source);
    const renderer = page.pathname.slice(0, page.pathname.lastIndexOf('/') + 1);
    return page.protocol === 'file:' && script.protocol === 'file:'
      && renderer.endsWith('/app.asar/renderer/') && script.host === page.host
      && script.pathname.startsWith(renderer) && /\.(?:m?js)$/.test(script.pathname);
  } catch (_) {
    return false;
  }
}

// Serialized into the existing local renderer connection. Read only the
// active profile's identity. The official button owns authentication.
async function workBuddyCheckinPanel(expectedUid, click, doc = document, account = globalThis.wb?.account) {
  let profile;
  try { profile = await account?.profile?.(); } catch (_) {}
  const uid = String(profile?.uid || '');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return { state: 'not-ready' };
  if (profile.enterpriseId || ['ultimate', 'exclusive'].includes(profile.type)) return { state: 'enterprise' };
  if (expectedUid && uid !== expectedUid) return { state: 'other-account' };
  if (!click) return { uid, state: 'ready' };
  if (doc.visibilityState !== 'visible' || !doc.hasFocus()) return { uid, state: 'background' };
  const matches = Array.from(doc.querySelectorAll('button[id="go"], a[id="go"], [role="button"][id="go"]')).filter(el => {
    if (el.closest('[data-wbs-root], .wbs-panel') || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    const label = String(el.innerText || el.getAttribute('aria-label') || '').trim();
    if (!/^(?:签到|立即签到|去签到|每日签到|签到领积分|签到领取积分|领取签到积分)$/.test(label)) return false;
    const rect = el.getBoundingClientRect();
    const style = doc.defaultView.getComputedStyle(el);
    if (rect.width <= 0 || rect.height <= 0 || style.visibility !== 'visible' || style.display === 'none') return false;
    const hit = doc.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return hit === el || !!hit && el.contains(hit);
  });
  if (matches.length !== 1) return { uid, state: 'absent' };
  matches[0].click();
  return { uid, state: 'clicked' };
}

const FAILURE = {
  'other-account': '请先在 WorkBuddy 登录或切换到该账号',
  enterprise: '当前为企业账号，请在 WorkBuddy 官方界面查看签到资格',
  background: '请把 WorkBuddy 切到前台并打开首页',
  'not-ready': '无法确认 WorkBuddy 当前登录账号',
  absent: '未找到可用的官方签到卡，请在 WorkBuddy 首页查看签到活动',
  unconfirmed: '已点击官方签到，未收到成功确认；请查看 WorkBuddy 签到状态',
};

async function runWorkBuddyCheckin({
  inspect, receipt, readOnly = false, timeoutMs = 6500, now = Date.now,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
}) {
  const deadline = now() + timeoutMs;
  let clicked = false;
  let state = 'not-ready';
  const failure = reason => ({ ok: false, reason, message: FAILURE[reason] });
  do {
    // Never click before checking both the active account and any confirmed
    // receipt; never click a second time after an ambiguous result.
    state = await inspect(false);
    if (state === 'other-account' || state === 'enterprise') return failure(state);
    if (state !== 'not-ready') {
      const confirmed = receipt();
      if (confirmed) return { ok: true, code: 0, already: confirmed === 'already', message: '官方签到已确认' };
      if (!readOnly && !clicked) {
        state = await inspect(true);
        if (state === 'other-account' || state === 'enterprise') return failure(state);
        clicked = state === 'clicked';
      }
    }
    if (readOnly || now() >= deadline) break;
    await wait(Math.min(200, deadline - now()));
  } while (true);
  return failure(clicked ? 'unconfirmed' : state === 'ready' ? 'absent' : state);
}

function workBuddyCheckinPreset(preset, clientBrowser = false) {
  if (clientBrowser) return workBuddyRewardsPreset(preset, false);
  return {
    ...preset,
    revision: 2,
    upgradeFromContentHashes: ['2dda13af4817c8783ca8cf7e7796ad42e48679f967bb9f30149a381664dec192'],
    name: '当前账号官方签到',
    description: '通过前台 WorkBuddy 首页的官方签到卡为当前登录账号签到。只记录官方确认的结果；切换账号请使用 WorkBuddy 正常登录流程。',
    trigger: { ...preset.trigger, types: [...preset.trigger.types, 'accountSwitched'] },
    steps: [
      { op: 'account.checkin', saveAs: 'checkin' },
      { op: 'logic.assert', condition: { left: '{{vars.checkin.ok}}', operator: 'truthy' },
        message: '当前账号签到未确认，请查看上一步日志' },
    ],
  };
}

function workBuddyRewardsPreset(preset, travel) {
  const previous = travel ? 'e330c49b5221fdd8b0390d8d85820d3ae6e9d382aa45afa2039863fcd4785223'
    : '2dda13af4817c8783ca8cf7e7796ad42e48679f967bb9f30149a381664dec192';
  const op = travel ? 'account.buddyTravel' : 'account.checkin';
  return {
    ...preset,
    revision: 3,
    upgradeFromContentHashes: [previous],
    description: travel ? '为已绑定网页登录的个人账号自动派猫猫、领取旅行礼物。'
      : '依次为已绑定网页登录的个人账号签到，不切换客户端。今日已签到则跳过。',
    steps: [
      { op: 'account.forEach', accounts: 'all', switch: false, steps: [
        { op: 'logic.catch', steps: [
          { op, saveAs: 'rewardResult' },
          { op: 'logic.assert', condition: { left: '{{vars.rewardResult.ok}}', operator: 'truthy' }, message: '该账号的官方操作未确认' },
        ], onError: [{ op: 'vars.set', key: 'hadError', value: true }] },
      ] },
      { op: 'logic.assert', condition: { left: '{{vars.hadError}}', operator: 'falsy' },
        message: travel ? '部分账号 Buddy 操作失败，请查看运行记录' : '部分账号签到失败，请查看运行记录' },
    ],
  };
}

module.exports = { readWorkBuddyCheckinReceipt, isOfficialWorkBuddyCheckinSource, workBuddyCheckinPanel, runWorkBuddyCheckin, workBuddyCheckinPreset, workBuddyRewardsPreset };
