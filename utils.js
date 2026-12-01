/**
 * utils.js
 * Shared configuration constants, message contracts, and pure helper utilities
 * used across background, popup, and options modules.
 */

export const APP_CONFIG = Object.freeze({
  EXTENSION_NAME: 'CodeSync',
  VERSION: '0.1.0',
  GITHUB_API_BASE: 'https://api.github.com',
  GITHUB_API_VERSION: '2022-11-28',
  MAX_HISTORY_ITEMS: 500,
  STORAGE_KEYS: Object.freeze({
    CREDENTIALS: 'codesync_credentials',
    SETTINGS: 'codesync_settings',
    STATS: 'codesync_stats',
    SYNC_HISTORY: 'codesync_sync_history',
    SOLUTION_INDEX: 'codesync_solution_index',
    RETRY_QUEUE: 'codesync_retry_queue',
    LEETCODE_STATUS: 'codesync_leetcode_status',
    SYNC_STATE: 'codesync_sync_state',
    PENDING_CONFLICT: 'codesync_pending_conflict',
    HISTORICAL_QUEUE: 'codesync_historical_queue',
  }),
  DEFAULT_SETTINGS: Object.freeze({
    repoOwner: '',
    repoName: '',
    branch: 'main',
    basePath: 'LeetCode-Solutions',
    autoSync: true,
    includeReadme: true,
    attachMetrics: true,
    folderMode: 'number-slug',
    commitMessageTemplate: 'Sync {id}. {title} ({difficulty})',
  }),
  DEFAULT_STATS: Object.freeze({
    totalSynced: 0,
    easyCount: 0,
    mediumCount: 0,
    hardCount: 0,
    lastSyncedAt: null,
    lastProblemTitle: null,
  }),
});

/**
 * Standardized internal runtime message types for communication between
 * content.js, popup.js, options.js, and background.js.
 */
export const MESSAGE_TYPES = Object.freeze({
  GET_STATUS: 'CODESYNC_GET_STATUS',
  VALIDATE_AND_SAVE_GITHUB: 'CODESYNC_VALIDATE_AND_SAVE_GITHUB',
  VERIFY_GITHUB_CONNECTION: 'CODESYNC_VERIFY_GITHUB_CONNECTION',
  SAVE_PREFERENCES: 'CODESYNC_SAVE_PREFERENCES',
  LIST_ACCESSIBLE_REPOS: 'CODESYNC_LIST_ACCESSIBLE_REPOS',
  DISCONNECT_GITHUB: 'CODESYNC_DISCONNECT_GITHUB',
  UPLOAD_SAMPLE_FILE: 'CODESYNC_UPLOAD_SAMPLE_FILE',
  LEETCODE_PAGE_ACTIVE: 'CODESYNC_LEETCODE_PAGE_ACTIVE',
  TRIGGER_MANUAL_SYNC: 'CODESYNC_TRIGGER_MANUAL_SYNC',
  RESOLVE_OVERWRITE: 'CODESYNC_RESOLVE_OVERWRITE',
  RETRY_FAILED_UPLOAD: 'CODESYNC_RETRY_FAILED_UPLOAD',
  SCAN_HISTORICAL_SUBMISSIONS: 'CODESYNC_SCAN_HISTORICAL_SUBMISSIONS',
  CHECK_HISTORICAL_DUPLICATES: 'CODESYNC_CHECK_HISTORICAL_DUPLICATES',
  UPLOAD_HISTORICAL_BATCH: 'CODESYNC_UPLOAD_HISTORICAL_BATCH',
  SUBMISSION_ACCEPTED: 'CODESYNC_SUBMISSION_ACCEPTED',
  SYNC_NOW: 'CODESYNC_SYNC_NOW',
});

/**
 * Maps LeetCode language identifiers to standard source file extensions.
 */
export const LANGUAGE_EXTENSIONS = Object.freeze({
  python: 'py',
  python3: 'py',
  'python 3': 'py',
  javascript: 'js',
  typescript: 'ts',
  cpp: 'cpp',
  'c++': 'cpp',
  c: 'c',
  java: 'java',
  csharp: 'cs',
  'c#': 'cs',
  golang: 'go',
  go: 'go',
  rust: 'rs',
  kotlin: 'kt',
  swift: 'swift',
  ruby: 'rb',
  scala: 'scala',
  php: 'php',
  dart: 'dart',
  mysql: 'sql',
  mssql: 'sql',
  oraclesql: 'sql',
  postgresql: 'sql',
  pandas: 'py',
});

/**
 * Resolves a file extension for a given LeetCode language name.
 * @param {string} language
 * @returns {string}
 */
export function getFileExtension(language = '') {
  const normalized = String(language).trim().toLowerCase();
  return LANGUAGE_EXTENSIONS[normalized] || 'txt';
}

/**
 * Produces a filesystem- and GitHub-safe slug from a problem title or name.
 * @param {string} value
 * @returns {string}
 */
export function sanitizePathSegment(value = '') {
  return String(value)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Pads a numeric LeetCode problem ID to 4 digits (e.g., 1 -> "0001").
 * @param {string|number} id
 * @returns {string}
 */
export function formatProblemNumber(id) {
  const digits = String(id ?? '').trim().replace(/\D/g, '');
  if (!digits) {
    return '';
  }
  return digits.padStart(4, '0');
}

/**
 * Normalizes a user-configured base folder path into clean slash-separated segments.
 * Treats root indicators (`.`, `./`, `/`) as empty root path `""`, converts
 * backslashes to `/`, and rejects unsafe components (`..`, `.git`, `undefined`, `null`).
 * @param {string} basePath
 * @returns {string}
 */
export function normalizeBasePath(basePath = '') {
  if (basePath === null || basePath === undefined) {
    return '';
  }

  const normalizedSlashes = String(basePath).replace(/\\/g, '/').trim();
  if (!normalizedSlashes || normalizedSlashes === '/' || normalizedSlashes === '.' || normalizedSlashes === './') {
    return '';
  }

  const rawSegments = normalizedSlashes.split('/').map((seg) => seg.trim());
  const cleanSegments = [];

  for (const segment of rawSegments) {
    if (!segment || segment === '.') {
      continue;
    }
    if (segment === '..') {
      throw new Error('Invalid base folder path: ".." parent directory segments are not allowed.');
    }
    if (segment.toLowerCase() === '.git') {
      throw new Error('Invalid base folder path: ".git" is not a valid folder name.');
    }
    if (segment === 'undefined' || segment === 'null') {
      throw new Error(`Invalid base folder path segment: "${segment}".`);
    }
    if (/[\x00-\x1f\x7f]/.test(segment)) {
      throw new Error('Invalid base folder path: control characters are not allowed.');
    }
    cleanSegments.push(segment);
  }

  return cleanSegments.join('/');
}

/**
 * Normalizes and strictly validates a full repository file path before sending
 * it to the GitHub Contents API.
 * @param {string} rawPath
 * @returns {string}
 */
export function normalizeAndValidateRepoPath(rawPath) {
  if (typeof rawPath !== 'string') {
    throw new Error('Invalid repository file path: path must be a non-empty string.');
  }

  const normalizedSlashes = rawPath.replace(/\\/g, '/').trim();
  if (!normalizedSlashes) {
    throw new Error('Invalid repository file path: path cannot be empty.');
  }

  const trimmedEdges = normalizedSlashes.replace(/^\/+|\/+$/g, '');
  const segments = trimmedEdges.split('/');

  for (const rawSegment of segments) {
    const segment = rawSegment.trim();
    if (!segment) {
      throw new Error(`Malformed repository file path "${trimmedEdges}": empty path segment.`);
    }
    if (segment === '.' || segment === '..' || segment.toLowerCase() === '.git') {
      throw new Error(
        `Malformed repository file path "${trimmedEdges}": invalid segment "${segment}".`
      );
    }
    if (segment === 'undefined' || segment === 'null') {
      throw new Error(
        `Malformed repository file path "${trimmedEdges}": unexpected "${segment}" segment.`
      );
    }
    if (/[\x00-\x1f\x7f]/.test(segment)) {
      throw new Error(
        `Malformed repository file path "${trimmedEdges}": contains control characters.`
      );
    }
  }

  return segments.map((s) => s.trim()).join('/');
}

/**
 * Formats the directory path for a problem folder inside the repository:
 * e.g. `LeetCode-Solutions/0001-two-sum`.
 * @param {string} basePath
 * @param {{ id?: string|number, slug?: string, title?: string, difficulty?: string, language?: string }} problemMeta
 * @param {string} [folderMode='number-slug']
 * @returns {string}
 */
export function formatProblemDirectory(basePath, problemMeta = {}, folderMode = 'number-slug') {
  const cleanBase = normalizeBasePath(basePath);

  const folderSlug =
    sanitizePathSegment(problemMeta.slug || problemMeta.title || 'untitled-problem') ||
    'untitled-problem';
  const paddedId = formatProblemNumber(problemMeta.id);
  const folderName = paddedId ? `${paddedId}-${folderSlug}` : folderSlug;

  const segments = [];
  if (cleanBase) {
    segments.push(cleanBase);
  }
  if (folderMode === 'difficulty') {
    segments.push(sanitizePathSegment(problemMeta.difficulty || 'unknown') || 'unknown');
  } else if (folderMode === 'language') {
    segments.push(sanitizePathSegment(problemMeta.language || 'code') || 'code');
  }
  segments.push(folderName);

  return normalizeAndValidateRepoPath(segments.join('/'));
}

/**
 * Formats a repository file path for a LeetCode solution:
 * e.g. `LeetCode-Solutions/0001-two-sum/solution.py`.
 * @param {string} basePath
 * @param {{ id?: string|number, slug?: string, title?: string, language?: string, difficulty?: string }} problemMeta
 * @param {string} [folderMode='number-slug']
 * @returns {string}
 */
export function formatSolutionPath(basePath, problemMeta = {}, folderMode = 'number-slug') {
  const directory = formatProblemDirectory(basePath, problemMeta, folderMode);
  const extension = getFileExtension(problemMeta.language);
  return normalizeAndValidateRepoPath(`${directory}/solution.${extension}`);
}

const EXTENSION_TO_LANGUAGE = Object.freeze({
  py: { key: 'python3', label: 'Python 3' },
  js: { key: 'javascript', label: 'JavaScript' },
  ts: { key: 'typescript', label: 'TypeScript' },
  cpp: { key: 'cpp', label: 'C++' },
  cc: { key: 'cpp', label: 'C++' },
  cxx: { key: 'cpp', label: 'C++' },
  c: { key: 'c', label: 'C' },
  java: { key: 'java', label: 'Java' },
  cs: { key: 'csharp', label: 'C#' },
  go: { key: 'go', label: 'Go' },
  rs: { key: 'rust', label: 'Rust' },
  kt: { key: 'kotlin', label: 'Kotlin' },
  swift: { key: 'swift', label: 'Swift' },
  rb: { key: 'ruby', label: 'Ruby' },
  scala: { key: 'scala', label: 'Scala' },
  php: { key: 'php', label: 'PHP' },
  dart: { key: 'dart', label: 'Dart' },
  sql: { key: 'mysql', label: 'SQL' },
});

/**
 * Parses problem number, slug, title, and language from an imported filename
 * (e.g. `0001-two-sum.py`, `1. Two Sum.cpp`, `two-sum.java`).
 * @param {string} fileName
 */
export function parseSolutionFilename(fileName = '') {
  const cleanName = String(fileName).trim();
  const lastDot = cleanName.lastIndexOf('.');
  const baseName = lastDot > 0 ? cleanName.slice(0, lastDot) : cleanName;
  const ext = lastDot > 0 ? cleanName.slice(lastDot + 1).toLowerCase() : 'txt';

  const langInfo = EXTENSION_TO_LANGUAGE[ext] || { key: ext || 'txt', label: ext.toUpperCase() || 'Text' };
  const numberedMatch = baseName.match(/^(\d+)[\s._-]+(.+)$/);

  const rawNumber = numberedMatch ? numberedMatch[1] : '';
  const rawBody = numberedMatch ? numberedMatch[2] : baseName;
  const slug = sanitizePathSegment(rawBody) || 'untitled-problem';
  const title = rawBody
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (ch) => ch.toUpperCase());

  return {
    id: rawNumber ? String(Number(rawNumber)) : '',
    problemNumber: rawNumber ? formatProblemNumber(rawNumber) : '',
    slug,
    title: title || slug,
    language: langInfo.key,
    languageLabel: langInfo.label,
  };
}

/**
 * Computes a deterministic SHA-256 hex digest of normalized solution source code
 * for local duplicate detection (without storing raw code in history).
 * @param {string} code
 * @returns {Promise<string>}
 */
export async function computeCodeHash(code = '') {
  const normalized = String(code).replace(/\r\n/g, '\n').trimEnd();
  const bytes = new TextEncoder().encode(normalized);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Builds a deterministic solution index key from problem slug and language.
 * Tracks different programming languages for the same problem separately.
 * @param {string} slug
 * @param {string} language
 * @returns {string}
 */
export function buildSolutionIndexKey(slug = '', language = '') {
  return `${sanitizePathSegment(slug)}::${String(language).trim().toLowerCase()}`;
}

/**
 * Decodes a Base64-encoded UTF-8 string returned by the GitHub Contents API.
 * @param {string} base64Text
 * @returns {string}
 */
export function decodeBase64ToUtf8(base64Text = '') {
  const cleaned = String(base64Text).replace(/\s+/g, '');
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

/**
 * Interpolates commit message placeholders with problem metadata.
 * @param {string} template
 * @param {{ id?: string|number, title?: string, difficulty?: string, language?: string }} problemMeta
 * @returns {string}
 */
export function buildCommitMessage(template, problemMeta = {}) {
  const fallback = APP_CONFIG.DEFAULT_SETTINGS.commitMessageTemplate;
  const source = template && template.trim() ? template : fallback;

  return source
    .replace(/\{id\}/g, String(problemMeta.id ?? ''))
    .replace(/\{title\}/g, String(problemMeta.title ?? 'LeetCode Solution'))
    .replace(/\{difficulty\}/g, String(problemMeta.difficulty ?? 'Unknown'))
    .replace(/\{language\}/g, String(problemMeta.language ?? 'Unknown'))
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Encodes a UTF-8 string to Base64 safely for the GitHub Contents API.
 * @param {string} text
 * @returns {string}
 */
export function encodeUtf8ToBase64(text = '') {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

/**
 * Builds a clean Markdown README for a solved LeetCode problem.
 * @param {object} problemMeta
 * @returns {string}
 */
export function buildProblemReadme(problemMeta = {}) {
  const heading = problemMeta.id
    ? `# ${problemMeta.id}. ${problemMeta.title || problemMeta.slug || 'LeetCode Problem'}`
    : `# ${problemMeta.title || problemMeta.slug || 'LeetCode Problem'}`;

  const lines = [
    heading,
    '',
    `- **Difficulty:** ${problemMeta.difficulty || 'Unknown'}`,
    `- **Language:** ${problemMeta.languageLabel || problemMeta.language || 'Unknown'}`,
  ];

  if (problemMeta.url) {
    lines.push(`- **Problem Link:** ${problemMeta.url}`);
  }
  if (problemMeta.runtime) {
    lines.push(`- **Runtime:** ${problemMeta.runtime}`);
  }
  if (problemMeta.memory) {
    lines.push(`- **Memory:** ${problemMeta.memory}`);
  }
  lines.push(`- **Synced At:** ${new Date().toISOString()}`);
  lines.push('');

  return lines.join('\n');
}

/**
 * Builds a deterministic sample solution payload used to verify GitHub upload
 * functionality before wiring live LeetCode submission scraping.
 * @returns {object}
 */
export function buildSampleSolutionPayload() {
  const syncedAt = new Date().toISOString();
  return {
    id: 1,
    slug: 'two-sum',
    title: 'Two Sum',
    difficulty: 'Easy',
    language: 'python3',
    languageLabel: 'Python 3',
    customPath: 'codesync-test/two-sum.py',
    url: 'https://leetcode.com/problems/two-sum/',
    code: [
      '# CodeSync GitHub Integration Sample Upload',
      `# Synced at: ${syncedAt}`,
      '',
      'from typing import List',
      '',
      'class Solution:',
      '    def twoSum(self, nums: List[int], target: int) -> List[int]:',
      '        seen = {}',
      '        for index, value in enumerate(nums):',
      '            complement = target - value',
      '            if complement in seen:',
      '                return [seen[complement], index]',
      '            seen[value] = index',
      '        return []',
      '',
    ].join('\n'),
    readmeContent: [
      '# 1. Two Sum',
      '',
      '- **Difficulty:** Easy',
      '- **Link:** https://leetcode.com/problems/two-sum/',
      '- **Synced By:** CodeSync (Sample Integration Test)',
      `- **Timestamp:** ${syncedAt}`,
      '',
    ].join('\n'),
  };
}
