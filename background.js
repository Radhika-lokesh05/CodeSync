/**
 * background.js
 * Manifest V3 service worker orchestrating LeetCode-to-GitHub synchronization,
 * local history tracking, `(slug, language)` duplicate detection, and failed upload retries.
 */

import {
  MESSAGE_TYPES,
  buildProblemReadme,
  buildSampleSolutionPayload,
  computeCodeHash,
  formatProblemNumber,
  formatSolutionPath,
  normalizeAndValidateRepoPath,
  normalizeBasePath,
} from './utils.js';
import {
  clearCredentials,
  getConfigurationStatus,
  getCredentials,
  getIndexedSolution,
  getPendingConflict,
  getRetryPayload,
  getSettings,
  recordSyncFailure,
  recordSyncSuccess,
  saveCredentials,
  saveLeetCodeStatus,
  savePendingConflict,
  saveSettings,
  saveSyncState,
} from './storage.js';
import {
  listAccessibleRepositories,
  getFileMetadata,
  uploadSolution,
  validateToken,
  verifyRepository,
} from './github.js';

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason === 'install') {
    const currentSettings = await getSettings();
    await saveSettings(currentSettings);
  }
});

async function resolveToken(providedToken) {
  const trimmed = String(providedToken || '').trim();
  if (trimmed) {
    return trimmed;
  }
  const stored = await getCredentials();
  return stored?.token || '';
}

async function handleGetStatus() {
  const status = await getConfigurationStatus();
  return { ok: true, data: status };
}

async function handleListAccessibleRepos(payload = {}) {
  const token = await resolveToken(payload.token);
  if (!token) {
    return {
      ok: false,
      error: 'Enter your GitHub Personal Access Token first to load repositories.',
    };
  }

  const user = await validateToken(token);
  const repositories = await listAccessibleRepositories(token);

  return {
    ok: true,
    data: {
      username: user.login,
      tokenFormat: user.tokenFormat,
      repositories,
    },
  };
}

async function handleValidateAndSaveGitHub(payload = {}) {
  const token = await resolveToken(payload.token);
  if (!token) {
    return {
      ok: false,
      error: 'Please provide your GitHub fine-grained Personal Access Token.',
    };
  }

  const owner = String(payload.repoOwner || '').trim();
  const repo = String(payload.repoName || '').trim();
  const branch = String(payload.branch || 'main').trim() || 'main';

  if (!owner || !repo) {
    return {
      ok: false,
      error: 'Please provide both a GitHub username/owner and a repository name.',
    };
  }

  const cleanBasePath = normalizeBasePath(payload.basePath ?? '');

  const user = await validateToken(token);
  const repository = await verifyRepository(token, owner, repo, branch);

  await saveCredentials({
    token,
    username: user.login,
    tokenFormat: user.tokenFormat,
  });

  const savedSettings = await saveSettings({
    repoOwner: repository.owner,
    repoName: repository.name,
    branch: repository.branch,
    basePath: cleanBasePath,
    commitMessageTemplate: String(payload.commitMessageTemplate ?? '').trim(),
    autoSync: payload.autoSync !== undefined ? Boolean(payload.autoSync) : true,
    includeReadme: payload.includeReadme !== undefined ? Boolean(payload.includeReadme) : true,
  });

  return {
    ok: true,
    data: {
      username: user.login,
      tokenFormat: user.tokenFormat,
      repository,
      settings: savedSettings,
    },
  };
}

async function handleVerifyGitHubConnection() {
  const [credentials, settings] = await Promise.all([getCredentials(), getSettings()]);

  if (!credentials?.token) {
    return {
      ok: false,
      error: 'No GitHub token saved. Open Settings to provide and validate your token.',
    };
  }

  const user = await validateToken(credentials.token);

  if (!settings.repoOwner || !settings.repoName) {
    return {
      ok: false,
      error: 'GitHub token is valid, but no target repository is selected yet.',
    };
  }

  const repository = await verifyRepository(
    credentials.token,
    settings.repoOwner,
    settings.repoName,
    settings.branch
  );

  return {
    ok: true,
    data: {
      username: user.login,
      tokenFormat: user.tokenFormat,
      repository,
    },
  };
}

async function handleDisconnectGitHub() {
  await Promise.all([clearCredentials(), savePendingConflict(null)]);
  await saveSyncState({
    state: 'idle',
    progress: 0,
    message: 'GitHub disconnected',
  });
  return { ok: true };
}

/**
 * Updates non-sensitive synchronization preferences locally/sync storage
 * without requiring a GitHub API round-trip.
 */
async function handleSavePreferences(payload = {}) {
  const allowedModes = new Set(['number-slug', 'difficulty', 'language']);
  const patch = {};
  if (payload.autoSync !== undefined) patch.autoSync = Boolean(payload.autoSync);
  if (payload.includeReadme !== undefined) patch.includeReadme = Boolean(payload.includeReadme);
  if (payload.attachMetrics !== undefined) patch.attachMetrics = Boolean(payload.attachMetrics);
  if (payload.folderMode && allowedModes.has(payload.folderMode)) {
    patch.folderMode = payload.folderMode;
  }

  const savedSettings = await saveSettings(patch);
  return { ok: true, data: { settings: savedSettings } };
}

/**
 * Executes the full upload pipeline with:
 * - Local `(slug, language)` duplicate detection for unchanged solutions
 * - Remote existence & overwrite protection
 * - Success & failure persistence in local synchronization history (without tokens)
 */
async function executeAuthorizedUpload(solutionPayload, { replaceRecordId = '' } = {}) {
  const problemNumber = formatProblemNumber(solutionPayload.id);
  const cleanTitle = solutionPayload.title || solutionPayload.slug || 'Solution';
  const displayTitle = problemNumber ? `${problemNumber}. ${cleanTitle}` : cleanTitle;

  const [credentials, settings, codeHash] = await Promise.all([
    getCredentials(),
    getSettings(),
    computeCodeHash(solutionPayload.code || ''),
  ]);

  const targetPath = solutionPayload.customPath
    ? normalizeAndValidateRepoPath(solutionPayload.customPath)
    : formatSolutionPath(
        settings.basePath,
        solutionPayload,
        settings.folderMode || 'number-slug'
      );

  const baseRecordFields = {
    problemNumber,
    problemSlug: solutionPayload.slug || '',
    problemTitle: cleanTitle,
    difficulty: solutionPayload.difficulty || 'Unknown',
    language: solutionPayload.language || 'txt',
    languageLabel: solutionPayload.languageLabel || solutionPayload.language || 'Unknown',
    filePath: targetPath,
    submissionId: solutionPayload.submissionId || null,
    codeHash,
  };

  if (!credentials?.token || !settings.repoOwner || !settings.repoName) {
    const errorMsg = !credentials?.token
      ? 'Upload blocked: GitHub is not connected. Configure your token in Settings.'
      : 'Upload blocked: No target repository selected in Settings.';

    if (!solutionPayload.isSampleTest) {
      await recordSyncFailure(
        { ...baseRecordFields, errorMessage: errorMsg },
        solutionPayload,
        { replaceRecordId }
      );
    }
    await saveSyncState({
      state: 'error',
      progress: 0,
      problemTitle: displayTitle,
      path: targetPath,
      message: errorMsg,
    });
    return { ok: false, error: errorMsg };
  }

  // Local duplicate check by (problemSlug, language) + normalized SHA-256 code hash
  if (
    solutionPayload.slug &&
    !solutionPayload.manual &&
    !solutionPayload.allowOverwrite &&
    !solutionPayload.isSampleTest
  ) {
    const existingLocal = await getIndexedSolution(
      solutionPayload.slug,
      solutionPayload.language
    );

    if (existingLocal && existingLocal.codeHash === codeHash) {
      const msg = `Unchanged solution for ${displayTitle} (${baseRecordFields.languageLabel}) is already synchronized.`;
      await saveSyncState({
        state: 'duplicate',
        progress: 100,
        problemTitle: displayTitle,
        path: existingLocal.filePath || targetPath,
        fileUrl: existingLocal.commitUrl || '',
        message: msg,
      });

      return {
        ok: true,
        data: {
          skipped: true,
          duplicate: true,
          reason: msg,
          upload: {
            path: existingLocal.filePath || targetPath,
            fileUrl: existingLocal.commitUrl || '',
          },
        },
      };
    }
  }

  try {
    await saveSyncState({
      state: 'checking',
      progress: 15,
      problemTitle: displayTitle,
      path: targetPath,
      message: `Verifying access to ${settings.repoOwner}/${settings.repoName}...`,
    });

    await verifyRepository(
      credentials.token,
      settings.repoOwner,
      settings.repoName,
      settings.branch
    );

    const uploadResult = await uploadSolution(
      {
        token: credentials.token,
        owner: settings.repoOwner,
        repo: settings.repoName,
        branch: settings.branch,
        basePath: settings.basePath,
        folderMode: settings.folderMode || 'number-slug',
        attachMetrics: settings.attachMetrics !== false,
        commitMessageTemplate: settings.commitMessageTemplate,
        includeReadme: settings.includeReadme,
      },
      solutionPayload,
      {
        onProgress: async (progressUpdate) => {
          await saveSyncState({
            ...progressUpdate,
            problemTitle: displayTitle,
          });
        },
      }
    );

    if (uploadResult.status === 'duplicate') {
      await savePendingConflict(null);
      await saveSyncState({
        state: 'duplicate',
        progress: 100,
        problemTitle: displayTitle,
        path: uploadResult.path,
        fileUrl: uploadResult.fileUrl,
        message: uploadResult.message,
      });

      return {
        ok: true,
        data: {
          skipped: true,
          duplicate: true,
          upload: uploadResult,
          reason: uploadResult.message,
        },
      };
    }

    if (uploadResult.status === 'conflict') {
      await savePendingConflict(solutionPayload);
      await saveSyncState({
        state: 'conflict',
        progress: 50,
        problemTitle: displayTitle,
        path: uploadResult.path,
        fileUrl: uploadResult.fileUrl,
        message: uploadResult.message,
      });

      return {
        ok: true,
        data: {
          conflict: true,
          requiresOverwriteConfirm: true,
          upload: uploadResult,
          message: uploadResult.message,
        },
      };
    }

    await savePendingConflict(null);

    const { stats, history } = await recordSyncSuccess(
      {
        ...baseRecordFields,
        filePath: uploadResult.path,
        action: uploadResult.action,
        commitSha: uploadResult.commitSha,
        commitUrl: uploadResult.commitUrl || uploadResult.fileUrl || '',
      },
      { replaceRecordId }
    );

    const actionVerb = uploadResult.action === 'updated' ? 'Updated' : 'Synced';
    await saveSyncState({
      state: 'success',
      progress: 100,
      problemTitle: displayTitle,
      path: uploadResult.path,
      commitSha: uploadResult.commitSha,
      commitUrl: uploadResult.commitUrl,
      fileUrl: uploadResult.fileUrl,
      action: uploadResult.action,
      message: `${actionVerb} ${uploadResult.path}`,
    });

    return {
      ok: true,
      data: {
        upload: uploadResult,
        stats,
        history,
      },
    };
  } catch (error) {
    const errorMsg = error?.message || 'Synchronization failed.';
    if (!solutionPayload.isSampleTest) {
      await recordSyncFailure(
        { ...baseRecordFields, errorMessage: errorMsg },
        solutionPayload,
        { replaceRecordId }
      );
    }
    await saveSyncState({
      state: 'error',
      progress: 0,
      problemTitle: displayTitle,
      path: targetPath,
      message: errorMsg,
    });
    return { ok: false, error: errorMsg };
  }
}

async function handleUploadSampleFile(payload = {}) {
  const samplePayload = {
    ...buildSampleSolutionPayload(),
    accepted: true,
    isSampleTest: true,
    allowOverwrite: Boolean(payload.allowOverwrite),
  };
  return executeAuthorizedUpload(samplePayload);
}

async function handleLeetCodePageActive(payload = {}) {
  const status = await saveLeetCodeStatus(payload);
  return { ok: true, data: status };
}

async function handleSubmissionAccepted(payload = {}) {
  if (payload.accepted !== true) {
    return {
      ok: false,
      error: 'Upload blocked: Only Accepted solutions can be synchronized.',
    };
  }

  if (!payload.slug || !String(payload.code || '').trim()) {
    return {
      ok: false,
      error: 'Upload blocked: Missing problem slug or solution source code.',
    };
  }

  const settings = await getSettings();
  if (!settings.autoSync && !payload.manual) {
    return {
      ok: true,
      data: { skipped: true, reason: 'Auto-sync is paused. Use Manual Upload to sync.' },
    };
  }

  const enrichedPayload = {
    ...payload,
    readmeContent: payload.readmeContent || buildProblemReadme(payload),
  };

  return executeAuthorizedUpload(enrichedPayload);
}

async function handleResolveOverwrite(payload = {}) {
  if (!payload.confirm) {
    await savePendingConflict(null);
    await saveSyncState({
      state: 'idle',
      progress: 0,
      message: 'Overwrite cancelled — existing GitHub solution kept.',
    });
    return { ok: true, data: { cancelled: true } };
  }

  const storedConflict = await getPendingConflict();
  const targetPayload = payload.solutionPayload || storedConflict;
  if (!targetPayload) {
    return {
      ok: false,
      error: 'No pending solution found to overwrite.',
    };
  }

  return executeAuthorizedUpload({
    ...targetPayload,
    accepted: true,
    manual: true,
    allowOverwrite: true,
    readmeContent: targetPayload.readmeContent || buildProblemReadme(targetPayload),
  });
}

async function handleRetryFailedUpload(payload = {}) {
  const recordId = String(payload.recordId || '').trim();
  if (!recordId) {
    return { ok: false, error: 'Missing failed upload record ID.' };
  }

  const retryPayload = await getRetryPayload(recordId);
  if (!retryPayload || !retryPayload.code) {
    return {
      ok: false,
      error: 'Source code for this failed upload is no longer available. Re-submit or upload from the LeetCode tab.',
    };
  }

  return executeAuthorizedUpload(
    {
      ...retryPayload,
      accepted: true,
      manual: true,
      readmeContent: buildProblemReadme(retryPayload),
    },
    { replaceRecordId: recordId }
  );
}

/**
 * Checks duplicate status (local index + remote GitHub repo) for staged
 * historical submissions before uploading.
 */
async function handleCheckHistoricalDuplicates(payload = {}) {
  const items = Array.isArray(payload.items) ? payload.items : [];
  const [credentials, settings] = await Promise.all([getCredentials(), getSettings()]);

  if (!credentials?.token || !settings.repoOwner || !settings.repoName) {
    return {
      ok: false,
      error: 'Connect your GitHub token and target repository in Settings before checking duplicates.',
    };
  }

  await verifyRepository(
    credentials.token,
    settings.repoOwner,
    settings.repoName,
    settings.branch
  );

  const results = [];
  for (const item of items) {
    const targetPath = formatSolutionPath(
      settings.basePath,
      item,
      settings.folderMode || 'number-slug'
    );
    const existingLocal = item.slug
      ? await getIndexedSolution(item.slug, item.language)
      : null;

    let duplicateStatus = 'new';
    let existingFileUrl = existingLocal?.commitUrl || '';

    if (item.code && item.code.trim()) {
      const codeHash = await computeCodeHash(item.code);
      if (existingLocal && existingLocal.codeHash === codeHash) {
        duplicateStatus = 'duplicate';
      } else {
        const remote = await getFileMetadata(credentials.token, {
          owner: settings.repoOwner,
          repo: settings.repoName,
          path: targetPath,
          branch: settings.branch,
        });
        if (remote) {
          existingFileUrl = remote.htmlUrl || existingFileUrl;
          const normRemote = String(remote.content ?? '').replace(/\r\n/g, '\n').trimEnd();
          const normLocal = String(item.code).replace(/\r\n/g, '\n').trimEnd();
          duplicateStatus = remote.content !== null && normRemote === normLocal ? 'duplicate' : 'conflict';
        }
      }
    } else {
      const remote = await getFileMetadata(credentials.token, {
        owner: settings.repoOwner,
        repo: settings.repoName,
        path: targetPath,
        branch: settings.branch,
      });
      if (remote || existingLocal) {
        duplicateStatus = 'conflict';
        existingFileUrl = remote?.htmlUrl || existingFileUrl;
      } else {
        duplicateStatus = 'unchecked';
      }
    }

    results.push({
      localId: item.localId,
      duplicateStatus,
      existingFileUrl,
      targetPath,
    });
  }

  return { ok: true, data: { results } };
}

/**
 * Uploads selected historical solutions sequentially to the configured GitHub
 * repository, detecting duplicates, respecting overwrite confirmation, and
 * maintaining synchronization history.
 */
async function handleUploadHistoricalBatch(payload = {}) {
  const items = Array.isArray(payload.items) ? payload.items : [];
  if (!items.length) {
    return { ok: false, error: 'Select at least one historical solution with source code to upload.' };
  }

  const [credentials, settings] = await Promise.all([getCredentials(), getSettings()]);
  if (!credentials?.token || !settings.repoOwner || !settings.repoName) {
    return {
      ok: false,
      error: 'Upload blocked: Configure your GitHub token and repository in Settings first.',
    };
  }

  await verifyRepository(
    credentials.token,
    settings.repoOwner,
    settings.repoName,
    settings.branch
  );

  const results = [];
  let uploadedCount = 0;
  let duplicateCount = 0;
  let conflictCount = 0;
  let failedCount = 0;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const label = item.problemNumber
      ? `${item.problemNumber}. ${item.title}`
      : item.title || item.slug || 'Solution';

    if (!item.slug || !String(item.code || '').trim()) {
      failedCount += 1;
      results.push({
        localId: item.localId,
        outcome: 'failed',
        message: 'Missing source code. Import a file or paste code in Review first.',
      });
      continue;
    }

    await saveSyncState({
      state: 'uploading',
      progress: Math.max(10, Math.round(((i + 0.5) / items.length) * 100)),
      problemTitle: label,
      message: `Historical sync (${i + 1}/${items.length}): ${label}...`,
    });

    const outcome = await executeAuthorizedUpload({
      id: item.id,
      slug: item.slug,
      title: item.title,
      difficulty: item.difficulty || 'Unknown',
      url: item.url || `https://leetcode.com/problems/${item.slug}/`,
      language: item.language,
      languageLabel: item.languageLabel,
      submissionId: item.submissionId || null,
      code: item.code,
      accepted: true,
      manual: true,
      allowOverwrite: Boolean(item.allowOverwrite || payload.allowOverwrite),
      readmeContent: buildProblemReadme({
        ...item,
        url: item.url || `https://leetcode.com/problems/${item.slug}/`,
      }),
    });

    if (!outcome.ok) {
      failedCount += 1;
      results.push({
        localId: item.localId,
        outcome: 'failed',
        message: outcome.error || 'Upload failed.',
      });
    } else if (outcome.data?.duplicate) {
      duplicateCount += 1;
      results.push({
        localId: item.localId,
        outcome: 'duplicate',
        duplicateStatus: 'duplicate',
        existingFileUrl: outcome.data.upload?.fileUrl || '',
        message: outcome.data.reason || 'Already synchronized.',
      });
    } else if (outcome.data?.conflict) {
      conflictCount += 1;
      results.push({
        localId: item.localId,
        outcome: 'conflict',
        duplicateStatus: 'conflict',
        existingFileUrl: outcome.data.upload?.fileUrl || '',
        message: outcome.data.message || 'Existing file differs — confirm overwrite.',
      });
    } else {
      uploadedCount += 1;
      results.push({
        localId: item.localId,
        outcome: 'uploaded',
        duplicateStatus: 'duplicate',
        existingFileUrl: outcome.data?.upload?.fileUrl || '',
        commitUrl: outcome.data?.upload?.commitUrl || '',
        path: outcome.data?.upload?.path || '',
      });
    }
  }

  const summaryParts = [];
  if (uploadedCount > 0) summaryParts.push(`${uploadedCount} uploaded`);
  if (duplicateCount > 0) summaryParts.push(`${duplicateCount} duplicate skipped`);
  if (conflictCount > 0) summaryParts.push(`${conflictCount} awaiting overwrite`);
  if (failedCount > 0) summaryParts.push(`${failedCount} failed`);
  const summaryMessage = `Historical Sync: ${summaryParts.join(', ') || 'completed'}.`;

  await saveSyncState({
    state: failedCount > 0 && uploadedCount === 0 ? 'error' : conflictCount > 0 ? 'conflict' : 'success',
    progress: 100,
    message: summaryMessage,
  });

  return {
    ok: true,
    data: {
      results,
      summary: {
        uploadedCount,
        duplicateCount,
        conflictCount,
        failedCount,
        message: summaryMessage,
      },
    },
  };
}

const MESSAGE_HANDLERS = {
  [MESSAGE_TYPES.GET_STATUS]: () => handleGetStatus(),
  [MESSAGE_TYPES.LIST_ACCESSIBLE_REPOS]: (payload) => handleListAccessibleRepos(payload),
  [MESSAGE_TYPES.VALIDATE_AND_SAVE_GITHUB]: (payload) => handleValidateAndSaveGitHub(payload),
  [MESSAGE_TYPES.VERIFY_GITHUB_CONNECTION]: () => handleVerifyGitHubConnection(),
  [MESSAGE_TYPES.SAVE_PREFERENCES]: (payload) => handleSavePreferences(payload),
  [MESSAGE_TYPES.DISCONNECT_GITHUB]: () => handleDisconnectGitHub(),
  [MESSAGE_TYPES.UPLOAD_SAMPLE_FILE]: (payload) => handleUploadSampleFile(payload),
  [MESSAGE_TYPES.SYNC_NOW]: (payload) => handleUploadSampleFile(payload),
  [MESSAGE_TYPES.LEETCODE_PAGE_ACTIVE]: (payload) => handleLeetCodePageActive(payload),
  [MESSAGE_TYPES.SUBMISSION_ACCEPTED]: (payload) => handleSubmissionAccepted(payload),
  [MESSAGE_TYPES.RESOLVE_OVERWRITE]: (payload) => handleResolveOverwrite(payload),
  [MESSAGE_TYPES.RETRY_FAILED_UPLOAD]: (payload) => handleRetryFailedUpload(payload),
  [MESSAGE_TYPES.CHECK_HISTORICAL_DUPLICATES]: (payload) => handleCheckHistoricalDuplicates(payload),
  [MESSAGE_TYPES.UPLOAD_HISTORICAL_BATCH]: (payload) => handleUploadHistoricalBatch(payload),
};

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const handler = MESSAGE_HANDLERS[message?.type];
  if (!handler) {
    return false;
  }

  Promise.resolve(handler(message.payload))
    .then((result) => sendResponse(result))
    .catch((error) => {
      sendResponse({
        ok: false,
        error: error?.message || 'Unexpected background worker error.',
      });
    });

  return true;
});
