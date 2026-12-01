/**
 * storage.js
 * Abstraction layer over the Chrome Storage API (MV3).
 *
 * Security design & limitations:
 * - GitHub Personal Access Tokens are stored ONLY in `chrome.storage.local`
 *   so they remain on the local browser profile and are not synced to Google cloud.
 * - Synchronization history, solution index, and retry payloads NEVER store
 *   GitHub tokens, authorization headers, or credentials.
 */

import {
  APP_CONFIG,
  buildSolutionIndexKey,
  formatProblemNumber,
} from './utils.js';

const { STORAGE_KEYS, DEFAULT_SETTINGS, DEFAULT_STATS, MAX_HISTORY_ITEMS } = APP_CONFIG;

/**
 * Reads a key from the given Chrome storage area with a fallback default.
 * @param {'local'|'sync'} area
 * @param {string} key
 * @param {*} fallback
 * @returns {Promise<*>}
 */
async function readStorage(area, key, fallback) {
  const result = await chrome.storage[area].get({ [key]: fallback });
  return result[key];
}

/**
 * Writes a key-value pair to the given Chrome storage area.
 * @param {'local'|'sync'} area
 * @param {string} key
 * @param {*} value
 * @returns {Promise<void>}
 */
async function writeStorage(area, key, value) {
  await chrome.storage[area].set({ [key]: value });
}

/* -------------------------------------------------------------------------- */
/* Credentials (Local Storage Only)                                           */
/* -------------------------------------------------------------------------- */

export async function getCredentials() {
  return readStorage('local', STORAGE_KEYS.CREDENTIALS, {
    token: '',
    username: '',
    tokenFormat: 'unknown',
    validatedAt: null,
  });
}

export async function saveCredentials({ token, username = '', tokenFormat = 'unknown' }) {
  const sanitizedToken = String(token || '').trim();
  const sanitizedUsername = String(username || '').trim();

  if (!sanitizedToken) {
    throw new Error('Cannot save an empty GitHub token.');
  }

  await writeStorage('local', STORAGE_KEYS.CREDENTIALS, {
    token: sanitizedToken,
    username: sanitizedUsername,
    tokenFormat,
    validatedAt: new Date().toISOString(),
  });
}

export async function clearCredentials() {
  await chrome.storage.local.remove(STORAGE_KEYS.CREDENTIALS);
}

/* -------------------------------------------------------------------------- */
/* Application Settings (Sync Storage)                                        */
/* -------------------------------------------------------------------------- */

export async function getSettings() {
  const saved = await readStorage('sync', STORAGE_KEYS.SETTINGS, {});
  return { ...DEFAULT_SETTINGS, ...saved };
}

export async function saveSettings(partialSettings = {}) {
  const current = await getSettings();
  const next = { ...current, ...partialSettings };
  await writeStorage('sync', STORAGE_KEYS.SETTINGS, next);
  return next;
}

export async function resetSettings() {
  const defaults = { ...DEFAULT_SETTINGS };
  await writeStorage('sync', STORAGE_KEYS.SETTINGS, defaults);
  return defaults;
}

/* -------------------------------------------------------------------------- */
/* Synchronization History, Solution Index & Retry Queue (Local Storage)      */
/* -------------------------------------------------------------------------- */

/**
 * Generates a compact unique identifier for a history entry.
 * @returns {string}
 */
function createRecordId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `rec_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
}

/**
 * Builds a strictly non-sensitive history entry (never stores tokens or raw secrets).
 * @param {object} entry
 * @returns {object}
 */
function buildSanitizedHistoryRecord(entry) {
  return {
    recordId: entry.recordId || createRecordId(),
    problemNumber: formatProblemNumber(entry.problemNumber ?? entry.id),
    problemSlug: String(entry.problemSlug || entry.slug || '').trim(),
    problemTitle: String(entry.problemTitle || entry.title || 'Untitled Problem').trim(),
    difficulty: entry.difficulty || 'Unknown',
    language: String(entry.language || 'txt').trim().toLowerCase(),
    languageLabel: String(entry.languageLabel || entry.language || 'Unknown').trim(),
    filePath: String(entry.filePath || entry.path || '').trim(),
    syncedAt: entry.syncedAt || new Date().toISOString(),
    status: entry.status === 'failed' ? 'failed' : 'success',
    action: entry.action || (entry.status === 'failed' ? 'failed' : 'created'),
    commitSha: String(entry.commitSha || '').trim(),
    commitUrl: String(entry.commitUrl || '').trim(),
    submissionId: entry.submissionId || null,
    codeHash: String(entry.codeHash || '').trim(),
    errorMessage: entry.status === 'failed' ? String(entry.errorMessage || 'Upload failed').trim() : '',
  };
}

/**
 * Builds a strictly non-sensitive retry payload (zero GitHub tokens).
 * @param {object} payload
 * @returns {object}
 */
function sanitizeRetryPayload(payload = {}) {
  return {
    id: payload.id ?? '',
    slug: payload.slug || '',
    title: payload.title || '',
    difficulty: payload.difficulty || 'Unknown',
    url: payload.url || '',
    language: payload.language || 'txt',
    languageLabel: payload.languageLabel || payload.language || 'Unknown',
    code: payload.code || '',
    submissionId: payload.submissionId || null,
    runtime: payload.runtime || '',
    memory: payload.memory || '',
    isSampleTest: Boolean(payload.isSampleTest),
  };
}

export async function getSyncHistory() {
  return readStorage('local', STORAGE_KEYS.SYNC_HISTORY, []);
}

export async function getSolutionIndex() {
  return readStorage('local', STORAGE_KEYS.SOLUTION_INDEX, {});
}

export async function getIndexedSolution(slug, language) {
  if (!slug || !language) return null;
  const index = await getSolutionIndex();
  return index[buildSolutionIndexKey(slug, language)] || null;
}

export async function getRetryQueue() {
  return readStorage('local', STORAGE_KEYS.RETRY_QUEUE, {});
}

export async function getRetryPayload(recordId) {
  const queue = await getRetryQueue();
  return queue[recordId] || null;
}

/**
 * Computes consistent dashboard statistics from history and the solution index.
 * @param {Array<object>} history
 * @param {object} solutionIndex
 * @returns {object}
 */
export function computeStatsFromRecords(history = [], solutionIndex = {}) {
  const indexValues = Object.values(solutionIndex);
  const uniqueProblemSlugs = new Set();
  let easyCount = 0;
  let mediumCount = 0;
  let hardCount = 0;

  for (const item of indexValues) {
    const uniqueKey = item.problemSlug || item.filePath || item.problemTitle;
    if (!uniqueProblemSlugs.has(uniqueKey)) {
      uniqueProblemSlugs.add(uniqueKey);
      if (item.difficulty === 'Easy') easyCount += 1;
      else if (item.difficulty === 'Medium') mediumCount += 1;
      else if (item.difficulty === 'Hard') hardCount += 1;
    }
  }

  let successfulUploads = 0;
  let failedUploads = 0;
  let lastSyncedAt = null;
  let lastProblemTitle = null;

  for (const record of history) {
    const isFailed = record.status === 'failed';
    if (isFailed) {
      failedUploads += 1;
    } else {
      successfulUploads += 1;
      if (!lastSyncedAt) {
        lastSyncedAt = record.syncedAt || record.timestamp || null;
        lastProblemTitle = record.problemTitle || record.title || null;
      }
    }
  }

  return {
    totalSynced: uniqueProblemSlugs.size,
    totalSolutions: indexValues.length,
    successfulUploads,
    failedUploads,
    easyCount,
    mediumCount,
    hardCount,
    lastSyncedAt,
    lastProblemTitle,
  };
}

export async function getStats() {
  const [history, solutionIndex] = await Promise.all([getSyncHistory(), getSolutionIndex()]);
  return computeStatsFromRecords(history, solutionIndex);
}

/**
 * Records a successful upload in history, updates the `(slug, language)`
 * duplicate-detection index, and cleans up any matching retry entry.
 */
export async function recordSyncSuccess(entry, { replaceRecordId = '' } = {}) {
  const [history, solutionIndex, retryQueue] = await Promise.all([
    getSyncHistory(),
    getSolutionIndex(),
    getRetryQueue(),
  ]);

  const record = buildSanitizedHistoryRecord({
    ...entry,
    recordId: replaceRecordId || entry.recordId,
    status: 'success',
  });

  const filteredHistory = replaceRecordId
    ? history.filter((item) => item.recordId !== replaceRecordId)
    : history;

  const nextHistory = [record, ...filteredHistory].slice(0, MAX_HISTORY_ITEMS);

  const nextIndex = { ...solutionIndex };
  if (record.problemSlug && record.language) {
    nextIndex[buildSolutionIndexKey(record.problemSlug, record.language)] = {
      problemNumber: record.problemNumber,
      problemSlug: record.problemSlug,
      problemTitle: record.problemTitle,
      difficulty: record.difficulty,
      language: record.language,
      languageLabel: record.languageLabel,
      filePath: record.filePath,
      codeHash: record.codeHash,
      commitSha: record.commitSha,
      commitUrl: record.commitUrl,
      syncedAt: record.syncedAt,
    };
  }

  const nextRetryQueue = { ...retryQueue };
  if (replaceRecordId && nextRetryQueue[replaceRecordId]) {
    delete nextRetryQueue[replaceRecordId];
  }

  const nextStats = computeStatsFromRecords(nextHistory, nextIndex);

  await Promise.all([
    writeStorage('local', STORAGE_KEYS.SYNC_HISTORY, nextHistory),
    writeStorage('local', STORAGE_KEYS.SOLUTION_INDEX, nextIndex),
    writeStorage('local', STORAGE_KEYS.RETRY_QUEUE, nextRetryQueue),
    writeStorage('local', STORAGE_KEYS.STATS, nextStats),
  ]);

  return { record, stats: nextStats, history: nextHistory };
}

/**
 * Records a failed upload attempt in history and saves its non-sensitive
 * solution payload so the user can retry directly from the Dashboard.
 */
export async function recordSyncFailure(entry, rawPayload, { replaceRecordId = '' } = {}) {
  const [history, solutionIndex, retryQueue] = await Promise.all([
    getSyncHistory(),
    getSolutionIndex(),
    getRetryQueue(),
  ]);

  const record = buildSanitizedHistoryRecord({
    ...entry,
    recordId: replaceRecordId || entry.recordId,
    status: 'failed',
    action: 'failed',
  });

  const filteredHistory = replaceRecordId
    ? history.filter((item) => item.recordId !== replaceRecordId)
    : history;

  const nextHistory = [record, ...filteredHistory].slice(0, MAX_HISTORY_ITEMS);

  const nextRetryQueue = { ...retryQueue };
  if (rawPayload && rawPayload.code) {
    nextRetryQueue[record.recordId] = sanitizeRetryPayload(rawPayload);
  }

  const nextStats = computeStatsFromRecords(nextHistory, solutionIndex);

  await Promise.all([
    writeStorage('local', STORAGE_KEYS.SYNC_HISTORY, nextHistory),
    writeStorage('local', STORAGE_KEYS.RETRY_QUEUE, nextRetryQueue),
    writeStorage('local', STORAGE_KEYS.STATS, nextStats),
  ]);

  return { record, stats: nextStats, history: nextHistory };
}

/* -------------------------------------------------------------------------- */
/* LeetCode Page Activity Status (Local Storage)                              */
/* -------------------------------------------------------------------------- */

export async function getLeetCodeStatus() {
  return readStorage('local', STORAGE_KEYS.LEETCODE_STATUS, {
    activeSlug: '',
    activeTitle: '',
    lastSeenAt: null,
  });
}

export async function saveLeetCodeStatus(context = {}) {
  const next = {
    activeSlug: String(context.slug || '').trim(),
    activeTitle: String(context.title || '').trim(),
    lastSeenAt: new Date().toISOString(),
  };
  await writeStorage('local', STORAGE_KEYS.LEETCODE_STATUS, next);
  return next;
}

/* -------------------------------------------------------------------------- */
/* Live Sync Progress & Last Result State (Local Storage)                     */
/* -------------------------------------------------------------------------- */

const DEFAULT_SYNC_STATE = Object.freeze({
  state: 'idle',
  progress: 0,
  message: 'Ready to sync',
  problemTitle: '',
  path: '',
  commitSha: '',
  commitUrl: '',
  fileUrl: '',
  action: '',
  updatedAt: null,
});

export async function getSyncState() {
  const saved = await readStorage('local', STORAGE_KEYS.SYNC_STATE, {});
  return { ...DEFAULT_SYNC_STATE, ...saved };
}

export async function saveSyncState(partialState = {}) {
  const next = {
    ...DEFAULT_SYNC_STATE,
    ...partialState,
    updatedAt: new Date().toISOString(),
  };
  await writeStorage('local', STORAGE_KEYS.SYNC_STATE, next);
  return next;
}

/* -------------------------------------------------------------------------- */
/* Pending Overwrite Conflict Payload (Local Storage)                         */
/* -------------------------------------------------------------------------- */

export async function savePendingConflict(conflictPayload) {
  if (!conflictPayload) {
    await chrome.storage.local.remove(STORAGE_KEYS.PENDING_CONFLICT);
    return null;
  }
  await writeStorage('local', STORAGE_KEYS.PENDING_CONFLICT, sanitizeRetryPayload(conflictPayload));
  return conflictPayload;
}

export async function getPendingConflict() {
  return readStorage('local', STORAGE_KEYS.PENDING_CONFLICT, null);
}

/* -------------------------------------------------------------------------- */
/* Historical Synchronization Staging Queue (Local Storage, Zero Tokens)      */
/* -------------------------------------------------------------------------- */

function sanitizeHistoricalItem(item = {}) {
  return {
    localId: String(item.localId || `${item.slug || 'item'}_${item.language || 'txt'}_${item.submissionId || Date.now()}`),
    id: item.id ?? '',
    problemNumber: formatProblemNumber(item.problemNumber ?? item.id),
    slug: String(item.slug || '').trim(),
    title: String(item.title || item.slug || 'Untitled Problem').trim(),
    difficulty: item.difficulty || 'Unknown',
    url: String(item.url || '').trim(),
    language: String(item.language || 'txt').trim().toLowerCase(),
    languageLabel: String(item.languageLabel || item.language || 'Unknown').trim(),
    submissionDate: String(item.submissionDate || '').trim(),
    submissionId: item.submissionId || null,
    submissionUrl: String(item.submissionUrl || '').trim(),
    code: typeof item.code === 'string' ? item.code : '',
    sourceType: item.sourceType || 'leetcode-scan', // 'leetcode-scan' | 'manual-import'
    duplicateStatus: item.duplicateStatus || 'unchecked', // 'unchecked' | 'new' | 'duplicate' | 'conflict'
    existingFileUrl: String(item.existingFileUrl || '').trim(),
    selected: Boolean(item.selected),
  };
}

export async function getHistoricalQueue() {
  const items = await readStorage('local', STORAGE_KEYS.HISTORICAL_QUEUE, []);
  return Array.isArray(items) ? items : [];
}

export async function saveHistoricalQueue(items = []) {
  const sanitized = items.map(sanitizeHistoricalItem);
  await writeStorage('local', STORAGE_KEYS.HISTORICAL_QUEUE, sanitized);
  return sanitized;
}

/* -------------------------------------------------------------------------- */
/* Combined Non-Sensitive Status Snapshot                                     */
/* -------------------------------------------------------------------------- */

export async function getConfigurationStatus() {
  const [
    credentials,
    settings,
    history,
    solutionIndex,
    retryQueue,
    leetcode,
    syncState,
    historicalQueue,
  ] = await Promise.all([
    getCredentials(),
    getSettings(),
    getSyncHistory(),
    getSolutionIndex(),
    getRetryQueue(),
    getLeetCodeStatus(),
    getSyncState(),
    getHistoricalQueue(),
  ]);

  const hasToken = Boolean(credentials?.token);
  const hasRepo = Boolean(settings.repoOwner && settings.repoName);
  const stats = computeStatsFromRecords(history, solutionIndex);
  const retryableIds = Object.keys(retryQueue);

  return {
    isConfigured: hasToken && hasRepo,
    hasToken,
    username: credentials?.username || '',
    tokenFormat: credentials?.tokenFormat || 'unknown',
    validatedAt: credentials?.validatedAt || null,
    settings,
    stats,
    history,
    retryableIds,
    leetcode,
    syncState,
    historicalQueue,
  };
}
