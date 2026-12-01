/**
 * popup.js
 * Frontend controller for the CodeSync Chrome extension popup.
 *
 * Separation of concerns:
 * 1. Extension Service Adapter (`createExtensionClient`)
 *    Communicates with background.js and active LeetCode tabs via Chrome APIs
 *    and performs pure formatting/filtering with zero DOM dependencies.
 * 2. UI Presentation Layer (`CodeSyncPopupUI`)
 *    Manages DOM rendering, live progress/result updates, search/filtering, and retries.
 */

import {
  APP_CONFIG,
  MESSAGE_TYPES,
  formatProblemNumber,
  formatSolutionPath,
  parseSolutionFilename,
  sanitizePathSegment,
} from './utils.js';
import { saveHistoricalQueue } from './storage.js';

/* ========================================================================== */
/* 1. SERVICE ADAPTER & PURE HELPERS (No DOM Dependencies)                    */
/* ========================================================================== */

function formatRelativeTime(isoTimestamp) {
  if (!isoTimestamp) {
    return 'Never';
  }
  const diffMs = Date.now() - new Date(isoTimestamp).getTime();
  if (Number.isNaN(diffMs) || diffMs < 0) {
    return 'Just now';
  }
  const minutes = Math.floor(diffMs / 60000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function formatAbsoluteDateTime(isoTimestamp) {
  if (!isoTimestamp) return '';
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getDistinctLanguages(history = []) {
  const seen = new Map();
  for (const item of history) {
    const key = String(item.language || '').trim().toLowerCase();
    const label = String(item.languageLabel || item.language || '').trim();
    if (key && label && !seen.has(key)) {
      seen.set(key, label);
    }
  }
  return Array.from(seen.entries()).map(([key, label]) => ({ key, label }));
}

function createExtensionClient() {
  async function send(type, payload) {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
      throw new Error('Chrome extension runtime is unavailable.');
    }
    const response = await chrome.runtime.sendMessage({ type, payload });
    if (!response?.ok) {
      throw new Error(response?.error || 'Request failed.');
    }
    return response.data;
  }

  async function triggerActiveLeetCodeTabSync() {
    if (!chrome.tabs?.query || !chrome.tabs?.sendMessage) {
      return { handledByTab: false };
    }

    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!activeTab?.id || !activeTab.url?.startsWith('https://leetcode.com/problems/')) {
      return { handledByTab: false };
    }

    let response;
    try {
      response = await chrome.tabs.sendMessage(activeTab.id, {
        type: MESSAGE_TYPES.TRIGGER_MANUAL_SYNC,
      });
    } catch (tabErr) {
      if (/Receiving end does not exist/i.test(tabErr?.message || '')) {
        throw new Error('Refresh the LeetCode tab (F5) once after loading CodeSync, then retry.');
      }
      throw tabErr;
    }

    if (!response?.ok) {
      throw new Error(response?.error || 'Could not sync active LeetCode tab.');
    }
    return { handledByTab: true, data: response.data, pendingPrompt: response.pendingPrompt };
  }

  return {
    getStatus() {
      return send(MESSAGE_TYPES.GET_STATUS);
    },

    verifyGitHubConnection() {
      return send(MESSAGE_TYPES.VERIFY_GITHUB_CONNECTION);
    },

    validateAndSaveGitHub(settingsPayload) {
      return send(MESSAGE_TYPES.VALIDATE_AND_SAVE_GITHUB, settingsPayload);
    },

    savePreferences(prefs) {
      return send(MESSAGE_TYPES.SAVE_PREFERENCES, prefs);
    },

    disconnectGitHub() {
      return send(MESSAGE_TYPES.DISCONNECT_GITHUB);
    },

    uploadSampleFile() {
      return send(MESSAGE_TYPES.UPLOAD_SAMPLE_FILE);
    },

    resolveOverwrite(confirm) {
      return send(MESSAGE_TYPES.RESOLVE_OVERWRITE, { confirm });
    },

    retryFailedUpload(recordId) {
      return send(MESSAGE_TYPES.RETRY_FAILED_UPLOAD, { recordId });
    },

    async scanActiveLeetCodeHistorical() {
      if (!chrome.tabs?.query || !chrome.tabs?.sendMessage) {
        throw new Error('Chrome tabs permission is unavailable.');
      }
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (
        !activeTab?.id ||
        (!activeTab.url?.startsWith('https://leetcode.com/problems/') &&
          !activeTab.url?.startsWith('https://leetcode.com/submissions/'))
      ) {
        throw new Error(
          'Open your authenticated LeetCode Submissions page (leetcode.com/submissions/) or a problem page first.'
        );
      }

      let response;
      try {
        response = await chrome.tabs.sendMessage(activeTab.id, {
          type: MESSAGE_TYPES.SCAN_HISTORICAL_SUBMISSIONS,
        });
      } catch (tabErr) {
        if (/Receiving end does not exist/i.test(tabErr?.message || '')) {
          throw new Error('Refresh the LeetCode tab (F5) once after loading CodeSync, then scan again.');
        }
        throw tabErr;
      }
      if (!response?.ok) {
        throw new Error(response?.error || 'Could not scan LeetCode submissions.');
      }
      return response.data;
    },

    checkHistoricalDuplicates(items) {
      return send(MESSAGE_TYPES.CHECK_HISTORICAL_DUPLICATES, { items });
    },

    uploadHistoricalBatch(items, allowOverwrite = false) {
      return send(MESSAGE_TYPES.UPLOAD_HISTORICAL_BATCH, { items, allowOverwrite });
    },

    triggerActiveLeetCodeTabSync,

    filterHistory(history = [], { query = '', language = 'all', status = 'all' } = {}) {
      const normalizedQuery = query.trim().toLowerCase();
      const normalizedLang = language.trim().toLowerCase();

      return history.filter((item) => {
        const titleText = String(item.problemTitle || item.title || '').toLowerCase();
        const numberText = String(item.problemNumber || '').toLowerCase();
        const itemLang = String(item.language || '').trim().toLowerCase();
        const itemStatus = item.status === 'failed' ? 'failed' : 'success';

        const matchesQuery =
          !normalizedQuery ||
          titleText.includes(normalizedQuery) ||
          numberText.includes(normalizedQuery);
        const matchesLanguage = normalizedLang === 'all' || itemLang === normalizedLang;
        const matchesStatus = status === 'all' || itemStatus === status;

        return matchesQuery && matchesLanguage && matchesStatus;
      });
    },
  };
}

/* ========================================================================== */
/* 2. UI PRESENTATION & CONTROLLER LAYER                                      */
/* ========================================================================== */

class CodeSyncPopupUI {
  constructor(client) {
    this.client = client;
    this.statusData = null;
    this.activeTab = 'dashboard';
    this.dashboardFilter = { query: '', language: 'all' };
    this.historyFilter = { query: '', language: 'all', status: 'all' };
    this.reviewingLocalId = '';
    this.isBatchUploading = false;
    this.toastTimer = null;

    this.el = {
      tabButtons: Array.from(document.querySelectorAll('.tab-btn')),
      viewPanels: {
        dashboard: document.getElementById('section-dashboard'),
        github: document.getElementById('section-github'),
        leetcode: document.getElementById('section-leetcode'),
        history: document.getElementById('section-history'),
      },

      // Header & Dashboard Actions
      headerSettingsBtn: document.getElementById('header-settings-btn'),
      connectGithubBtn: document.getElementById('connect-github-btn'),
      connectGithubLabel: document.getElementById('connect-github-label'),
      manualSyncBtn: document.getElementById('manual-sync-btn'),
      manualSyncIcon: document.getElementById('manual-sync-icon'),
      manualSyncLabel: document.getElementById('manual-sync-label'),
      dashboardSettingsBtn: document.getElementById('dashboard-settings-btn'),
      viewAllHistoryBtn: document.getElementById('view-all-history-btn'),

      // Dashboard Status & Metrics
      githubConnPill: document.getElementById('github-conn-pill'),
      githubConnDetail: document.getElementById('github-conn-detail'),
      leetcodeConnPill: document.getElementById('leetcode-conn-pill'),
      leetcodeConnDetail: document.getElementById('leetcode-conn-detail'),
      totalSyncedCount: document.getElementById('total-synced-count'),
      weeklyDelta: document.getElementById('weekly-delta'),
      easyCount: document.getElementById('easy-count'),
      mediumCount: document.getElementById('medium-count'),
      hardCount: document.getElementById('hard-count'),
      successUploadsCount: document.getElementById('success-uploads-count'),
      failedUploadsCount: document.getElementById('failed-uploads-count'),
      syncDot: document.getElementById('sync-dot'),
      syncStatusText: document.getElementById('sync-status-text'),
      lastSyncTime: document.getElementById('last-sync-time'),
      syncProgressWrap: document.getElementById('sync-progress-wrap'),
      syncProgressFill: document.getElementById('sync-progress-fill'),
      syncResultBanner: document.getElementById('sync-result-banner'),
      syncResultText: document.getElementById('sync-result-text'),
      syncResultActions: document.getElementById('sync-result-actions'),
      dashboardSearchInput: document.getElementById('dashboard-search-input'),
      dashboardLangFilter: document.getElementById('dashboard-lang-filter'),
      recentProblemsList: document.getElementById('recent-problems-list'),

      // Historical Synchronization Section
      histQueueCount: document.getElementById('hist-queue-count'),
      histClearBtn: document.getElementById('hist-clear-btn'),
      histScanBtn: document.getElementById('hist-scan-btn'),
      histImportBtn: document.getElementById('hist-import-btn'),
      histFileInput: document.getElementById('hist-file-input'),
      histSelectAll: document.getElementById('hist-select-all'),
      histCheckDupsBtn: document.getElementById('hist-check-dups-btn'),
      histUploadSelectedBtn: document.getElementById('hist-upload-selected-btn'),
      histProgressWrap: document.getElementById('hist-progress-wrap'),
      histProgressFill: document.getElementById('hist-progress-fill'),
      histFeedback: document.getElementById('hist-feedback'),
      historicalSyncList: document.getElementById('historical-sync-list'),

      // Historical Review Panel
      histReviewPanel: document.getElementById('hist-review-panel'),
      reviewCloseBtn: document.getElementById('review-close-btn'),
      reviewNumberInput: document.getElementById('review-number-input'),
      reviewLangSelect: document.getElementById('review-lang-select'),
      reviewTitleInput: document.getElementById('review-title-input'),
      reviewDateLabel: document.getElementById('review-date-label'),
      reviewDupBadge: document.getElementById('review-dup-badge'),
      reviewPathPreview: document.getElementById('review-path-preview'),
      reviewAttachFileBtn: document.getElementById('review-attach-file-btn'),
      reviewFileInput: document.getElementById('review-file-input'),
      reviewCodeInput: document.getElementById('review-code-input'),
      reviewOverwriteRow: document.getElementById('review-overwrite-row'),
      reviewOverwriteCheck: document.getElementById('review-overwrite-check'),
      reviewSaveBtn: document.getElementById('review-save-btn'),
      reviewUploadOneBtn: document.getElementById('review-upload-one-btn'),

      // GitHub Settings Section
      ghSettingsAccount: document.getElementById('gh-settings-account'),
      ghSettingsStatusText: document.getElementById('gh-settings-status-text'),
      ghToggleConnBtn: document.getElementById('gh-toggle-conn-btn'),
      githubSettingsForm: document.getElementById('github-settings-form'),
      ghOwnerInput: document.getElementById('gh-owner-input'),
      ghRepoInput: document.getElementById('gh-repo-input'),
      ghBranchInput: document.getElementById('gh-branch-input'),
      ghPathInput: document.getElementById('gh-path-input'),
      ghCommitInput: document.getElementById('gh-commit-input'),
      openFullOptionsBtn: document.getElementById('open-full-options-btn'),

      // LeetCode Settings Section
      lcSettingsAccount: document.getElementById('lc-settings-account'),
      lcSettingsStatusText: document.getElementById('lc-settings-status-text'),
      lcToggleConnBtn: document.getElementById('lc-toggle-conn-btn'),
      leetcodeSettingsForm: document.getElementById('leetcode-settings-form'),
      lcAutosyncToggle: document.getElementById('lc-autosync-toggle'),
      lcReadmeToggle: document.getElementById('lc-readme-toggle'),
      lcMetricsToggle: document.getElementById('lc-metrics-toggle'),
      lcFolderMode: document.getElementById('lc-folder-mode'),

      // Synchronization History Section
      historySearchInput: document.getElementById('history-search-input'),
      historyLangFilter: document.getElementById('history-lang-filter'),
      filterPills: Array.from(document.querySelectorAll('.filter-pill')),
      historyCountLabel: document.getElementById('history-count-label'),
      historyProblemsList: document.getElementById('history-problems-list'),
      refreshHistoryBtn: document.getElementById('refresh-history-btn'),

      // Toast
      toast: document.getElementById('toast'),
    };
  }

  async init() {
    this.bindEvents();
    this.subscribeToStorageUpdates();
    await this.refreshStatus();
  }

  subscribeToStorageUpdates() {
    if (typeof chrome === 'undefined' || !chrome.storage?.onChanged) {
      return;
    }

    const watchedKeys = new Set([
      APP_CONFIG.STORAGE_KEYS.SYNC_STATE,
      APP_CONFIG.STORAGE_KEYS.STATS,
      APP_CONFIG.STORAGE_KEYS.SYNC_HISTORY,
      APP_CONFIG.STORAGE_KEYS.SOLUTION_INDEX,
      APP_CONFIG.STORAGE_KEYS.RETRY_QUEUE,
      APP_CONFIG.STORAGE_KEYS.LEETCODE_STATUS,
    ]);

    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') return;
      if (Object.keys(changes).some((key) => watchedKeys.has(key))) {
        this.refreshStatus();
      }
    });
  }

  bindEvents() {
    this.el.tabButtons.forEach((btn) => {
      btn.addEventListener('click', () => this.switchTab(btn.dataset.tab));
    });

    this.el.headerSettingsBtn.addEventListener('click', () => this.openOptionsPage());
    this.el.dashboardSettingsBtn.addEventListener('click', () => this.switchTab('github'));
    this.el.openFullOptionsBtn.addEventListener('click', () => this.openOptionsPage());
    this.el.viewAllHistoryBtn.addEventListener('click', () => this.switchTab('history'));

    this.el.connectGithubBtn.addEventListener('click', () => this.openOptionsPage());
    this.el.manualSyncBtn.addEventListener('click', () => this.handleManualSync());

    this.el.ghToggleConnBtn.addEventListener('click', () => this.handleGitHubToggleAction());
    this.el.githubSettingsForm.addEventListener('submit', (e) => this.handleSaveGitHubSettings(e));

    this.el.lcToggleConnBtn.addEventListener('click', () => {
      this.el.lcAutosyncToggle.checked = !this.el.lcAutosyncToggle.checked;
      this.handleSaveLeetCodeSettings(new Event('submit'));
    });

    this.el.leetcodeSettingsForm.addEventListener('submit', (e) => this.handleSaveLeetCodeSettings(e));

    // Dashboard Search & Language Filter
    this.el.dashboardSearchInput.addEventListener('input', (event) => {
      this.dashboardFilter.query = event.target.value;
      this.renderRecentDashboardProblems();
    });

    this.el.dashboardLangFilter.addEventListener('change', (event) => {
      this.dashboardFilter.language = event.target.value;
      this.renderRecentDashboardProblems();
    });

    // History Search, Language Filter & Status Filter
    this.el.historySearchInput.addEventListener('input', (event) => {
      this.historyFilter.query = event.target.value;
      this.renderHistory();
    });

    this.el.historyLangFilter.addEventListener('change', (event) => {
      this.historyFilter.language = event.target.value;
      this.renderHistory();
    });

    this.el.filterPills.forEach((pill) => {
      pill.addEventListener('click', () => {
        this.historyFilter.status = pill.dataset.filter;
        this.el.filterPills.forEach((node) => {
          node.classList.toggle('is-active', node === pill);
        });
        this.renderHistory();
      });
    });

    this.el.refreshHistoryBtn.addEventListener('click', () => this.refreshStatus());

    // Historical Synchronization Events
    this.el.histScanBtn.addEventListener('click', () => this.handleScanHistoricalTab());
    this.el.histImportBtn.addEventListener('click', () => this.el.histFileInput.click());
    this.el.histFileInput.addEventListener('change', (e) => this.handleImportFiles(e.target.files));
    this.el.histClearBtn.addEventListener('click', () => this.handleClearHistoricalQueue());
    this.el.histSelectAll.addEventListener('change', (e) => this.handleToggleSelectAllReady(e.target.checked));
    this.el.histCheckDupsBtn.addEventListener('click', () => this.handleCheckHistoricalDuplicates());
    this.el.histUploadSelectedBtn.addEventListener('click', () => this.handleUploadSelectedHistorical());

    // Historical Review Drawer Events
    this.el.reviewCloseBtn.addEventListener('click', () => this.closeReviewPanel());
    this.el.reviewAttachFileBtn.addEventListener('click', () => this.el.reviewFileInput.click());
    this.el.reviewFileInput.addEventListener('change', (e) => this.handleAttachReviewFile(e.target.files?.[0]));
    this.el.reviewNumberInput.addEventListener('input', () => this.updateReviewPathPreview());
    this.el.reviewTitleInput.addEventListener('input', () => this.updateReviewPathPreview());
    this.el.reviewLangSelect.addEventListener('change', () => this.updateReviewPathPreview());
    this.el.reviewSaveBtn.addEventListener('click', () => this.handleSaveReview());
    this.el.reviewUploadOneBtn.addEventListener('click', () => this.handleUploadFromReview());
  }

  openOptionsPage() {
    if (typeof chrome !== 'undefined' && chrome.runtime?.openOptionsPage) {
      chrome.runtime.openOptionsPage();
    } else {
      this.switchTab('github');
    }
  }

  switchTab(tabName) {
    if (!this.el.viewPanels[tabName]) {
      return;
    }
    this.activeTab = tabName;

    this.el.tabButtons.forEach((btn) => {
      const isSelected = btn.dataset.tab === tabName;
      btn.classList.toggle('is-active', isSelected);
      btn.setAttribute('aria-selected', String(isSelected));
    });

    Object.entries(this.el.viewPanels).forEach(([key, panel]) => {
      panel.hidden = key !== tabName;
      panel.classList.toggle('is-active', key === tabName);
    });
  }

  async refreshStatus() {
    try {
      this.statusData = await this.client.getStatus();
      this.renderAll();
    } catch (error) {
      this.showToast(error.message);
    }
  }

  async handleGitHubToggleAction() {
    if (!this.statusData?.hasToken) {
      this.openOptionsPage();
      return;
    }
    try {
      await this.client.disconnectGitHub();
      await this.refreshStatus();
      this.showToast('Disconnected GitHub token from local storage.');
    } catch (error) {
      this.showToast(error.message);
    }
  }

  async handleSaveGitHubSettings(event) {
    event.preventDefault();
    if (!this.statusData?.hasToken) {
      this.showToast('Add and validate your GitHub token in Full Options Page first.');
      this.openOptionsPage();
      return;
    }

    try {
      const currentSettings = this.statusData.settings;
      await this.client.validateAndSaveGitHub({
        repoOwner: this.el.ghOwnerInput.value,
        repoName: this.el.ghRepoInput.value,
        branch: this.el.ghBranchInput.value,
        basePath: this.el.ghPathInput.value,
        commitMessageTemplate: this.el.ghCommitInput.value,
        autoSync: currentSettings.autoSync,
        includeReadme: currentSettings.includeReadme,
      });
      await this.refreshStatus();
      this.showToast('Repository verified and saved.');
    } catch (error) {
      this.showToast(error.message);
    }
  }

  async handleSaveLeetCodeSettings(event) {
    event.preventDefault();

    try {
      await this.client.savePreferences({
        autoSync: this.el.lcAutosyncToggle.checked,
        includeReadme: this.el.lcReadmeToggle.checked,
        attachMetrics: this.el.lcMetricsToggle.checked,
        folderMode: this.el.lcFolderMode.value,
      });
      await this.refreshStatus();
      this.showToast('Sync preferences updated.');
    } catch (error) {
      this.showToast(error.message);
    }
  }

  setSyncButtonBusy(busy) {
    this.el.manualSyncBtn.disabled = busy;
    this.el.manualSyncIcon.classList.toggle('is-spinning', busy);
    this.el.manualSyncLabel.textContent = busy ? 'Syncing...' : 'Sync Now';
  }

  async handleManualSync() {
    if (!this.statusData?.isConfigured) {
      this.showToast('Connect your GitHub token & repository in Settings first.');
      this.openOptionsPage();
      return;
    }

    this.setSyncButtonBusy(true);
    try {
      const tabResult = await this.client.triggerActiveLeetCodeTabSync();

      if (tabResult.handledByTab) {
        if (tabResult.pendingPrompt) {
          this.showToast('Confirm your editor code in the LeetCode page overlay.');
        } else if (tabResult.data?.conflict) {
          this.showToast('Existing solution found — confirm overwrite below.');
        } else if (tabResult.data?.duplicate) {
          this.showToast('Unchanged solution is already synchronized.');
        } else {
          this.showToast(`Synced ${tabResult.data?.upload?.path || 'solution'}`);
        }
        await this.refreshStatus();
        return;
      }

      const sampleResult = await this.client.uploadSampleFile();
      await this.refreshStatus();
      if (sampleResult?.conflict) {
        this.showToast('Sample file already exists — confirm overwrite above.');
      } else {
        const verb = sampleResult.upload.action === 'updated' ? 'Updated' : 'Created';
        this.showToast(`Sample ${verb.toLowerCase()}: ${sampleResult.upload.path}`);
      }
    } catch (error) {
      await this.refreshStatus();
      this.showToast(error.message);
    } finally {
      this.setSyncButtonBusy(false);
    }
  }

  async handleResolveOverwrite(confirm) {
    try {
      const result = await this.client.resolveOverwrite(confirm);
      await this.refreshStatus();
      if (result?.cancelled) {
        this.showToast('Overwrite cancelled — existing GitHub file kept.');
      } else {
        this.showToast(`Updated ${result?.upload?.path || 'solution'}`);
      }
    } catch (error) {
      await this.refreshStatus();
      this.showToast(error.message);
    }
  }

  async handleRetryFailed(recordId, buttonEl) {
    if (buttonEl) {
      buttonEl.disabled = true;
      buttonEl.textContent = 'Retrying...';
    }

    try {
      const result = await this.client.retryFailedUpload(recordId);
      await this.refreshStatus();
      if (result?.conflict) {
        this.showToast('Existing solution found — confirm overwrite above.');
      } else if (result?.duplicate) {
        this.showToast('Identical solution is already in GitHub.');
      } else {
        this.showToast(`Retry succeeded: ${result?.upload?.path || 'synced'}`);
      }
    } catch (error) {
      await this.refreshStatus();
      this.showToast(error.message);
    } finally {
      if (buttonEl) {
        buttonEl.disabled = false;
        buttonEl.textContent = 'Retry';
      }
    }
  }

  showToast(message) {
    window.clearTimeout(this.toastTimer);
    this.el.toast.textContent = message;
    this.el.toast.hidden = false;

    this.toastTimer = window.setTimeout(() => {
      this.el.toast.hidden = true;
    }, 3000);
  }

  renderAll() {
    if (!this.statusData) {
      return;
    }
    this.syncLanguageDropdowns();
    this.renderDashboard();
    this.renderGitHubSettings();
    this.renderLeetCodeSettings();
    this.renderHistory();
  }

  syncLanguageDropdowns() {
    const languages = getDistinctLanguages(this.statusData?.history || []);
    this.populateLanguageSelect(this.el.dashboardLangFilter, languages, this.dashboardFilter.language);
    this.populateLanguageSelect(this.el.historyLangFilter, languages, this.historyFilter.language);
  }

  populateLanguageSelect(selectEl, languages, currentValue) {
    selectEl.replaceChildren();

    const allOption = document.createElement('option');
    allOption.value = 'all';
    allOption.textContent = 'All Languages';
    selectEl.appendChild(allOption);

    for (const lang of languages) {
      const opt = document.createElement('option');
      opt.value = lang.key;
      opt.textContent = lang.label;
      selectEl.appendChild(opt);
    }

    const stillValid =
      currentValue === 'all' || languages.some((lang) => lang.key === currentValue);
    selectEl.value = stillValid ? currentValue : 'all';
  }

  renderDashboard() {
    const { isConfigured, hasToken, username, settings, stats, leetcode, syncState } =
      this.statusData;

    // GitHub Status Card
    if (isConfigured) {
      this.setPill(this.el.githubConnPill, 'Connected', 'pill--success');
      this.el.githubConnDetail.textContent = `@${username || settings.repoOwner} / ${settings.repoName}`;
    } else if (hasToken) {
      this.setPill(this.el.githubConnPill, 'Repo Needed', 'pill--warning');
      this.el.githubConnDetail.textContent = `@${username || 'user'} • Select repository`;
    } else {
      this.setPill(this.el.githubConnPill, 'Disconnected', 'pill--danger');
      this.el.githubConnDetail.textContent = 'Provide fine-grained PAT';
    }

    // LeetCode Status Card
    if (!settings.autoSync) {
      this.setPill(this.el.leetcodeConnPill, 'Paused', 'pill--warning');
      this.el.leetcodeConnDetail.textContent = leetcode?.activeSlug
        ? `${leetcode.activeSlug} • Paused`
        : 'Auto-sync paused';
    } else if (leetcode?.activeSlug) {
      this.setPill(this.el.leetcodeConnPill, 'Connected', 'pill--success');
      this.el.leetcodeConnDetail.textContent = leetcode.activeTitle || leetcode.activeSlug;
    } else {
      this.setPill(this.el.leetcodeConnPill, 'Ready', 'pill--success');
      this.el.leetcodeConnDetail.textContent = 'Open leetcode.com/problems/*';
    }

    this.el.connectGithubLabel.textContent = isConfigured ? 'GitHub Config' : 'Connect GitHub';

    // Totals, Difficulty & Upload Counters
    this.el.totalSyncedCount.textContent = String(stats.totalSynced || 0);
    this.el.weeklyDelta.textContent = `branch: ${settings.branch || 'main'}`;
    this.el.easyCount.textContent = String(stats.easyCount || 0);
    this.el.mediumCount.textContent = String(stats.mediumCount || 0);
    this.el.hardCount.textContent = String(stats.hardCount || 0);
    this.el.successUploadsCount.textContent = String(stats.successfulUploads || 0);
    this.el.failedUploadsCount.textContent = String(stats.failedUploads || 0);

    // Synchronization Status + Progress + Last Result
    this.renderSyncStatus(isConfigured, stats, syncState);

    // Filtered Recent Synchronized Problems
    this.renderRecentDashboardProblems();

    // Historical Synchronization Section
    this.renderHistoricalSync();
  }

  renderRecentDashboardProblems() {
    const history = this.statusData?.history || [];
    const filtered = this.client.filterHistory(history, {
      query: this.dashboardFilter.query,
      language: this.dashboardFilter.language,
      status: 'all',
    });

    this.renderProblemList(this.el.recentProblemsList, filtered.slice(0, 5), {
      emptyText:
        history.length > 0
          ? 'No matching problems for your search/language filter.'
          : 'No synchronized problems yet. Solve a LeetCode problem or click "Sync Now".',
    });
  }

  /* ------------------------------------------------------------------------ */
  /* Historical Synchronization Handlers & Renderers                          */
  /* ------------------------------------------------------------------------ */

  setHistoricalFeedback(message, tone = 'neutral') {
    if (!message) {
      this.el.histFeedback.hidden = true;
      this.el.histFeedback.textContent = '';
      return;
    }
    this.el.histFeedback.hidden = false;
    this.el.histFeedback.className = 'hist-feedback';
    if (tone === 'success') {
      this.el.histFeedback.classList.add('hist-feedback--success');
    } else if (tone === 'error') {
      this.el.histFeedback.classList.add('hist-feedback--error');
    }
    this.el.histFeedback.textContent = message;
  }

  async persistHistoricalQueue(nextQueue) {
    const saved = await saveHistoricalQueue(nextQueue);
    if (this.statusData) {
      this.statusData.historicalQueue = saved;
    }
    this.renderHistoricalSync();
  }

  async handleScanHistoricalTab() {
    this.el.histScanBtn.disabled = true;
    this.setHistoricalFeedback('Scanning open LeetCode tab for visible Accepted submissions...');

    try {
      const result = await this.client.scanActiveLeetCodeHistorical();
      const scanned = result?.items || [];

      if (!scanned.length) {
        this.setHistoricalFeedback(
          'No visible Accepted submissions found on this tab. Open your LeetCode Submissions page (leetcode.com/submissions/) or import local solution files.',
          'neutral'
        );
        return;
      }

      const existing = [...(this.statusData?.historicalQueue || [])];
      const byKey = new Map(existing.map((item) => [item.localId, item]));

      let addedCount = 0;
      let enrichedCount = 0;

      for (const item of scanned) {
        const prev = byKey.get(item.localId);
        if (!prev) {
          byKey.set(item.localId, {
            ...item,
            selected: Boolean(item.code && item.code.trim()),
          });
          addedCount += 1;
        } else if (!prev.code && item.code) {
          byKey.set(item.localId, {
            ...prev,
            code: item.code,
            submissionDate: item.submissionDate || prev.submissionDate,
            selected: true,
          });
          enrichedCount += 1;
        }
      }

      await this.persistHistoricalQueue(Array.from(byKey.values()));

      const missingCodeCount = scanned.filter((item) => !item.code?.trim()).length;
      const note =
        missingCodeCount > 0
          ? ` ${missingCodeCount} item(s) came from a submissions list without source code — click "Review" to attach a file or open the submission detail page and scan again.`
          : '';
      this.setHistoricalFeedback(
        `Scanned ${scanned.length} Accepted submission(s) (${addedCount} added, ${enrichedCount} updated).${note}`,
        'success'
      );
    } catch (error) {
      this.setHistoricalFeedback(error.message, 'error');
    } finally {
      this.el.histScanBtn.disabled = false;
    }
  }

  async handleImportFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;

    try {
      const existing = [...(this.statusData?.historicalQueue || [])];
      const imported = [];

      for (const file of files) {
        const code = await file.text();
        const meta = parseSolutionFilename(file.name);
        const dateStr = file.lastModified
          ? new Date(file.lastModified).toLocaleDateString()
          : 'Local import';

        imported.push({
          localId: `imp_${meta.slug}_${meta.language}_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
          id: meta.id,
          problemNumber: meta.problemNumber,
          slug: meta.slug,
          title: meta.title,
          difficulty: 'Unknown',
          url: `https://leetcode.com/problems/${meta.slug}/`,
          language: meta.language,
          languageLabel: meta.languageLabel,
          submissionDate: dateStr,
          submissionId: null,
          submissionUrl: '',
          code,
          sourceType: 'manual-import',
          duplicateStatus: 'unchecked',
          selected: Boolean(code.trim()),
        });
      }

      await this.persistHistoricalQueue([...imported, ...existing]);
      this.setHistoricalFeedback(
        `Imported ${imported.length} solution file(s). Click "Review" to verify titles or "Check Duplicates" before uploading.`,
        'success'
      );
    } catch (error) {
      this.setHistoricalFeedback(`File import failed: ${error.message}`, 'error');
    } finally {
      this.el.histFileInput.value = '';
    }
  }

  async handleClearHistoricalQueue() {
    this.closeReviewPanel();
    await this.persistHistoricalQueue([]);
    this.setHistoricalFeedback('');
  }

  async handleToggleSelectAllReady(checked) {
    const queue = (this.statusData?.historicalQueue || []).map((item) => ({
      ...item,
      selected: item.code?.trim() ? checked : false,
    }));
    await this.persistHistoricalQueue(queue);
  }

  async handleCheckHistoricalDuplicates() {
    const queue = this.statusData?.historicalQueue || [];
    if (!queue.length) return;

    this.el.histCheckDupsBtn.disabled = true;
    this.setHistoricalFeedback('Checking local index and GitHub repository for duplicates...');

    try {
      const data = await this.client.checkHistoricalDuplicates(queue);
      const resultMap = new Map((data?.results || []).map((r) => [r.localId, r]));

      let dupCount = 0;
      let conflictCount = 0;
      let newCount = 0;

      const updated = queue.map((item) => {
        const res = resultMap.get(item.localId);
        if (!res) return item;

        if (res.duplicateStatus === 'duplicate') dupCount += 1;
        else if (res.duplicateStatus === 'conflict') conflictCount += 1;
        else if (res.duplicateStatus === 'new') newCount += 1;

        return {
          ...item,
          duplicateStatus: res.duplicateStatus,
          existingFileUrl: res.existingFileUrl || '',
          // Automatically uncheck unchanged duplicates to prevent redundant uploads
          selected: res.duplicateStatus === 'duplicate' ? false : item.selected,
        };
      });

      await this.persistHistoricalQueue(updated);
      this.setHistoricalFeedback(
        `Duplicate check complete: ${newCount} new, ${dupCount} unchanged duplicate(s), ${conflictCount} existing file conflict(s).`,
        'success'
      );
    } catch (error) {
      this.setHistoricalFeedback(error.message, 'error');
    } finally {
      this.el.histCheckDupsBtn.disabled = false;
    }
  }

  async handleUploadSelectedHistorical() {
    const queue = this.statusData?.historicalQueue || [];
    const selected = queue.filter((item) => item.selected && item.code?.trim());
    if (!selected.length) {
      this.setHistoricalFeedback('Select at least one solution with source code to upload.', 'error');
      return;
    }

    await this.runBatchUpload(selected);
  }

  async runBatchUpload(itemsToUpload, allowOverwrite = false) {
    if (!this.statusData?.isConfigured) {
      this.setHistoricalFeedback('Configure your GitHub token and repository in Settings first.', 'error');
      this.openOptionsPage();
      return;
    }

    this.isBatchUploading = true;
    this.el.histUploadSelectedBtn.disabled = true;
    this.el.histProgressWrap.hidden = false;
    this.el.histProgressFill.style.width = '25%';
    this.setHistoricalFeedback(`Uploading ${itemsToUpload.length} selected solution(s)...`);

    try {
      const data = await this.client.uploadHistoricalBatch(itemsToUpload, allowOverwrite);
      const outcomeMap = new Map((data?.results || []).map((r) => [r.localId, r]));

      const updatedQueue = (this.statusData?.historicalQueue || []).map((item) => {
        const res = outcomeMap.get(item.localId);
        if (!res) return item;
        return {
          ...item,
          duplicateStatus: res.duplicateStatus || item.duplicateStatus,
          existingFileUrl: res.existingFileUrl || item.existingFileUrl,
          selected: res.outcome === 'uploaded' || res.outcome === 'duplicate' ? false : item.selected,
        };
      });

      await this.persistHistoricalQueue(updatedQueue);
      await this.refreshStatus();

      this.el.histProgressFill.style.width = '100%';
      const summary = data?.summary;
      const hasFailures = (summary?.failedCount || 0) > 0;
      this.setHistoricalFeedback(
        summary?.message || 'Historical upload completed.',
        hasFailures ? 'error' : 'success'
      );
    } catch (error) {
      this.setHistoricalFeedback(`Historical upload failed: ${error.message}`, 'error');
    } finally {
      this.isBatchUploading = false;
      window.setTimeout(() => {
        this.el.histProgressWrap.hidden = true;
        this.el.histProgressFill.style.width = '0%';
      }, 600);
      this.renderHistoricalSync();
    }
  }

  openReviewPanel(localId) {
    const item = (this.statusData?.historicalQueue || []).find((entry) => entry.localId === localId);
    if (!item) return;

    this.reviewingLocalId = localId;
    this.el.histReviewPanel.hidden = false;
    this.el.reviewNumberInput.value = item.problemNumber || item.id || '';
    this.el.reviewTitleInput.value = item.title || '';

    const targetLang = item.language || 'python3';
    const hasLangOption = Array.from(this.el.reviewLangSelect.options).some(
      (opt) => opt.value === targetLang
    );
    if (!hasLangOption) {
      const customOpt = document.createElement('option');
      customOpt.value = targetLang;
      customOpt.textContent = item.languageLabel || targetLang;
      this.el.reviewLangSelect.appendChild(customOpt);
    }
    this.el.reviewLangSelect.value = targetLang;

    this.el.reviewCodeInput.value = item.code || '';
    this.el.reviewDateLabel.textContent = item.submissionDate
      ? `Submitted: ${item.submissionDate}`
      : 'Date unavailable';

    const dupLabels = {
      unchecked: 'Unchecked',
      new: 'New Solution',
      duplicate: 'Duplicate (Unchanged)',
      conflict: 'Exists in GitHub (Different)',
    };
    this.el.reviewDupBadge.textContent = dupLabels[item.duplicateStatus] || 'Unchecked';
    this.el.reviewDupBadge.className = `tag tag--${item.duplicateStatus === 'unchecked' ? 'lang' : item.duplicateStatus}`;

    const isConflict = item.duplicateStatus === 'conflict';
    this.el.reviewOverwriteRow.hidden = !isConflict;
    this.el.reviewOverwriteCheck.checked = false;

    this.updateReviewPathPreview();
  }

  closeReviewPanel() {
    this.reviewingLocalId = '';
    this.el.histReviewPanel.hidden = true;
  }

  updateReviewPathPreview() {
    const basePath = this.statusData?.settings?.basePath || 'LeetCode-Solutions';
    const folderMode = this.statusData?.settings?.folderMode || 'number-slug';
    const title = this.el.reviewTitleInput.value.trim() || 'untitled-problem';
    const id = this.el.reviewNumberInput.value.trim();
    const language = this.el.reviewLangSelect.value;
    const preview = formatSolutionPath(
      basePath,
      {
        id,
        slug: sanitizePathSegment(title),
        title,
        language,
      },
      folderMode
    );
    this.el.reviewPathPreview.textContent = `Target path: ${preview}`;
  }

  async handleAttachReviewFile(file) {
    if (!file) return;
    try {
      const code = await file.text();
      this.el.reviewCodeInput.value = code;
      const meta = parseSolutionFilename(file.name);
      if (!this.el.reviewNumberInput.value.trim() && meta.problemNumber) {
        this.el.reviewNumberInput.value = meta.problemNumber;
      }
      if (!this.el.reviewTitleInput.value.trim() && meta.title) {
        this.el.reviewTitleInput.value = meta.title;
      }
      if (meta.language) {
        this.el.reviewLangSelect.value = meta.language;
      }
      this.updateReviewPathPreview();
      this.showToast(`Loaded "${file.name}" into review editor.`);
    } catch (error) {
      this.setHistoricalFeedback(`Failed to read file: ${error.message}`, 'error');
    } finally {
      this.el.reviewFileInput.value = '';
    }
  }

  buildUpdatedReviewItem(existingItem) {
    const rawNum = this.el.reviewNumberInput.value.trim();
    const cleanTitle = this.el.reviewTitleInput.value.trim() || existingItem.title;
    const langOption = this.el.reviewLangSelect.selectedOptions?.[0];
    const code = this.el.reviewCodeInput.value;

    const titleChanged = cleanTitle !== existingItem.title;
    const resolvedSlug =
      existingItem.slug && !titleChanged
        ? existingItem.slug
        : sanitizePathSegment(cleanTitle) || existingItem.slug;

    return {
      ...existingItem,
      id: rawNum ? String(Number(rawNum.replace(/\D/g, '')) || rawNum) : existingItem.id,
      problemNumber: rawNum ? formatProblemNumber(rawNum) : '',
      slug: resolvedSlug,
      title: cleanTitle,
      language: this.el.reviewLangSelect.value,
      languageLabel: langOption?.textContent || this.el.reviewLangSelect.value,
      code,
      selected: Boolean(code.trim()),
    };
  }

  async handleSaveReview() {
    if (!this.reviewingLocalId) return;
    const queue = this.statusData?.historicalQueue || [];
    const updated = queue.map((item) =>
      item.localId === this.reviewingLocalId ? this.buildUpdatedReviewItem(item) : item
    );
    await this.persistHistoricalQueue(updated);
    this.showToast('Solution review changes saved.');
  }

  async handleUploadFromReview() {
    if (!this.reviewingLocalId) return;
    const queue = this.statusData?.historicalQueue || [];
    const target = queue.find((item) => item.localId === this.reviewingLocalId);
    if (!target) return;

    const updatedItem = this.buildUpdatedReviewItem(target);
    if (!updatedItem.code.trim()) {
      this.setHistoricalFeedback('Add or import source code before uploading.', 'error');
      return;
    }

    const updatedQueue = queue.map((item) =>
      item.localId === this.reviewingLocalId ? updatedItem : item
    );
    await this.persistHistoricalQueue(updatedQueue);

    const allowOverwrite = Boolean(this.el.reviewOverwriteCheck.checked);
    await this.runBatchUpload([{ ...updatedItem, allowOverwrite }], allowOverwrite);

    const refreshed = (this.statusData?.historicalQueue || []).find(
      (item) => item.localId === this.reviewingLocalId
    );
    if (refreshed) {
      this.openReviewPanel(refreshed.localId);
    }
  }

  renderHistoricalSync() {
    const queue = this.statusData?.historicalQueue || [];
    const readyItems = queue.filter((item) => Boolean(item.code && item.code.trim()));
    const selectedReady = readyItems.filter((item) => item.selected);

    this.el.histQueueCount.textContent = `${queue.length} staged`;
    this.el.histCheckDupsBtn.disabled = queue.length === 0 || this.isBatchUploading;
    this.el.histUploadSelectedBtn.disabled = selectedReady.length === 0 || this.isBatchUploading;
    this.el.histUploadSelectedBtn.textContent = `Upload Selected (${selectedReady.length})`;
    this.el.histSelectAll.checked =
      readyItems.length > 0 && selectedReady.length === readyItems.length;

    const container = this.el.historicalSyncList;
    container.replaceChildren();

    if (!queue.length) {
      const empty = document.createElement('li');
      empty.className = 'empty-state';
      empty.textContent =
        'No historical solutions staged yet. Scan an open LeetCode Submissions page or import local solution files.';
      container.appendChild(empty);
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const item of queue) {
      const li = document.createElement('li');
      li.className = 'problem-item';

      const left = document.createElement('div');
      left.className = 'hist-item-left';

      const checkbox = document.createElement('input');
      checkbox.className = 'hist-checkbox';
      checkbox.type = 'checkbox';
      checkbox.checked = Boolean(item.selected && item.code?.trim());
      checkbox.disabled = !item.code?.trim();
      checkbox.title = item.code?.trim()
        ? 'Select for upload'
        : 'Source code missing — click Review to load file or paste code';
      checkbox.addEventListener('change', async () => {
        const nextQueue = queue.map((entry) =>
          entry.localId === item.localId ? { ...entry, selected: checkbox.checked } : entry
        );
        await this.persistHistoricalQueue(nextQueue);
      });

      const main = document.createElement('div');
      main.className = 'problem-main';

      const numPrefix = item.problemNumber ? `${item.problemNumber}. ` : '';
      const title = document.createElement('span');
      title.className = 'problem-title';
      title.textContent = `${numPrefix}${item.title}`;

      const meta = document.createElement('div');
      meta.className = 'problem-meta';

      const langTag = document.createElement('span');
      langTag.className = 'tag tag--lang';
      langTag.textContent = item.languageLabel || item.language || 'Unknown';
      meta.appendChild(langTag);

      if (item.submissionDate) {
        const dateSpan = document.createElement('span');
        dateSpan.className = 'problem-time';
        dateSpan.textContent = item.submissionDate;
        meta.appendChild(dateSpan);
      }

      const statusBadge = document.createElement('span');
      if (!item.code?.trim()) {
        statusBadge.className = 'tag tag--missing';
        statusBadge.textContent = 'Code Missing';
      } else if (item.duplicateStatus === 'duplicate') {
        statusBadge.className = 'tag tag--duplicate';
        statusBadge.textContent = 'Duplicate';
      } else if (item.duplicateStatus === 'conflict') {
        statusBadge.className = 'tag tag--conflict';
        statusBadge.textContent = 'Exists (Ask)';
      } else if (item.duplicateStatus === 'new') {
        statusBadge.className = 'tag tag--new';
        statusBadge.textContent = 'New';
      } else {
        statusBadge.className = 'tag tag--new';
        statusBadge.textContent = 'Ready';
      }
      meta.appendChild(statusBadge);

      main.append(title, meta);
      left.append(checkbox, main);

      const side = document.createElement('div');
      side.className = 'problem-side';

      const actions = document.createElement('div');
      actions.className = 'problem-actions';

      const reviewBtn = document.createElement('button');
      reviewBtn.className = 'mini-btn';
      reviewBtn.type = 'button';
      reviewBtn.textContent = item.code?.trim() ? 'Review' : 'Import/Review';
      reviewBtn.addEventListener('click', () => this.openReviewPanel(item.localId));
      actions.appendChild(reviewBtn);

      if (item.submissionUrl && !item.code?.trim()) {
        const openLink = document.createElement('a');
        openLink.className = 'commit-link';
        openLink.href = item.submissionUrl;
        openLink.target = '_blank';
        openLink.rel = 'noopener noreferrer';
        openLink.textContent = 'Open';
        openLink.title = 'Open submission detail page on LeetCode to capture code';
        actions.appendChild(openLink);
      }

      if (item.code?.trim() && item.duplicateStatus !== 'duplicate') {
        const uploadOneBtn = document.createElement('button');
        uploadOneBtn.className = 'mini-btn';
        uploadOneBtn.type = 'button';
        uploadOneBtn.textContent = item.duplicateStatus === 'conflict' ? 'Update' : 'Upload';
        uploadOneBtn.addEventListener('click', () => {
          if (item.duplicateStatus === 'conflict') {
            this.openReviewPanel(item.localId);
          } else {
            this.runBatchUpload([item]);
          }
        });
        actions.appendChild(uploadOneBtn);
      }

      side.appendChild(actions);
      li.append(left, side);
      fragment.appendChild(li);
    }

    container.appendChild(fragment);
  }

  renderSyncStatus(isConfigured, stats, syncState = {}) {
    const state = syncState.state || 'idle';
    const isBusy = state === 'checking' || state === 'uploading';

    if (!isConfigured) {
      this.el.syncDot.className = 'status-dot status-dot--paused';
      this.el.syncStatusText.textContent = 'Setup required';
    } else if (isBusy) {
      this.el.syncDot.className = 'status-dot status-dot--syncing';
      this.el.syncStatusText.textContent = state === 'checking' ? 'Checking repo...' : 'Uploading...';
    } else if (state === 'error' || state === 'conflict') {
      this.el.syncDot.className = 'status-dot status-dot--paused';
      this.el.syncStatusText.textContent =
        state === 'conflict' ? 'Overwrite needed' : 'Sync failed';
    } else {
      this.el.syncDot.className = 'status-dot status-dot--ready';
      this.el.syncStatusText.textContent = state === 'success' ? 'Synced' : 'Ready';
    }

    this.el.lastSyncTime.textContent = formatRelativeTime(syncState.updatedAt || stats.lastSyncedAt);

    if (isBusy) {
      this.el.syncProgressWrap.hidden = false;
      this.el.syncProgressFill.style.width = `${syncState.progress || 50}%`;
    } else {
      this.el.syncProgressWrap.hidden = true;
      this.el.syncProgressFill.style.width = '0%';
    }

    this.el.syncResultActions.replaceChildren();
    if (!syncState.message || state === 'idle') {
      this.el.syncResultBanner.hidden = true;
      return;
    }

    this.el.syncResultBanner.hidden = false;
    this.el.syncResultBanner.className = 'sync-result-banner';
    if (state === 'success') {
      this.el.syncResultBanner.classList.add('sync-result-banner--success');
    } else if (state === 'error') {
      this.el.syncResultBanner.classList.add('sync-result-banner--error');
    } else if (state === 'conflict') {
      this.el.syncResultBanner.classList.add('sync-result-banner--conflict');
    }

    this.el.syncResultText.textContent = syncState.message;

    const targetUrl = syncState.commitUrl || syncState.fileUrl;
    if (targetUrl) {
      const link = document.createElement('a');
      link.className = 'sync-result-link';
      link.href = targetUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = syncState.commitSha
        ? `Commit ${syncState.commitSha.slice(0, 7)} →`
        : 'View file →';
      this.el.syncResultActions.appendChild(link);
    }

    if (state === 'conflict') {
      const keepBtn = document.createElement('button');
      keepBtn.className = 'btn btn--secondary btn--sm';
      keepBtn.type = 'button';
      keepBtn.textContent = 'Keep Existing';
      keepBtn.addEventListener('click', () => this.handleResolveOverwrite(false));

      const overwriteBtn = document.createElement('button');
      overwriteBtn.className = 'btn btn--outline-purple btn--sm';
      overwriteBtn.type = 'button';
      overwriteBtn.textContent = 'Overwrite';
      overwriteBtn.addEventListener('click', () => this.handleResolveOverwrite(true));

      this.el.syncResultActions.append(keepBtn, overwriteBtn);
    }
  }

  renderGitHubSettings() {
    const { isConfigured, hasToken, username, settings } = this.statusData;
    this.el.ghSettingsAccount.textContent = hasToken
      ? `@${username || settings.repoOwner}`
      : 'Not Connected';

    if (isConfigured) {
      this.el.ghSettingsStatusText.textContent = `Single repo: ${settings.repoOwner}/${settings.repoName} (${settings.branch})`;
    } else if (hasToken) {
      this.el.ghSettingsStatusText.textContent = 'Token saved — enter repository below or open Full Options';
    } else {
      this.el.ghSettingsStatusText.textContent = 'Open Full Options Page to enter & validate your token';
    }

    this.el.ghToggleConnBtn.textContent = hasToken ? 'Disconnect' : 'Add Token';

    this.el.ghOwnerInput.value = settings.repoOwner || '';
    this.el.ghRepoInput.value = settings.repoName || '';
    this.el.ghBranchInput.value = settings.branch || 'main';
    this.el.ghPathInput.value = settings.basePath || '';
    this.el.ghCommitInput.value = settings.commitMessageTemplate || '';
  }

  renderLeetCodeSettings() {
    const { settings, leetcode } = this.statusData;
    this.el.lcSettingsAccount.textContent = leetcode?.activeTitle || 'LeetCode Observer';
    this.el.lcSettingsStatusText.textContent = settings.autoSync
      ? 'leetcode.com/problems/* auto-sync active'
      : 'Auto-sync paused (manual upload only)';
    this.el.lcToggleConnBtn.textContent = settings.autoSync ? 'Pause Auto-Sync' : 'Resume Auto-Sync';

    this.el.lcAutosyncToggle.checked = Boolean(settings.autoSync);
    this.el.lcReadmeToggle.checked = Boolean(settings.includeReadme);
    this.el.lcMetricsToggle.checked = settings.attachMetrics !== false;
    this.el.lcFolderMode.value = settings.folderMode || 'number-slug';
  }

  renderHistory() {
    const history = this.statusData?.history || [];
    const items = this.client.filterHistory(history, this.historyFilter);
    const noun = items.length === 1 ? 'record' : 'records';
    this.el.historyCountLabel.textContent = `Showing ${items.length} ${noun}`;

    this.renderProblemList(this.el.historyProblemsList, items, {
      emptyText: 'No synchronization records match your filters.',
    });
  }

  setPill(element, text, variantClass) {
    element.textContent = text;
    element.className = `pill ${variantClass}`;
  }

  renderProblemList(container, items, { emptyText }) {
    container.replaceChildren();

    if (!items.length) {
      const empty = document.createElement('li');
      empty.className = 'empty-state';
      empty.textContent = emptyText;
      container.appendChild(empty);
      return;
    }

    const retryableSet = new Set(this.statusData?.retryableIds || []);
    const fragment = document.createDocumentFragment();

    for (const item of items) {
      const li = document.createElement('li');
      li.className = 'problem-item';

      const main = document.createElement('div');
      main.className = 'problem-main';

      const problemNumber = item.problemNumber ? `${item.problemNumber}. ` : '';
      const problemTitle = item.problemTitle || item.title || 'Untitled Problem';

      const title = document.createElement('span');
      title.className = 'problem-title';
      title.textContent = `${problemNumber}${problemTitle}`;

      const meta = document.createElement('div');
      meta.className = 'problem-meta';

      const difficulty = item.difficulty || 'Unknown';
      if (difficulty !== 'Unknown') {
        const diffTag = document.createElement('span');
        diffTag.className = `tag tag--${difficulty.toLowerCase()}`;
        diffTag.textContent = difficulty;
        meta.appendChild(diffTag);
      }

      const langTag = document.createElement('span');
      langTag.className = 'tag tag--lang';
      langTag.textContent = item.languageLabel || item.language || 'Unknown';
      meta.appendChild(langTag);

      if (item.commitUrl) {
        const commitLink = document.createElement('a');
        commitLink.className = 'commit-link';
        commitLink.href = item.commitUrl;
        commitLink.target = '_blank';
        commitLink.rel = 'noopener noreferrer';
        commitLink.textContent = item.commitSha ? item.commitSha.slice(0, 7) : 'Commit';
        meta.appendChild(commitLink);
      }

      main.append(title, meta);

      if (item.filePath) {
        const pathEl = document.createElement('span');
        pathEl.className = 'problem-path';
        pathEl.textContent = item.filePath;
        pathEl.title = item.filePath;
        main.appendChild(pathEl);
      }

      if (item.status === 'failed' && item.errorMessage) {
        const errEl = document.createElement('p');
        errEl.className = 'problem-error';
        errEl.textContent = item.errorMessage;
        main.appendChild(errEl);
      }

      const side = document.createElement('div');
      side.className = 'problem-side';

      const time = document.createElement('span');
      time.className = 'problem-time';
      time.textContent = formatAbsoluteDateTime(item.syncedAt || item.timestamp) || formatRelativeTime(item.syncedAt || item.timestamp);

      const isFailed = item.status === 'failed';
      const state = document.createElement('span');
      state.className = `problem-state ${isFailed ? 'problem-state--failed' : ''}`;
      state.textContent = isFailed
        ? 'Failed'
        : item.action === 'updated'
          ? 'Updated'
          : 'Synced';

      side.append(time, state);

      if (isFailed && item.recordId && retryableSet.has(item.recordId)) {
        const retryBtn = document.createElement('button');
        retryBtn.className = 'mini-btn';
        retryBtn.type = 'button';
        retryBtn.textContent = 'Retry';
        retryBtn.addEventListener('click', () => this.handleRetryFailed(item.recordId, retryBtn));
        side.appendChild(retryBtn);
      }

      li.append(main, side);
      fragment.appendChild(li);
    }

    container.appendChild(fragment);
  }
}

/* ========================================================================== */
/* Bootstrap                                                                  */
/* ========================================================================== */

document.addEventListener('DOMContentLoaded', () => {
  const client = createExtensionClient();
  const ui = new CodeSyncPopupUI(client);
  ui.init();
});
