/**
 * options.js
 * Controller for the CodeSync Settings & GitHub Integration page.
 *
 * Security behavior:
 * - Never pre-fills saved secret tokens into the DOM input field.
 * - Never prints tokens to the console.
 * - Validates both the token and single repository access in background.js
 *   before persisting credentials or settings.
 */

import { MESSAGE_TYPES } from './utils.js';

const form = document.getElementById('settings-form');
const fields = {
  token: document.getElementById('github-token'),
  repoSelect: document.getElementById('repo-select'),
  repoOwner: document.getElementById('repo-owner'),
  repoName: document.getElementById('repo-name'),
  branch: document.getElementById('repo-branch'),
  basePath: document.getElementById('base-path'),
  commitMessageTemplate: document.getElementById('commit-template'),
  autoSync: document.getElementById('auto-sync'),
  includeReadme: document.getElementById('include-readme'),
};

const controls = {
  connectionBadge: document.getElementById('connection-badge'),
  toggleTokenBtn: document.getElementById('toggle-token-btn'),
  loadReposBtn: document.getElementById('load-repos-btn'),
  clearTokenBtn: document.getElementById('clear-token-btn'),
  verifyBtn: document.getElementById('verify-btn'),
  saveBtn: document.getElementById('save-btn'),
  uploadSampleBtn: document.getElementById('upload-sample-btn'),
  tokenStatus: document.getElementById('token-status'),
  feedback: document.getElementById('form-feedback'),
  sampleFeedback: document.getElementById('sample-upload-feedback'),
};

/**
 * Renders a plain-text status banner inside a target feedback container.
 * @param {HTMLElement} container
 * @param {string} message
 * @param {'neutral'|'success'|'error'} tone
 */
function setFeedback(container, message, tone = 'neutral') {
  container.replaceChildren();
  container.className = 'feedback';
  if (tone === 'success') {
    container.classList.add('feedback--success');
  } else if (tone === 'error') {
    container.classList.add('feedback--error');
  }
  container.textContent = message;
}

/**
 * Populates the repository dropdown with repositories accessible to the PAT.
 * @param {Array<object>} repositories
 * @param {string} selectedFullName
 */
function populateRepoSelect(repositories, selectedFullName = '') {
  fields.repoSelect.replaceChildren();

  const defaultOption = document.createElement('option');
  defaultOption.value = '';
  defaultOption.textContent = repositories.length
    ? 'Select one authorized repository...'
    : 'No accessible repositories found for this token.';
  fields.repoSelect.appendChild(defaultOption);

  for (const repo of repositories) {
    const option = document.createElement('option');
    option.value = JSON.stringify({
      owner: repo.owner,
      name: repo.name,
      defaultBranch: repo.defaultBranch,
    });
    const visibility = repo.isPrivate ? 'private' : 'public';
    const access = repo.canPush ? 'read/write' : 'read-only';
    option.textContent = `${repo.fullName} (${visibility}, ${access})`;
    if (selectedFullName && repo.fullName.toLowerCase() === selectedFullName.toLowerCase()) {
      option.selected = true;
    }
    fields.repoSelect.appendChild(option);
  }

  fields.repoSelect.disabled = repositories.length === 0;
}

/**
 * Loads non-sensitive configuration status from background.js.
 * Saved tokens remain in local storage and are never written back into the input value.
 */
async function loadConfiguration() {
  try {
    const response = await chrome.runtime.sendMessage({ type: MESSAGE_TYPES.GET_STATUS });
    if (!response?.ok) {
      throw new Error(response?.error || 'Unable to load saved configuration.');
    }

    const { isConfigured, hasToken, username, tokenFormat, settings } = response.data;

    fields.token.value = '';
    if (hasToken) {
      fields.token.placeholder = 'Token saved securely — enter a new token only to replace it';
      controls.tokenStatus.textContent = username
        ? `Validated token saved for @${username} (${tokenFormat}).`
        : 'Validated token saved in local storage.';
    } else {
      fields.token.placeholder = 'github_pat_...';
      controls.tokenStatus.textContent =
        'No token saved yet. Enter your fine-grained PAT and validate before saving.';
    }

    fields.repoOwner.value = settings.repoOwner || '';
    fields.repoName.value = settings.repoName || '';
    fields.branch.value = settings.branch || 'main';
    fields.basePath.value = settings.basePath || '';
    fields.commitMessageTemplate.value = settings.commitMessageTemplate || '';
    fields.autoSync.checked = Boolean(settings.autoSync);
    fields.includeReadme.checked = Boolean(settings.includeReadme);

    controls.connectionBadge.textContent = isConfigured ? 'Connected & Ready' : 'Setup Needed';
    controls.connectionBadge.className = `badge ${isConfigured ? 'badge--ready' : 'badge--pending'}`;
    controls.verifyBtn.disabled = !hasToken;
    controls.uploadSampleBtn.disabled = !isConfigured;
    controls.clearTokenBtn.disabled = !hasToken;
  } catch (error) {
    setFeedback(controls.feedback, error.message, 'error');
  }
}

/**
 * Loads accessible repositories from GitHub REST API via background.js.
 */
async function handleLoadRepositories() {
  controls.loadReposBtn.disabled = true;
  setFeedback(controls.feedback, 'Validating token and loading accessible repositories...');

  try {
    const response = await chrome.runtime.sendMessage({
      type: MESSAGE_TYPES.LIST_ACCESSIBLE_REPOS,
      payload: { token: fields.token.value.trim() },
    });

    if (!response?.ok) {
      throw new Error(response?.error || 'Could not load repositories.');
    }

    const { username, repositories } = response.data;
    if (!fields.repoOwner.value.trim()) {
      fields.repoOwner.value = username;
    }

    const currentFullName =
      fields.repoOwner.value.trim() && fields.repoName.value.trim()
        ? `${fields.repoOwner.value.trim()}/${fields.repoName.value.trim()}`
        : '';

    populateRepoSelect(repositories, currentFullName);
    setFeedback(
      controls.feedback,
      `Authenticated as @${username}. Loaded ${repositories.length} accessible repositor${repositories.length === 1 ? 'y' : 'ies'}.`,
      'success'
    );
  } catch (error) {
    setFeedback(controls.feedback, error.message, 'error');
  } finally {
    controls.loadReposBtn.disabled = false;
  }
}

/**
 * Validates the token and single repository permissions BEFORE saving.
 * @param {SubmitEvent} event
 */
async function handleValidateAndSave(event) {
  event.preventDefault();
  controls.saveBtn.disabled = true;
  setFeedback(controls.feedback, 'Validating GitHub token and repository permissions...');

  try {
    const response = await chrome.runtime.sendMessage({
      type: MESSAGE_TYPES.VALIDATE_AND_SAVE_GITHUB,
      payload: {
        token: fields.token.value.trim(),
        repoOwner: fields.repoOwner.value.trim(),
        repoName: fields.repoName.value.trim(),
        branch: fields.branch.value.trim() || 'main',
        basePath: fields.basePath.value.trim(),
        commitMessageTemplate: fields.commitMessageTemplate.value.trim(),
        autoSync: fields.autoSync.checked,
        includeReadme: fields.includeReadme.checked,
      },
    });

    if (!response?.ok) {
      throw new Error(response?.error || 'GitHub validation failed. Nothing was saved.');
    }

    const { username, repository } = response.data;
    await loadConfiguration();
    setFeedback(
      controls.feedback,
      `Validated & saved! Connected as @${username} to ${repository.fullName} (branch: ${repository.branch}).`,
      'success'
    );
  } catch (error) {
    setFeedback(controls.feedback, error.message, 'error');
  } finally {
    controls.saveBtn.disabled = false;
  }
}

/**
 * Verifies the currently stored credentials and single repository connection.
 */
async function handleVerifySavedConnection() {
  controls.verifyBtn.disabled = true;
  setFeedback(controls.feedback, 'Verifying saved GitHub credentials and repository access...');

  try {
    const response = await chrome.runtime.sendMessage({
      type: MESSAGE_TYPES.VERIFY_GITHUB_CONNECTION,
    });

    if (!response?.ok) {
      throw new Error(response?.error || 'Verification failed.');
    }

    const { username, repository } = response.data;
    setFeedback(
      controls.feedback,
      `Verified! Authenticated as @${username} with write access to ${repository.fullName} (${repository.branch}).`,
      'success'
    );
  } catch (error) {
    setFeedback(controls.feedback, error.message, 'error');
  } finally {
    controls.verifyBtn.disabled = false;
  }
}

/**
 * Clears the stored GitHub token from local storage.
 */
async function handleClearToken() {
  controls.clearTokenBtn.disabled = true;
  try {
    await chrome.runtime.sendMessage({ type: MESSAGE_TYPES.DISCONNECT_GITHUB });
    await loadConfiguration();
    setFeedback(controls.feedback, 'Disconnected and cleared stored GitHub token.', 'neutral');
    setFeedback(controls.sampleFeedback, '', 'neutral');
  } catch (error) {
    setFeedback(controls.feedback, error.message, 'error');
  } finally {
    controls.clearTokenBtn.disabled = false;
  }
}

/**
 * Uploads a sample LeetCode solution file to verify end-to-end GitHub commits.
 * Requires explicit confirmation before overwriting an existing remote file.
 * @param {boolean} [allowOverwrite=false]
 */
async function handleUploadSampleFile(allowOverwrite = false) {
  controls.uploadSampleBtn.disabled = true;
  setFeedback(
    controls.sampleFeedback,
    allowOverwrite
      ? 'Overwriting sample solution file on GitHub...'
      : 'Uploading sample solution file to GitHub...'
  );

  try {
    const response = await chrome.runtime.sendMessage({
      type: MESSAGE_TYPES.UPLOAD_SAMPLE_FILE,
      payload: { allowOverwrite },
    });

    if (!response?.ok) {
      throw new Error(response?.error || 'Sample upload failed.');
    }

    if (response.data?.conflict && response.data?.requiresOverwriteConfirm) {
      const conflictPath = response.data.upload?.path || 'sample file';
      controls.sampleFeedback.className = 'feedback';
      controls.sampleFeedback.replaceChildren();

      const msg = document.createTextNode(
        `A file already exists at "${conflictPath}". Confirm to overwrite it: `
      );
      const overwriteBtn = document.createElement('button');
      overwriteBtn.type = 'button';
      overwriteBtn.className = 'btn btn--secondary';
      overwriteBtn.textContent = 'Confirm Overwrite';
      overwriteBtn.addEventListener('click', () => handleUploadSampleFile(true));

      controls.sampleFeedback.append(msg, overwriteBtn);
      return;
    }

    const { upload } = response.data;
    const actionLabel = upload.action === 'updated' ? 'Updated' : 'Created';
    const shortSha = upload.commitSha ? upload.commitSha.slice(0, 7) : 'committed';

    controls.sampleFeedback.className = 'feedback feedback--success';
    controls.sampleFeedback.replaceChildren();

    const summary = document.createTextNode(
      `${actionLabel} "${upload.path}" in ${upload.repository} (${shortSha}). `
    );
    controls.sampleFeedback.appendChild(summary);

    const targetUrl = upload.commitUrl || upload.fileUrl;
    if (targetUrl) {
      const link = document.createElement('a');
      link.href = targetUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'View on GitHub';
      controls.sampleFeedback.appendChild(link);
    }
  } catch (error) {
    setFeedback(controls.sampleFeedback, `Upload failed: ${error.message}`, 'error');
  } finally {
    controls.uploadSampleBtn.disabled = false;
  }
}

fields.repoSelect.addEventListener('change', () => {
  if (!fields.repoSelect.value) {
    return;
  }
  try {
    const selected = JSON.parse(fields.repoSelect.value);
    fields.repoOwner.value = selected.owner || '';
    fields.repoName.value = selected.name || '';
    if (selected.defaultBranch) {
      fields.branch.value = selected.defaultBranch;
    }
  } catch {
    // Ignore malformed option payload.
  }
});

controls.toggleTokenBtn.addEventListener('click', () => {
  const isMasked = fields.token.type === 'password';
  fields.token.type = isMasked ? 'text' : 'password';
  controls.toggleTokenBtn.textContent = isMasked ? 'Hide' : 'Show';
});

controls.loadReposBtn.addEventListener('click', handleLoadRepositories);
controls.verifyBtn.addEventListener('click', handleVerifySavedConnection);
controls.clearTokenBtn.addEventListener('click', handleClearToken);
controls.uploadSampleBtn.addEventListener('click', () => handleUploadSampleFile(false));
form.addEventListener('submit', handleValidateAndSave);

document.addEventListener('DOMContentLoaded', loadConfiguration);
