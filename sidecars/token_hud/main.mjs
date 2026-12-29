/**
 * Token HUD — read-only Antigravity sidecar.
 *
 * UI location: Antigravity App's Auxiliary Pane (SIDECAR_UI_ENTRYPOINT_AUX_PANE).
 * Data:
 *   - usage / cache / speed: local transcript.jsonl
 *   - context window max: Antigravity local RPC (StreamAgentStateUpdates)
 *   - Gemini pool quota: Antigravity local RPC (RetrieveUserQuotaSummary)
 *
 * No writes to Antigravity session/transcript data, no external network calls,
 * no persistent secrets. Only a tiny weekly-quota cap cache is written into
 * the sidecar's own data directory. The CSRF token stays in memory only.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';
import { summarizeTranscriptText } from './stats.mjs';
import { mapQuota, rpcJson, streamContextWindowUsage } from './rpc.mjs';
import {
  WEEK_MS,
  buildLocalQuotaUsage,
  parseUsageTranscriptText,
  summarizeLocalUsage,
  updateCycleTracker,
} from './usage.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONVERSATION_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/;

const app = new SidecarApp();

function normalizeConversationId(value) {
  return typeof value === 'string' && CONVERSATION_RE.test(value) ? value : null;
}

/* ------------------------------------------------------------------------- */
/* Locate Antigravity app data and its transcripts                           */
/* ------------------------------------------------------------------------- */

let dirsCache = { key: '', at: 0, dirs: [] };

function appDataDirs() {
  const key = `${process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR || ''}\0${process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || ''}`;
  if (dirsCache.key === key && Date.now() - dirsCache.at < 30_000) return dirsCache.dirs;

  const found = new Set();
  const add = (dir) => {
    if (typeof dir !== 'string' || !dir) return;
    const resolved = resolve(dir);
    if (!existsSync(join(resolved, 'brain'))) return;
    let canonical = resolved;
    try {
      canonical = realpathSync(resolved);
    } catch {
      /* fall back to resolved path */
    }
    found.add(canonical);
  };

  add(process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR);

  const exeData = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (exeData) {
    // <appData>/sidecar_data/<plugin>/<sidecar>/data/... ; the app data root
    // is the directory that owns sidecar_data.
    let dir = resolve(exeData);
    for (let depth = 0; depth < 12 && dir && dir !== dirname(dir); depth += 1) {
      if (basename(dir) === 'sidecar_data') {
        add(dirname(dir));
        break;
      }
      dir = dirname(dir);
    }
  }

  // Always also consider the standard location (covers standalone testing).
  add(join(homedir(), '.gemini', 'antigravity'));
  try {
    for (const name of readdirSync(join(homedir(), '.gemini'))) add(join(homedir(), '.gemini', name));
  } catch {
    /* no ~/.gemini */
  }

  const dirs = [...found];
  dirsCache = { key, at: Date.now(), dirs };
  return dirs;
}

function transcriptPath(conversationId) {
  for (const appData of appDataDirs()) {
    const candidate = join(appData, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function latestConversationId() {
  let best = null;
  for (const appData of appDataDirs()) {
    const brain = join(appData, 'brain');
    let entries;
    try {
      entries = readdirSync(brain, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !CONVERSATION_RE.test(entry.name)) continue;
      const file = join(brain, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        const info = statSync(file);
        if (!best || info.mtimeMs > best.mtimeMs) best = { id: entry.name, mtimeMs: info.mtimeMs };
      } catch {
        /* this conversation has no transcript yet */
      }
    }
  }
  return best ? best.id : null;
}

/* ------------------------------------------------------------------------- */
/* Transcript metrics with a tiny mtime/size cache                           */
/* ------------------------------------------------------------------------- */

const transcriptCache = new Map(); // conversationId -> { key, value }

function readTranscriptMetrics(conversationId) {
  const file = transcriptPath(conversationId);
  if (!file) return { found: false };
  let info;
  try {
    info = statSync(file);
  } catch {
    return { found: false };
  }
  const key = `${info.size}:${info.mtimeMs}`;
  const cached = transcriptCache.get(conversationId);
  if (cached && cached.key === key) return cached.value;

  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    return { found: false, error: `读取会话记录失败: ${error && error.message ? error.message : error}` };
  }
  const value = summarizeTranscriptText(text);
  transcriptCache.set(conversationId, { key, value });
  if (transcriptCache.size > 40) {
    const oldest = transcriptCache.keys().next().value;
    transcriptCache.delete(oldest);
  }
  return value;
}

/* ------------------------------------------------------------------------- */
/* Host RPC caches: quota and context window max                             */
/* ------------------------------------------------------------------------- */

let quotaCache = { at: 0, value: null };
let quotaPending = null;

async function getQuota() {
  const fresh = quotaCache.value && Date.now() - quotaCache.at < 30_000;
  if (fresh) return quotaCache.value;
  if (quotaPending) return quotaPending;
  quotaPending = (async () => {
    try {
      // A fresh object is deliberately returned: mapQuota only keeps known fields.
      const raw = await rpcJson('RetrieveUserQuotaSummary', {}, 8000);
      const value = mapQuota(raw);
      quotaCache = { at: Date.now(), value };
      return value;
    } catch (error) {
      const value = {
        ok: false,
        error: 'Gemini 额度暂时读不到（本地接口不可用或未登录）',
        detail: error && error.message ? error.message : String(error),
      };
      // Do not overwrite a good snapshot with an error; retry sooner instead.
      if (quotaCache.value && quotaCache.value.ok && Date.now() - quotaCache.at < 120_000) return quotaCache.value;
      quotaCache = { at: Date.now(), value };
      return value;
    } finally {
      quotaPending = null;
    }
  })();
  return quotaPending;
}

const contextCache = new Map(); // conversationId -> { at, model, max }
const contextPending = new Map();

async function getContextMax(conversationId, model) {
  const hit = contextCache.get(conversationId);
  if (hit && hit.model === model && Date.now() - hit.at < 60_000) return hit.max;
  if (contextPending.has(conversationId)) return contextPending.get(conversationId);

  const pending = (async () => {
    try {
      const usage = await streamContextWindowUsage(conversationId);
      const max = usage && Number.isFinite(usage.maxContextTokens) && usage.maxContextTokens > 0 ? usage.maxContextTokens : null;
      contextCache.set(conversationId, { at: Date.now(), model, max });
      return max;
    } catch {
      // Keep a previous value for the same model, if one exists.
      if (hit && hit.model === model) return hit.max;
      contextCache.set(conversationId, { at: Date.now(), model, max: null });
      return null;
    } finally {
      contextPending.delete(conversationId);
    }
  })();
  contextPending.set(conversationId, pending);
  return pending;
}

/* ------------------------------------------------------------------------- */
/* Local usage across every conversation, for the weekly-quota comparison    */
/* ------------------------------------------------------------------------- */

const USAGE_TTL_MS = 15_000;
const usageFilesCache = new Map(); // file path -> { key, calls }
const usageCache = { at: 0, dirsKey: '', calls: [] };

function usageTranscriptFiles() {
  const files = [];
  for (const appData of appDataDirs()) {
    const brain = join(appData, 'brain');
    let entries;
    try {
      entries = readdirSync(brain, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !CONVERSATION_RE.test(entry.name)) continue;
      const file = join(brain, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
      let info;
      try {
        info = statSync(file);
      } catch {
        continue;
      }
      if (!info.isFile()) continue;
      files.push({ file, key: `${info.size}:${info.mtimeMs}` });
    }
  }
  return files;
}

function readLocalUsageCalls(now = Date.now(), force = false) {
  const dirsKey = appDataDirs().join('\0');
  if (!force && usageCache.dirsKey === dirsKey && now - usageCache.at < USAGE_TTL_MS) return usageCache.calls;

  const live = new Set();
  const calls = [];
  for (const { file, key } of usageTranscriptFiles()) {
    live.add(file);
    let entry = usageFilesCache.get(file);
    if (!entry || entry.key !== key) {
      let text;
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      entry = { key, calls: parseUsageTranscriptText(text).calls };
      usageFilesCache.set(file, entry);
    }
    for (const call of entry.calls) calls.push(call);
  }
  for (const file of usageFilesCache.keys()) {
    if (!live.has(file)) usageFilesCache.delete(file);
  }
  usageCache.at = now;
  usageCache.dirsKey = dirsKey;
  usageCache.calls = calls;
  return calls;
}

const QUOTA_CAP_VERSION = 2;
const QUOTA_CAP_FILE = 'weekly-quota-cap.json';
let quotaCapState = null;

function quotaCapFilePath() {
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (typeof dataDir === 'string' && dataDir) return join(dataDir, QUOTA_CAP_FILE);
  const appData = appDataDirs()[0];
  return appData
    ? join(appData, 'sidecar_data', 'antigravity-token-hud', 'token_hud', 'data', QUOTA_CAP_FILE)
    : null;
}

function loadQuotaCapState() {
  if (quotaCapState) return quotaCapState;
  quotaCapState = { version: QUOTA_CAP_VERSION, caps: {}, trackers: {} };
  const file = quotaCapFilePath();
  if (!file) return quotaCapState;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      const caps = parsed.caps && typeof parsed.caps === 'object' && !Array.isArray(parsed.caps) ? parsed.caps : {};
      const trackers =
        parsed.trackers && typeof parsed.trackers === 'object' && !Array.isArray(parsed.trackers) ? parsed.trackers : {};
      quotaCapState = { version: QUOTA_CAP_VERSION, caps, trackers };
    }
  } catch {
    /* First run or unreadable cache: start empty. */
  }
  return quotaCapState;
}

function saveQuotaCapState() {
  const file = quotaCapFilePath();
  if (!file || !quotaCapState) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(quotaCapState, null, 2)}\n`, 'utf8');
    renameSync(temp, file);
  } catch {
    /* Keep the in-memory estimate if the data directory is not writable. */
  }
}

function rememberQuotaCap(local) {
  if (!local) return;
  const state = loadQuotaCapState();
  const id = local.bucketId || 'gemini-weekly';
  const previous = state.caps[id];

  // Purge a poisoned whole-cycle cap saved during this exact incomplete cycle.
  if (
    local.incompleteCycle &&
    previous &&
    previous.source !== 'delta' &&
    local.resetAt &&
    previous.resetAt === local.resetAt &&
    local.capSource !== 'delta'
  ) {
    delete state.caps[id];
    saveQuotaCapState();
    return;
  }

  if ((local.capSource !== 'cycle' && local.capSource !== 'delta') || !(local.capUsd > 0)) return;
  const previousPoisoned = Boolean(
    local.incompleteCycle &&
    previous &&
    previous.source !== 'delta' &&
    local.resetAt &&
    previous.resetAt === local.resetAt,
  );
  if (
    !previousPoisoned &&
    previous &&
    Number.isFinite(previous.capUsd) &&
    previous.capUsd > 0 &&
    !previous.rough &&
    local.rough
  ) {
    return;
  }
  const changed =
    previousPoisoned ||
    !previous ||
    !Number.isFinite(previous.capUsd) ||
    Math.abs(previous.capUsd - local.capUsd) > Math.max(0.05, previous.capUsd * 0.005) ||
    Boolean(previous.rough) !== Boolean(local.rough) ||
    previous.source !== local.capSource;
  if (!changed) return;
  state.caps[id] = {
    capUsd: local.capUsd,
    rough: Boolean(local.rough),
    source: local.capSource,
    resetAt: local.resetAt,
    usedFraction: local.usedFraction,
    updatedAt: new Date().toISOString(),
  };
  saveQuotaCapState();
}

function getLocalQuotaUsage(quota, now = Date.now()) {
  const state = loadQuotaCapState();
  const buckets = quota && quota.ok === true && quota.gemini && Array.isArray(quota.gemini.buckets)
    ? quota.gemini.buckets
    : [];
  const weekly = buckets.find((bucket) => bucket && bucket.window === 'weekly');
  const id = (weekly && (weekly.id || weekly.bucketId)) || 'gemini-weekly';
  const prevTracker = state.trackers[id] || null;
  const usedNow =
    weekly && Number.isFinite(weekly.remainingFraction)
      ? 1 - Math.min(1, Math.max(0, weekly.remainingFraction))
      : null;
  const fractionChanged =
    usedNow !== null &&
    (!prevTracker || !prevTracker.last || Math.abs(usedNow - prevTracker.last.used) > 1e-6);

  const calls = readLocalUsageCalls(now, fractionChanged);

  let tracker = prevTracker;
  const parsedReset = weekly ? Date.parse(typeof weekly.resetTime === 'string' ? weekly.resetTime : '') : NaN;
  const resetMs = Number.isFinite(parsedReset) ? parsedReset : null;
  const resetAt = resetMs !== null ? new Date(resetMs).toISOString() : null;
  const cycleStart = resetMs !== null ? resetMs - WEEK_MS : null;
  const fetchedMs = quota && typeof quota.fetchedAt === 'string' ? Date.parse(quota.fetchedAt) : NaN;

  if (quota && quota.ok === true && weekly && usedNow !== null && resetMs !== null && resetMs > now) {
    const cycleSummary = summarizeLocalUsage(calls, { now, dayStart: NaN, weekStart: NaN, cycleStart, group: 'gemini' });
    const updated = updateCycleTracker(prevTracker, {
      resetAt,
      usedFraction: usedNow,
      cycleCostUsd: cycleSummary.cycle.costUsd,
      lastCallAt: cycleSummary.cycleLastAt,
      fetchedAt: Number.isFinite(fetchedMs) ? fetchedMs : now,
      now,
    });
    tracker = updated.tracker;
    if (updated.changed && tracker) {
      state.trackers[id] = tracker;
      saveQuotaCapState();
    }
  }

  const saved = (id && state.caps[id]) || state.caps['gemini-weekly'] || state.caps[Object.keys(state.caps)[0]];
  const knownCap = saved && Number.isFinite(saved.capUsd) && saved.capUsd > 0
    ? {
        usd: saved.capUsd,
        rough: Boolean(saved.rough),
        source: typeof saved.source === 'string' ? saved.source : 'cycle',
        resetAt: typeof saved.resetAt === 'string' ? saved.resetAt : null,
      }
    : null;
  const local = buildLocalQuotaUsage({ quota, calls, now, knownCap, tracker });
  rememberQuotaCap(local);
  return local;
}

/* ------------------------------------------------------------------------- */
/* Web UI + API                                                              */
/* ------------------------------------------------------------------------- */

app.page('/', () => readFileSync(join(__dirname, 'ui.html'), 'utf8'));

const STATIC = {
  '/ui.css': ['ui.css', 'text/css; charset=utf-8'],
  '/ui.js': ['ui.js', 'application/javascript; charset=utf-8'],
};
for (const [route, [file, contentType]] of Object.entries(STATIC)) {
  app.api(route, () => new Response(readFileSync(join(__dirname, file), 'utf8'), { contentType }), 'GET');
}

app.api('/api/stats', async (data) => {
  const explicit = normalizeConversationId(data && data.conversationId);
  const conversationId = explicit || normalizeConversationId(app.config.conversationId) || latestConversationId();
  const quota = await getQuota();
  const localQuota = getLocalQuotaUsage(quota);

  if (!conversationId) {
    return {
      ok: true,
      found: false,
      conversationId: null,
      quota,
      localQuota,
      generatedAt: new Date().toISOString(),
      message: '还没有可读取的会话记录。',
    };
  }

  const metrics = readTranscriptMetrics(conversationId);
  if (!metrics.found) {
    return {
      ok: true,
      found: false,
      conversationId,
      quota,
      localQuota,
      generatedAt: new Date().toISOString(),
      message: '这个会话暂时没有 transcript 记录。',
    };
  }

  const maxTokens = await getContextMax(conversationId, metrics.model);
  const usedTokens = metrics.lastCall ? metrics.lastCall.contextTokens : null;

  return {
    ok: true,
    found: true,
    conversationId,
    model: metrics.model,
    calls: metrics.calls,
    lastCall: metrics.lastCall,
    totals: metrics.totals,
    speed: metrics.speed,
    updatedAt: metrics.updatedAt,
    context: {
      usedTokens,
      maxTokens,
      usedFraction: usedTokens !== null && maxTokens ? Math.min(1, usedTokens / maxTokens) : null,
    },
    quota,
    localQuota,
    generatedAt: new Date().toISOString(),
  };
}, 'GET');

app.api('/api/health', () => ({ ok: true }), 'GET');

console.log(
  `[token-hud] starting; conversationEnv=${process.env.ANTIGRAVITY_CONVERSATION_ID ? 'set' : 'missing'}; ` +
  `lsAddress=${process.env.ANTIGRAVITY_LS_ADDRESS ? 'set' : 'fallback'}; appDataDirs=${JSON.stringify(appDataDirs())}`,
);

await app.run();
