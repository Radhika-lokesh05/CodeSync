/**
 * github.js
 * Isolated GitHub REST API client for token validation, single-repository
 * verification, duplicate/conflict detection, and solution file commits.
 *
 * Security & reliability rules:
 * - Never hardcodes or logs tokens.
 * - Handles network failures, request timeouts, and GitHub API rate limits.
 * - Checks existing files before committing and never overwrites without explicit confirmation.
 */

import {
  APP_CONFIG,
  buildCommitMessage,
  decodeBase64ToUtf8,
  encodeUtf8ToBase64,
  formatProblemDirectory,
  formatSolutionPath,
  normalizeAndValidateRepoPath,
} from './utils.js';

const REQUEST_TIMEOUT_MS = 15000;

/**
 * Classifies a GitHub PAT prefix without storing or logging the secret itself.
 * @param {string} token
 * @returns {'fine-grained'|'classic'|'other'}
 */
export function detectTokenFormat(token = '') {
  const trimmed = String(token).trim();
  if (trimmed.startsWith('github_pat_')) {
    return 'fine-grained';
  }
  if (trimmed.startsWith('ghp_')) {
    return 'classic';
  }
  return 'other';
}

/**
 * Formats a retry duration in seconds into a concise human-readable string.
 * @param {number} seconds
 * @returns {string}
 */
function formatWaitDuration(seconds) {
  const safeSeconds = Math.max(1, Math.ceil(seconds));
  if (safeSeconds < 60) {
    return `${safeSeconds}s`;
  }
  const minutes = Math.floor(safeSeconds / 60);
  const remSeconds = safeSeconds % 60;
  return remSeconds > 0 ? `${minutes}m ${remSeconds}s` : `${minutes}m`;
}

/**
 * Maps GitHub HTTP error responses (including rate limits) to structured errors.
 * @param {number} status
 * @param {object|null} payload
 * @param {string} endpoint
 * @param {Headers} headers
 * @returns {Error}
 */
function buildGitHubApiError(status, payload, endpoint, headers) {
  const apiMessage = payload?.message || `GitHub API error (${status})`;
  const remaining = headers?.get('X-RateLimit-Remaining');
  const resetEpoch = Number(headers?.get('X-RateLimit-Reset') || 0);
  const retryAfterHeader = Number(headers?.get('Retry-After') || 0);
  const isRateLimit =
    status === 429 ||
    remaining === '0' ||
    retryAfterHeader > 0 ||
    /rate limit/i.test(apiMessage);

  let friendlyMessage = apiMessage;
  let code = 'GITHUB_API_ERROR';
  let retryAfterSeconds = 0;

  if (isRateLimit) {
    code = 'RATE_LIMIT';
    if (retryAfterHeader > 0) {
      retryAfterSeconds = retryAfterHeader;
    } else if (resetEpoch > 0) {
      retryAfterSeconds = Math.max(1, Math.ceil(resetEpoch - Date.now() / 1000));
    }
    const waitText = retryAfterSeconds > 0 ? ` Retry in ${formatWaitDuration(retryAfterSeconds)}.` : '';
    friendlyMessage = `GitHub API rate limit reached.${waitText}`;
  } else if (status === 401) {
    code = 'UNAUTHORIZED';
    friendlyMessage =
      'GitHub rejected the token (401 Unauthorized). Check that your Personal Access Token is valid and not expired.';
  } else if (status === 403) {
    code = 'FORBIDDEN';
    friendlyMessage =
      'Access denied (403 Forbidden). Ensure your fine-grained PAT grants "Metadata: Read" and "Contents: Read and Write" for this repository.';
  } else if (status === 404 && endpoint.startsWith('/repos/')) {
    code = 'NOT_FOUND';
    friendlyMessage =
      'Repository, branch, or file not found (404). Verify the owner/repository name and that your token is authorized for it.';
  } else if (status === 409) {
    code = 'CONFLICT';
    friendlyMessage =
      'Repository file conflict (409). The remote file changed concurrently—please retry.';
  } else if (status === 422) {
    code = 'VALIDATION_ERROR';
    friendlyMessage = `GitHub validation error (422): ${apiMessage}`;
  }

  const error = new Error(friendlyMessage);
  error.status = status;
  error.code = code;
  if (retryAfterSeconds > 0) {
    error.retryAfterSeconds = retryAfterSeconds;
  }
  return error;
}

/**
 * Executes an authenticated request against the GitHub REST API with timeout
 * and network failure handling. Never logs credentials.
 *
 * @param {string} endpoint - Relative API path (e.g. '/user')
 * @param {{ method?: string, token: string, body?: object }} options
 * @returns {Promise<*>}
 */
async function githubRequest(endpoint, { method = 'GET', token, body } = {}) {
  const cleanToken = String(token || '').trim();
  if (!cleanToken) {
    throw new Error('GitHub Personal Access Token is required.');
  }

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    const offlineError = new Error(
      'You appear to be offline. Reconnect to the internet and retry.'
    );
    offlineError.code = 'NETWORK_ERROR';
    throw offlineError;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let response;
  try {
    response = await fetch(`${APP_CONFIG.GITHUB_API_BASE}${endpoint}`, {
      method,
      signal: controller.signal,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${cleanToken}`,
        'X-GitHub-Api-Version': APP_CONFIG.GITHUB_API_VERSION,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch (networkErr) {
    if (networkErr?.name === 'AbortError') {
      const timeoutError = new Error(
        'Request to GitHub timed out. Check your network connection and try again.'
      );
      timeoutError.code = 'TIMEOUT';
      throw timeoutError;
    }
    const netError = new Error(
      'Network error while reaching GitHub API. Check your connection and try again.'
    );
    netError.code = 'NETWORK_ERROR';
    throw netError;
  } finally {
    clearTimeout(timeoutId);
  }

  const payload = response.status === 204 ? null : await response.json().catch(() => null);

  if (!response.ok) {
    throw buildGitHubApiError(response.status, payload, endpoint, response.headers);
  }

  return payload;
}

/**
 * Validates a GitHub Personal Access Token by calling `GET /user`.
 * @param {string} token
 * @returns {Promise<{ login: string, avatarUrl: string, profileUrl: string, tokenFormat: string }>}
 */
export async function validateToken(token) {
  const user = await githubRequest('/user', { token });
  return {
    login: user.login,
    avatarUrl: user.avatar_url,
    profileUrl: user.html_url,
    tokenFormat: detectTokenFormat(token),
  };
}

/**
 * Lists repositories accessible to the provided token so the user can choose
 * a single target repository from the Settings page.
 *
 * @param {string} token
 * @returns {Promise<Array<{ fullName: string, owner: string, name: string, defaultBranch: string, isPrivate: boolean, canPush: boolean }>>}
 */
export async function listAccessibleRepositories(token) {
  const repos = await githubRequest(
    '/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member',
    { token }
  );

  return (Array.isArray(repos) ? repos : []).map((repo) => ({
    fullName: repo.full_name,
    owner: repo.owner?.login || '',
    name: repo.name,
    defaultBranch: repo.default_branch || 'main',
    isPrivate: Boolean(repo.private),
    canPush: Boolean(repo.permissions?.push),
  }));
}

/**
 * Verifies repository existence, Metadata: Read access, Contents: Read/Write
 * capability (`permissions.push`), and branch readiness for a single repository.
 */
export async function verifyRepository(token, owner, repo, branch = 'main') {
  const cleanOwner = String(owner || '').trim();
  const cleanRepo = String(repo || '').trim();
  const cleanBranch = String(branch || 'main').trim() || 'main';

  if (!cleanOwner || !cleanRepo) {
    throw new Error('GitHub username/owner and repository name are required.');
  }

  const repository = await githubRequest(
    `/repos/${encodeURIComponent(cleanOwner)}/${encodeURIComponent(cleanRepo)}`,
    { token }
  );

  if (repository.permissions && repository.permissions.push === false) {
    throw new Error(
      `Read-only access to "${repository.full_name}". Grant "Contents: Read and Write" permission on your fine-grained PAT.`
    );
  }

  let isEmptyRepo = false;
  try {
    await githubRequest(
      `/repos/${encodeURIComponent(cleanOwner)}/${encodeURIComponent(cleanRepo)}/branches/${encodeURIComponent(cleanBranch)}`,
      { token }
    );
  } catch (branchError) {
    if (branchError.status !== 404) {
      throw branchError;
    }

    try {
      await githubRequest(
        `/repos/${encodeURIComponent(cleanOwner)}/${encodeURIComponent(cleanRepo)}/commits?per_page=1`,
        { token }
      );
      throw new Error(
        `Branch "${cleanBranch}" does not exist in "${repository.full_name}". Try "${repository.default_branch}" or create the branch first.`
      );
    } catch (commitCheckError) {
      if (commitCheckError.status === 409) {
        isEmptyRepo = true;
      } else {
        throw commitCheckError;
      }
    }
  }

  return {
    fullName: repository.full_name,
    owner: repository.owner?.login || cleanOwner,
    name: repository.name,
    defaultBranch: repository.default_branch || 'main',
    branch: cleanBranch,
    isEmptyRepo,
    isPrivate: Boolean(repository.private),
    permissions: repository.permissions || {},
  };
}

/**
 * Encodes each segment of a validated repository file path while preserving `/` separators.
 * @param {string} rawPath
 * @returns {{ sanitizedPath: string, encodedPath: string }}
 */
function prepareContentsPath(rawPath) {
  const sanitizedPath = normalizeAndValidateRepoPath(rawPath);
  const encodedPath = sanitizedPath.split('/').map(encodeURIComponent).join('/');
  return { sanitizedPath, encodedPath };
}

/**
 * Retrieves existing file metadata (blob SHA and decoded content when available).
 * Returns null when the file does not yet exist (HTTP 404).
 *
 * @param {string} token
 * @param {{ owner: string, repo: string, path: string, branch: string }} params
 * @returns {Promise<{ sha: string, path: string, htmlUrl: string, content: string|null } | null>}
 */
export async function getFileMetadata(token, { owner, repo, path, branch }) {
  const cleanOwner = String(owner || '').trim();
  const cleanRepo = String(repo || '').trim();
  const cleanBranch = String(branch || 'main').trim() || 'main';
  if (!cleanOwner || !cleanRepo) {
    throw new Error('Repository owner and repository name are required.');
  }

  const { sanitizedPath, encodedPath } = prepareContentsPath(path);

  try {
    const query = `?ref=${encodeURIComponent(cleanBranch)}`;
    const data = await githubRequest(
      `/repos/${encodeURIComponent(cleanOwner)}/${encodeURIComponent(cleanRepo)}/contents/${encodedPath}${query}`,
      { token }
    );
    return {
      sha: data.sha,
      path: data.path || sanitizedPath,
      htmlUrl: data.html_url || '',
      content:
        data.encoding === 'base64' && typeof data.content === 'string'
          ? decodeBase64ToUtf8(data.content)
          : null,
    };
  } catch (error) {
    if (error.status === 404) {
      return null;
    }
    if (error.status === 422) {
      const wrapped = new Error(
        `${error.message} (repo: "${cleanOwner}/${cleanRepo}", branch: "${cleanBranch}", path: "${sanitizedPath}")`
      );
      wrapped.status = error.status;
      wrapped.code = error.code;
      throw wrapped;
    }
    throw error;
  }
}

/**
 * Normalizes trailing newlines/line endings for duplicate comparison.
 * @param {string} text
 * @returns {string}
 */
function normalizeSourceForComparison(text = '') {
  return String(text).replace(/\r\n/g, '\n').trimEnd();
}

/**
 * Creates a new file or updates an existing file in the target GitHub repository.
 * Note: GitHub Contents API automatically creates intermediate folders from `path`.
 */
export async function upsertFile(
  token,
  { owner, repo, branch, path, content, message, sha = '' }
) {
  const cleanOwner = String(owner || '').trim();
  const cleanRepo = String(repo || '').trim();
  const cleanBranch = String(branch || 'main').trim() || 'main';
  if (!cleanOwner || !cleanRepo) {
    throw new Error('Repository owner and repository name are required.');
  }

  const { sanitizedPath, encodedPath } = prepareContentsPath(path);

  let targetSha = sha;
  if (!targetSha) {
    const existing = await getFileMetadata(token, {
      owner: cleanOwner,
      repo: cleanRepo,
      path: sanitizedPath,
      branch: cleanBranch,
    });
    targetSha = existing?.sha || '';
  }

  const body = {
    message,
    content: encodeUtf8ToBase64(content),
    branch: cleanBranch,
    ...(targetSha ? { sha: targetSha } : {}),
  };

  try {
    const result = await githubRequest(
      `/repos/${encodeURIComponent(cleanOwner)}/${encodeURIComponent(cleanRepo)}/contents/${encodedPath}`,
      {
        method: 'PUT',
        token,
        body,
      }
    );

    return {
      action: targetSha ? 'updated' : 'created',
      path: result.content?.path || sanitizedPath,
      commitSha: result.commit?.sha || '',
      commitUrl: result.commit?.html_url || '',
      fileUrl: result.content?.html_url || '',
    };
  } catch (error) {
    if (error.status === 422 || error.status === 404 || error.status === 409) {
      const wrapped = new Error(
        `${error.message} (repo: "${cleanOwner}/${cleanRepo}", branch: "${cleanBranch}", path: "${sanitizedPath}")`
      );
      wrapped.status = error.status;
      wrapped.code = error.code;
      throw wrapped;
    }
    throw error;
  }
}

/**
 * Synchronizes a LeetCode solution (and optional README.md) to the single
 * authorized GitHub repository.
 *
 * Guarantees:
 * - Refuses to run without authorization and repository configuration.
 * - Checks whether an identical or conflicting solution already exists remotely.
 * - Never overwrites an existing solution file unless `solutionPayload.allowOverwrite === true`.
 */
export async function uploadSolution(repoConfig, solutionPayload, { onProgress } = {}) {
  if (!repoConfig?.token || !repoConfig?.owner || !repoConfig?.repo) {
    throw new Error('Authorization and a configured target repository are required before uploading.');
  }

  if (!solutionPayload?.accepted && !solutionPayload?.isSampleTest) {
    throw new Error('Only Accepted solutions may be synchronized to GitHub.');
  }

  if (!solutionPayload?.code) {
    throw new Error('Solution source code is required for upload.');
  }

  const branch = repoConfig.branch || 'main';
  const folderMode = repoConfig.folderMode || 'number-slug';
  const solutionPath = solutionPayload.customPath
    ? normalizeAndValidateRepoPath(solutionPayload.customPath)
    : formatSolutionPath(repoConfig.basePath, solutionPayload, folderMode);
  let commitMessage = buildCommitMessage(repoConfig.commitMessageTemplate, {
    id: solutionPayload.id,
    title: solutionPayload.title,
    difficulty: solutionPayload.difficulty,
    language: solutionPayload.languageLabel || solutionPayload.language,
  });

  if (repoConfig.attachMetrics && (solutionPayload.runtime || solutionPayload.memory)) {
    const metrics = [solutionPayload.runtime, solutionPayload.memory].filter(Boolean).join(', ');
    if (metrics) {
      commitMessage = `${commitMessage} [${metrics}]`;
    }
  }

  if (onProgress) {
    await onProgress({
      state: 'checking',
      progress: 35,
      message: `Checking ${solutionPath} in ${repoConfig.owner}/${repoConfig.repo}...`,
      path: solutionPath,
    });
  }

  const existingFile = await getFileMetadata(repoConfig.token, {
    owner: repoConfig.owner,
    repo: repoConfig.repo,
    path: solutionPath,
    branch,
  });

  if (existingFile) {
    const sameContent =
      existingFile.content !== null &&
      normalizeSourceForComparison(existingFile.content) ===
        normalizeSourceForComparison(solutionPayload.code);

    if (sameContent && !solutionPayload.isSampleTest) {
      return {
        status: 'duplicate',
        skipped: true,
        repository: `${repoConfig.owner}/${repoConfig.repo}`,
        branch,
        path: existingFile.path,
        fileUrl: existingFile.htmlUrl,
        message: 'Identical solution is already synchronized in GitHub.',
      };
    }

    if (!solutionPayload.allowOverwrite) {
      return {
        status: 'conflict',
        requiresOverwriteConfirm: true,
        repository: `${repoConfig.owner}/${repoConfig.repo}`,
        branch,
        path: existingFile.path,
        existingSha: existingFile.sha,
        fileUrl: existingFile.htmlUrl,
        message: `Solution already exists at "${existingFile.path}". Confirm overwrite to replace it.`,
      };
    }
  }

  if (onProgress) {
    await onProgress({
      state: 'uploading',
      progress: 70,
      message: `Uploading ${solutionPath}...`,
      path: solutionPath,
    });
  }

  const solutionResult = await upsertFile(repoConfig.token, {
    owner: repoConfig.owner,
    repo: repoConfig.repo,
    branch,
    path: solutionPath,
    content: solutionPayload.code,
    message: commitMessage,
    sha: existingFile?.sha || '',
  });

  let readmeResult = null;
  let readmeWarning = '';
  if (!solutionPayload.isSampleTest && repoConfig.includeReadme && solutionPayload.readmeContent) {
    try {
      const readmeDir = formatProblemDirectory(repoConfig.basePath, solutionPayload, folderMode);
      const readmePath = `${readmeDir}/README.md`;
      readmeResult = await upsertFile(repoConfig.token, {
        owner: repoConfig.owner,
        repo: repoConfig.repo,
        branch,
        path: readmePath,
        content: solutionPayload.readmeContent,
        message: `Docs: ${commitMessage}`,
      });
    } catch (readmeErr) {
      readmeWarning = readmeErr?.message || 'README.md update failed.';
    }
  }

  return {
    status: 'uploaded',
    repository: `${repoConfig.owner}/${repoConfig.repo}`,
    branch,
    action: solutionResult.action,
    path: solutionResult.path,
    commitSha: solutionResult.commitSha,
    commitUrl: solutionResult.commitUrl,
    fileUrl: solutionResult.fileUrl,
    readmeResult,
    ...(readmeWarning ? { readmeWarning } : {}),
  };
}
