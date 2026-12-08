'use strict';

const fs = require('node:fs');
const { fileURLToPath } = require('node:url');

function readCreditNumber(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value.trim()))) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function normalizeOfficialCredit(remaining, total, reset) {
  const value = remaining === 'unlimited' && total === 'unlimited' ? -1 : readCreditNumber(remaining);
  const capacity = readCreditNumber(total);
  if (value === null || value < -1 || (value < 0 && value !== -1)) return null;
  const unlimited = value === -1;
  const stamp = typeof reset === 'number' ? reset : typeof reset === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(reset) ? Date.parse(reset) : 0;
  const cycleResetTime = Number.isFinite(stamp) && stamp > 0 ? (stamp < 1e12 ? stamp * 1000 : stamp) : null;
  return { credits: unlimited ? null : value, unlimited, cycleResetTime, count: 0, totalDosage: 0,
    meterCredits: unlimited ? null : value, packageCredits: 0, meterError: null, packageError: null,
    segments: value > 0 && capacity >= value && cycleResetTime
      ? [{ remaining: value, total: capacity, expiresAt: cycleResetTime, source: '企业配额' }] : [] };
}

const runtimeFiles = new Map();
function findWorkBuddyCreditRuntime(target) {
  const url = new URL(target);
  if (url.protocol !== 'file:' || !url.pathname.endsWith('/app.asar/renderer/index.html')) return null;
  const file = fileURLToPath(new URL('../', url)).replace(/[\\/]$/, '');
  if (runtimeFiles.has(file)) return runtimeFiles.get(file);
  const fd = fs.openSync(file, 'r');
  try {
    const prefix = Buffer.alloc(16);
    if (fs.readSync(fd, prefix, 0, 16, 0) !== 16) return null;
    const bytes = prefix.readUInt32LE(12);
    if (bytes < 2 || bytes > 32 * 1024 * 1024) return null;
    const index = Buffer.alloc(bytes);
    if (fs.readSync(fd, index, 0, bytes, 16) !== bytes) return null;
    const assets = JSON.parse(index).files?.renderer?.files?.assets?.files || {};
    const archiveBase = 8 + prefix.readUInt32LE(4);
    const names = Object.keys(assets).filter(name => {
      const entry = assets[name];
      if (!/^runtime-[\w-]+\.js$/.test(name) || entry.unpacked || !Number.isSafeInteger(entry.size)
        || entry.size <= 0 || entry.size > 4 * 1024 * 1024 || !/^\d+$/.test(entry.offset || '')) return false;
      const position = archiveBase + Number(entry.offset);
      if (!Number.isSafeInteger(position)) return false;
      const content = Buffer.alloc(entry.size);
      return fs.readSync(fd, content, 0, content.length, position) === content.length
        && content.includes('authGetAccountUsage:') && content.includes('getDaemonClient as ');
    });
    const result = names.length === 1 ? names[0] : null;
    runtimeFiles.set(file, result);
    return result;
  } finally { fs.closeSync(fd); }
}

// Invoked in the already signed-in official renderer, using its own read-only
// account usage method. Only identity and numeric fields are projected.
async function readDesktopOfficialCredit(asset, root = globalThis, load = href => import(href)) {
  if (!/^runtime-[\w-]+\.js$/.test(asset || '')) return null;
  const here = new URL(root.location.href);
  if (here.protocol !== 'file:' || !here.pathname.endsWith('/app.asar/renderer/index.html')) return null;
  async function identity() {
    const p = await root.wb?.account?.profile?.();
    if (typeof p?.uid !== 'string' || !p.uid) return null;
    return { uid: p.uid, type: typeof p.type === 'string' ? p.type : '', enterpriseId: typeof p.enterpriseId === 'string' ? p.enterpriseId : '' };
  }
  const before = await identity();
  if (!before) return null;
  const mod = await load(new URL('./assets/' + asset, here).href);
  const getClient = Object.values(mod).find(fn => typeof fn === 'function' && fn.name === 'getDaemonClient');
  if (!getClient) return null;
  const client = await getClient();
  const usage = await client?.authGetAccountUsage?.({ force: true, locale: 'zh-CN' });
  const after = await identity();
  if (!usage || !after || JSON.stringify(before) !== JSON.stringify(after)) return null;
  const scalar = v => typeof v === 'number' || typeof v === 'string' ? v : null;
  return { identity: before, remaining: scalar(usage.usageLeft), total: scalar(usage.usageTotal),
    reset: before.enterpriseId || ['ultimate', 'exclusive'].includes(before.type) ? scalar(usage.refreshAt) : null };
}

module.exports = { findWorkBuddyCreditRuntime, readDesktopOfficialCredit, normalizeOfficialCredit };
