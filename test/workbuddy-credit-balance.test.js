'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readDesktopOfficialCredit, normalizeOfficialCredit } = require('../scripts/workbuddy-credit-balance');
const { accountIdentity } = require('../scripts/account-identity');

test('desktop uses authoritative usageLeft, preserving zero, decimals and unlimited', () => {
  assert.equal(normalizeOfficialCredit('1951.48', '2000').credits, 1951.48);
  assert.equal(normalizeOfficialCredit('3207').credits, 3207);
  assert.equal(normalizeOfficialCredit('0').credits, 0);
  assert.equal(normalizeOfficialCredit('-1').unlimited, true);
  assert.equal(normalizeOfficialCredit('unlimited', 'unlimited').unlimited, true);
  assert.equal(normalizeOfficialCredit('unlimited'), null);
  assert.equal(normalizeOfficialCredit(''), null);
});

test('read-only desktop query refuses an account change and keeps enterprise identity separate', async () => {
  const personal = { uid: 'shared', type: 'personal' };
  const education = { uid: 'shared', type: 'ultimate', enterpriseId: 'school' };
  let p = education;
  let switched = false;
  const load = async () => ({ n: function getDaemonClient() {
    return { authGetAccountUsage(options) {
      assert.equal(options.force, true);
      if (switched) p = personal;
      return { usageLeft: '1951.48', usageTotal: '2000' };
    } };
  } });
  const root = { location: { href: 'file:///D:/WorkBuddy/resources/app.asar/renderer/index.html' },
    wb: { account: { profile: () => p } } };
  const snapshot = await readDesktopOfficialCredit('runtime-a1.js', root, load);
  assert.notEqual(accountIdentity(snapshot.identity), accountIdentity(personal));
  assert.equal(normalizeOfficialCredit(snapshot.remaining).credits, 1951.48);
  switched = true;
  assert.equal(await readDesktopOfficialCredit('runtime-a1.js', root, load), null);
});
