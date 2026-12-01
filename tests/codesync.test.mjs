/**
 * codesync.test.mjs
 * Automated test suite for CodeSync using Node's built-in test runner (`node --test`).
 * Covers Manifest V3 structure, security invariants, GitHub REST API client,
 * rate limits, network errors, storage isolation, duplicate detection,
 * historical synchronization, and failed upload retries.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

/* -------------------------------------------------------------------------- */
/* Chrome Extension API & Global Mocks                                        */
/* -------------------------------------------------------------------------- */

function createStorageArea() {
  const store = new Map();
  return {
    async get(defaults = {}) {
      const result = {};
      for (const [key, fallback] of Object.entries(defaults)) {
        result[key] = store.has(key) ? structuredClone(store.get(key)) : structuredClone(fallback);
      }
      return result;
    },
    async set(items) {
      for (const [key, value] of Object.entries(items)) {
        store.set(key, structuredClone(value));
      }
    },
    async remove(key) {
      store.delete(key);
    },
    _dump() {
      return Object.fromEntries(store.entries());
    },
    _clear() {
      store.clear();
    },
  };
}

const localArea = createStorageArea();
const syncArea = createStorageArea();
const runtimeListeners = [];

globalThis.chrome = {
  storage: {
    local: localArea,
    sync: syncArea,
  },
  runtime: {
    onInstalled: { addListener() {} },
    onMessage: {
      addListener(fn) {
        runtimeListeners.push(fn);
      },
    },
  },
};

const {
  APP_CONFIG,
  MESSAGE_TYPES,
  buildCommitMessage,
  buildSolutionIndexKey,
  computeCodeHash,
  decodeBase64ToUtf8,
  encodeUtf8ToBase64,
  formatProblemNumber,
  formatSolutionPath,
  normalizeAndValidateRepoPath,
  normalizeBasePath,
  parseSolutionFilename,
} = await import('../utils.js');

const {
  clearCredentials,
  getConfigurationStatus,
  getCredentials,
  getRetryPayload,
  getSyncHistory,
  recordSyncFailure,
  recordSyncSuccess,
  saveCredentials,
} = await import('../storage.js');

const {
  detectTokenFormat,
  uploadSolution,
  validateToken,
  verifyRepository,
} = await import('../github.js');

await import('../background.js');

function dispatchRuntimeMessage(type, payload) {
  return new Promise((resolve) => {
    const handler = runtimeListeners[runtimeListeners.length - 1];
    handler({ type, payload }, {}, (response) => resolve(response));
  });
}

function resetMocks() {
  localArea._clear();
  syncArea._clear();
}

/* -------------------------------------------------------------------------- */
/* 1-3. Manifest V3, Security Audit & Utility Tests                           */
/* -------------------------------------------------------------------------- */

test('Manifest V3 configuration uses least-privilege permissions and valid structure', async () => {
  const raw = await fs.readFile(path.join(ROOT_DIR, 'manifest.json'), 'utf8');
  const manifest = JSON.parse(raw);

  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, 'CodeSync');
  assert.equal(manifest.background.type, 'module');
  assert.equal(manifest.background.service_worker, 'background.js');
  assert.deepEqual(manifest.permissions, ['storage', 'activeTab']);
  assert.deepEqual(manifest.host_permissions, ['https://api.github.com/*']);
  assert.ok(manifest.content_scripts[0].matches.includes('https://leetcode.com/problems/*'));
  assert.ok(manifest.content_scripts[0].matches.includes('https://leetcode.com/submissions/*'));
});

test('Source code contains no hardcoded GitHub tokens or credential console logs', async () => {
  const sourceFiles = [
    'utils.js',
    'storage.js',
    'github.js',
    'background.js',
    'content.js',
    'popup.js',
    'options.js',
  ];

  for (const file of sourceFiles) {
    const content = await fs.readFile(path.join(ROOT_DIR, file), 'utf8');
    assert.equal(/github_pat_[A-Za-z0-9_]{10,}/.test(content), false, `Found hardcoded PAT in ${file}`);
    assert.equal(/ghp_[A-Za-z0-9]{10,}/.test(content), false, `Found hardcoded classic PAT in ${file}`);
    assert.equal(/console\.(log|info|warn|error)\([^)]*(token|Authorization)/i.test(content), false);
  }
});

test('Path formatting, language preservation, UTF-8 Base64, and filename parsing', () => {
  assert.equal(formatProblemNumber(1), '0001');
  assert.equal(formatProblemNumber('42'), '0042');
  assert.equal(
    formatSolutionPath('LeetCode-Solutions', { id: 1, slug: 'two-sum', language: 'python3' }),
    'LeetCode-Solutions/0001-two-sum/solution.py'
  );
  assert.equal(
    formatSolutionPath('LeetCode-Solutions', { id: 2, slug: 'add-two-numbers', language: 'cpp' }),
    'LeetCode-Solutions/0002-add-two-numbers/solution.cpp'
  );
  assert.equal(
    formatSolutionPath('LeetCode-Solutions', { id: 3, slug: 'longest-substring', language: 'java' }),
    'LeetCode-Solutions/0003-longest-substring/solution.java'
  );
  assert.equal(
    formatSolutionPath(
      'LeetCode-Solutions',
      { id: 1, slug: 'two-sum', difficulty: 'Easy', language: 'python3' },
      'difficulty'
    ),
    'LeetCode-Solutions/easy/0001-two-sum/solution.py'
  );
  assert.equal(
    formatSolutionPath(
      'LeetCode-Solutions',
      { id: 1, slug: 'two-sum', difficulty: 'Easy', language: 'python3' },
      'language'
    ),
    'LeetCode-Solutions/python3/0001-two-sum/solution.py'
  );

  const sampleUtf8 = 'class Solution { // résumé ✓\n}';
  assert.equal(decodeBase64ToUtf8(encodeUtf8ToBase64(sampleUtf8)), sampleUtf8);

  const parsed = parseSolutionFilename('0001-two-sum.cpp');
  assert.equal(parsed.problemNumber, '0001');
  assert.equal(parsed.slug, 'two-sum');
  assert.equal(parsed.language, 'cpp');

  // Base path & full repository path normalization (prevents GitHub 422 malformed component)
  assert.equal(normalizeBasePath('.'), '');
  assert.equal(normalizeBasePath('./'), '');
  assert.equal(normalizeBasePath('/'), '');
  assert.equal(normalizeBasePath('/LeetCode-Solutions//sub\\nested/'), 'LeetCode-Solutions/sub/nested');
  assert.equal(
    formatSolutionPath('.', { id: 1, slug: 'two-sum', language: 'python3' }),
    '0001-two-sum/solution.py'
  );
  assert.equal(
    formatSolutionPath('/LeetCode-Solutions/', { id: 1, slug: 'two-sum', language: 'python3' }),
    'LeetCode-Solutions/0001-two-sum/solution.py'
  );
  assert.throws(() => normalizeBasePath('../secret'), /\.\./);
  assert.throws(() => normalizeAndValidateRepoPath('a//b/solution.py'), /empty path segment/);
  assert.throws(() => normalizeAndValidateRepoPath('./0001-two-sum/solution.py'), /invalid segment "\."/);
  assert.throws(() => normalizeAndValidateRepoPath('undefined/solution.py'), /unexpected "undefined"/);
});

/* -------------------------------------------------------------------------- */
/* 4-5 & 13-14. GitHub Auth, Permissions, Rate Limits & Network Errors        */
/* -------------------------------------------------------------------------- */

test('GitHub token validation, permission checks, rate limits, and network errors', async () => {
  assert.equal(detectTokenFormat('github_pat_example'), 'fine-grained');
  assert.equal(detectTokenFormat('ghp_example'), 'classic');

  const originalFetch = globalThis.fetch;
  try {
    // 401 Unauthorized
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 });
    await assert.rejects(() => validateToken('github_pat_bad'), /401 Unauthorized/);

    // Read-only repository permission rejection
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          full_name: 'user/repo',
          default_branch: 'main',
          permissions: { pull: true, push: false },
        }),
        { status: 200 }
      );
    await assert.rejects(
      () => verifyRepository('github_pat_ro', 'user', 'repo', 'main'),
      /Contents: Read and Write/
    );

    // Rate limit (429 / Retry-After)
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
        status: 429,
        headers: { 'Retry-After': '45', 'X-RateLimit-Remaining': '0' },
      });
    await assert.rejects(() => validateToken('github_pat_rate'), /rate limit reached.*45s/i);

    // Network failure
    globalThis.fetch = async () => {
      throw new TypeError('Failed to fetch');
    };
    await assert.rejects(() => validateToken('github_pat_net'), /Network error/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/* -------------------------------------------------------------------------- */
/* 9-10. Automatic Upload, Duplicate Skip, and Overwrite Confirmation         */
/* -------------------------------------------------------------------------- */

test('uploadSolution skips identical duplicates and requires confirmation before overwrite', async () => {
  const originalFetch = globalThis.fetch;
  const repoConfig = {
    token: 'github_pat_valid',
    owner: 'octocat',
    repo: 'leetcode-vault',
    branch: 'main',
    basePath: 'LeetCode-Solutions',
    includeReadme: false,
  };
  const solution = {
    id: 1,
    slug: 'two-sum',
    title: 'Two Sum',
    difficulty: 'Easy',
    language: 'python3',
    languageLabel: 'Python 3',
    code: 'print(1)\n',
    accepted: true,
  };

  try {
    // 1. Rejects non-accepted submission
    await assert.rejects(
      () => uploadSolution(repoConfig, { ...solution, accepted: false }),
      /Only Accepted solutions/
    );

    // 2. Identical remote file -> duplicate skipped
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          sha: 'abc123',
          path: 'LeetCode-Solutions/0001-two-sum/solution.py',
          html_url: 'https://github.com/octocat/leetcode-vault/blob/main/LeetCode-Solutions/0001-two-sum/solution.py',
          content: encodeUtf8ToBase64('print(1)\n'),
        }),
        { status: 200 }
      );

    const dupResult = await uploadSolution(repoConfig, solution);
    assert.equal(dupResult.status, 'duplicate');
    assert.equal(dupResult.skipped, true);

    // 3. Different remote file without allowOverwrite -> conflict confirmation required
    const updatedSolution = { ...solution, code: 'print(2)\n' };
    const conflictResult = await uploadSolution(repoConfig, updatedSolution);
    assert.equal(conflictResult.status, 'conflict');
    assert.equal(conflictResult.requiresOverwriteConfirm, true);

    // 4. With allowOverwrite: true -> performs PUT update
    let putCalled = false;
    globalThis.fetch = async (url, init = {}) => {
      if (init.method === 'PUT') {
        putCalled = true;
        return new Response(
          JSON.stringify({
            content: { path: 'LeetCode-Solutions/0001-two-sum/solution.py', html_url: 'https://github.com/file' },
            commit: { sha: 'deadbeef', html_url: 'https://github.com/commit/deadbeef' },
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          sha: 'abc123',
          path: 'LeetCode-Solutions/0001-two-sum/solution.py',
          content: encodeUtf8ToBase64('print(1)\n'),
        }),
        { status: 200 }
      );
    };

    const overwriteResult = await uploadSolution(repoConfig, {
      ...updatedSolution,
      allowOverwrite: true,
    });
    assert.equal(putCalled, true);
    assert.equal(overwriteResult.status, 'uploaded');
    assert.equal(overwriteResult.action, 'updated');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/* -------------------------------------------------------------------------- */
/* 11-12 & 15. Storage Security, Multi-Language Index & Retries               */
/* -------------------------------------------------------------------------- */

test('Storage isolates tokens locally, tracks languages separately, and retries failures', async () => {
  resetMocks();

  await saveCredentials({ token: 'github_pat_secret_123', username: 'octocat', tokenFormat: 'fine-grained' });
  const creds = await getCredentials();
  assert.equal(creds.token, 'github_pat_secret_123');
  assert.deepEqual(syncArea._dump(), {});

  const hashPy = await computeCodeHash('class Solution:\n  pass\n');
  await recordSyncSuccess({
    problemNumber: '0001',
    problemSlug: 'two-sum',
    problemTitle: 'Two Sum',
    language: 'python3',
    languageLabel: 'Python 3',
    filePath: 'LeetCode-Solutions/0001-two-sum/solution.py',
    commitSha: '111aaaa',
    commitUrl: 'https://github.com/commit/111aaaa',
    codeHash: hashPy,
  });

  // Separate language tracking key
  assert.notEqual(
    buildSolutionIndexKey('two-sum', 'python3'),
    buildSolutionIndexKey('two-sum', 'cpp')
  );

  // Record failure and verify no tokens exist in history or retry queue
  const failure = await recordSyncFailure(
    {
      problemNumber: '0002',
      problemSlug: 'add-two-numbers',
      problemTitle: 'Add Two Numbers',
      language: 'cpp',
      languageLabel: 'C++',
      filePath: 'LeetCode-Solutions/0002-add-two-numbers/solution.cpp',
      errorMessage: 'Network error',
    },
    {
      id: 2,
      slug: 'add-two-numbers',
      title: 'Add Two Numbers',
      language: 'cpp',
      code: 'class Solution {};\n',
    }
  );

  const historyDump = JSON.stringify(await getSyncHistory());
  const retryDump = JSON.stringify(await getRetryPayload(failure.record.recordId));
  assert.equal(historyDump.includes('github_pat_secret_123'), false);
  assert.equal(retryDump.includes('github_pat_secret_123'), false);

  const status = await getConfigurationStatus();
  assert.equal(status.stats.totalSynced, 1);
  assert.equal(status.stats.successfulUploads, 1);
  assert.equal(status.stats.failedUploads, 1);

  await clearCredentials();
  const afterClear = await getCredentials();
  assert.equal(afterClear.token, '');
});

test('Background validates token before saving and rejects non-Accepted submissions', async () => {
  resetMocks();
  const originalFetch = globalThis.fetch;

  try {
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 });

    const saveResp = await dispatchRuntimeMessage(MESSAGE_TYPES.VALIDATE_AND_SAVE_GITHUB, {
      token: 'github_pat_invalid',
      repoOwner: 'octocat',
      repoName: 'vault',
      branch: 'main',
    });

    assert.equal(saveResp.ok, false);
    assert.equal((await getCredentials()).token, '');

    const rejectNonAccepted = await dispatchRuntimeMessage(MESSAGE_TYPES.SUBMISSION_ACCEPTED, {
      accepted: false,
      slug: 'two-sum',
      code: 'print(1)',
    });
    assert.equal(rejectNonAccepted.ok, false);
    assert.match(rejectNonAccepted.error, /Accepted/i);

    // Valid token + repo -> saves credentials & settings, then runs Historical Sync & Retry
    globalThis.fetch = async (url, init = {}) => {
      if (url.endsWith('/user')) {
        return new Response(JSON.stringify({ login: 'octocat', avatar_url: '', html_url: '' }), { status: 200 });
      }
      if (url.endsWith('/repos/octocat/vault')) {
        return new Response(
          JSON.stringify({
            full_name: 'octocat/vault',
            owner: { login: 'octocat' },
            name: 'vault',
            default_branch: 'main',
            permissions: { pull: true, push: true },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/branches/main')) {
        return new Response(JSON.stringify({ name: 'main' }), { status: 200 });
      }
      if (url.includes('/contents/') && init.method === 'PUT') {
        return new Response(
          JSON.stringify({
            content: { path: 'LeetCode-Solutions/0003-longest-substring/solution.java', html_url: 'https://github.com/file' },
            commit: { sha: 'cafebabe', html_url: 'https://github.com/commit/cafebabe' },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/contents/')) {
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      }
      return new Response('{}', { status: 200 });
    };

    const validSave = await dispatchRuntimeMessage(MESSAGE_TYPES.VALIDATE_AND_SAVE_GITHUB, {
      token: 'github_pat_valid_user',
      repoOwner: 'octocat',
      repoName: 'vault',
      branch: 'main',
      includeReadme: false,
    });
    assert.equal(validSave.ok, true);
    assert.equal(validSave.data.username, 'octocat');

    const dupCheck = await dispatchRuntimeMessage(MESSAGE_TYPES.CHECK_HISTORICAL_DUPLICATES, {
      items: [
        {
          localId: 'h1',
          id: 3,
          slug: 'longest-substring',
          title: 'Longest Substring',
          language: 'java',
          code: 'class Solution {}\n',
        },
      ],
    });
    assert.equal(dupCheck.ok, true);
    assert.equal(dupCheck.data.results[0].duplicateStatus, 'new');

    const batchResp = await dispatchRuntimeMessage(MESSAGE_TYPES.UPLOAD_HISTORICAL_BATCH, {
      items: [
        {
          localId: 'h1',
          id: 3,
          slug: 'longest-substring',
          title: 'Longest Substring',
          language: 'java',
          languageLabel: 'Java',
          code: 'class Solution {}\n',
        },
      ],
    });
    assert.equal(batchResp.ok, true);
    assert.equal(batchResp.data.summary.uploadedCount, 1);

    // Failed upload retry flow
    const failed = await recordSyncFailure(
      {
        problemNumber: '0004',
        problemSlug: 'median-of-two-sorted-arrays',
        problemTitle: 'Median of Two Sorted Arrays',
        language: 'python3',
        languageLabel: 'Python 3',
        filePath: 'LeetCode-Solutions/0004-median-of-two-sorted-arrays/solution.py',
        errorMessage: 'Timeout',
      },
      {
        id: 4,
        slug: 'median-of-two-sorted-arrays',
        title: 'Median of Two Sorted Arrays',
        language: 'python3',
        languageLabel: 'Python 3',
        code: 'class Solution: pass\n',
      }
    );

    const retryResp = await dispatchRuntimeMessage(MESSAGE_TYPES.RETRY_FAILED_UPLOAD, {
      recordId: failed.record.recordId,
    });
    assert.equal(retryResp.ok, true);
    assert.equal((await getConfigurationStatus()).stats.failedUploads, 0);

    const prefsResp = await dispatchRuntimeMessage(MESSAGE_TYPES.SAVE_PREFERENCES, {
      autoSync: false,
      attachMetrics: false,
      folderMode: 'difficulty',
    });
    assert.equal(prefsResp.ok, true);
    assert.equal(prefsResp.data.settings.autoSync, false);
    assert.equal(prefsResp.data.settings.attachMetrics, false);
    assert.equal(prefsResp.data.settings.folderMode, 'difficulty');

    // Sample upload uses clean `codesync-test/two-sum.py` path and preserves `/` separators
    const seenRequests = [];
    globalThis.fetch = async (url, init = {}) => {
      seenRequests.push({ method: init.method || 'GET', url });
      if (url.endsWith('/repos/Radhika-lokesh05/LeetCode-Solutions')) {
        return new Response(
          JSON.stringify({
            full_name: 'Radhika-lokesh05/LeetCode-Solutions',
            owner: { login: 'Radhika-lokesh05' },
            name: 'LeetCode-Solutions',
            default_branch: 'main',
            permissions: { pull: true, push: true },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('/branches/main')) {
        return new Response(JSON.stringify({ name: 'main' }), { status: 200 });
      }
      if (url.includes('/contents/codesync-test/two-sum.py') && init.method === 'PUT') {
        return new Response(
          JSON.stringify({
            content: { path: 'codesync-test/two-sum.py', html_url: 'https://github.com/file' },
            commit: { sha: '1234abc', html_url: 'https://github.com/commit/1234abc' },
          }),
          { status: 201 }
        );
      }
      if (url.includes('/contents/codesync-test/two-sum.py')) {
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      }
      return new Response(JSON.stringify({ login: 'Radhika-lokesh05' }), { status: 200 });
    };

    await dispatchRuntimeMessage(MESSAGE_TYPES.VALIDATE_AND_SAVE_GITHUB, {
      token: 'github_pat_valid_user',
      repoOwner: 'Radhika-lokesh05',
      repoName: 'LeetCode-Solutions',
      branch: 'main',
      basePath: '.',
    });

    const sampleResp = await dispatchRuntimeMessage(MESSAGE_TYPES.UPLOAD_SAMPLE_FILE, {
      allowOverwrite: false,
    });
    assert.equal(sampleResp.ok, true);
    assert.equal(sampleResp.data.upload.path, 'codesync-test/two-sum.py');
    assert.ok(
      seenRequests.some(
        (r) =>
          r.method === 'GET' &&
          r.url ===
            'https://api.github.com/repos/Radhika-lokesh05/LeetCode-Solutions/contents/codesync-test/two-sum.py?ref=main'
      )
    );
    assert.ok(
      seenRequests.some(
        (r) =>
          r.method === 'PUT' &&
          r.url ===
            'https://api.github.com/repos/Radhika-lokesh05/LeetCode-Solutions/contents/codesync-test/two-sum.py'
      )
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('All DOM IDs referenced by popup.js and options.js exist in popup.html and options.html', async () => {
  const [popupHtml, popupJs, optionsHtml, optionsJs] = await Promise.all([
    fs.readFile(path.join(ROOT_DIR, 'popup.html'), 'utf8'),
    fs.readFile(path.join(ROOT_DIR, 'popup.js'), 'utf8'),
    fs.readFile(path.join(ROOT_DIR, 'options.html'), 'utf8'),
    fs.readFile(path.join(ROOT_DIR, 'options.js'), 'utf8'),
  ]);

  const checkIds = (html, js, label) => {
    const idRefs = Array.from(js.matchAll(/getElementById\(['"]([^'"]+)['"]\)/g)).map((m) => m[1]);
    assert.ok(idRefs.length > 0, `Expected getElementById calls in ${label}`);
    for (const id of idRefs) {
      assert.ok(
        html.includes(`id="${id}"`) || html.includes(`id='${id}'`),
        `Missing element id="${id}" referenced in ${label}`
      );
    }
  };

  checkIds(popupHtml, popupJs, 'popup.js');
  checkIds(optionsHtml, optionsJs, 'options.js');
});
