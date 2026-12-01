/**
 * content.js
 * LeetCode problem page detector running in the isolated MV3 content script world.
 *
 * Workflow:
 * 1. Observes `https://leetcode.com/problems/*` (excluding community solutions/discuss).
 * 2. Detects problem ID, title, canonical URL, difficulty, and selected language.
 * 3. Detects the user's own "Accepted" verdict (never uploads non-accepted submissions).
 * 4. Captures submitted source code from the user's submission panel or editor,
 *    or prompts the user to confirm/capture editor code when unavailable.
 * 5. Sends Accepted payload to background.js, displays upload progress, handles
 *    overwrite confirmations (never overwrites silently), and provides a manual upload button.
 */

(() => {
  'use strict';

  const MESSAGE_TYPES = Object.freeze({
    LEETCODE_PAGE_ACTIVE: 'CODESYNC_LEETCODE_PAGE_ACTIVE',
    TRIGGER_MANUAL_SYNC: 'CODESYNC_TRIGGER_MANUAL_SYNC',
    SCAN_HISTORICAL_SUBMISSIONS: 'CODESYNC_SCAN_HISTORICAL_SUBMISSIONS',
    RESOLVE_OVERWRITE: 'CODESYNC_RESOLVE_OVERWRITE',
    SUBMISSION_ACCEPTED: 'CODESYNC_SUBMISSION_ACCEPTED',
  });

  const SESSION_SYNC_KEY = 'codesync_processed_submissions_v1';
  const OBSERVER_DEBOUNCE_MS = 350;

  const KNOWN_LANGUAGES = [
    { match: /^python\s*3$/i, key: 'python3', label: 'Python 3' },
    { match: /^python$/i, key: 'python', label: 'Python' },
    { match: /^javascript$/i, key: 'javascript', label: 'JavaScript' },
    { match: /^typescript$/i, key: 'typescript', label: 'TypeScript' },
    { match: /^c\+\+$/i, key: 'cpp', label: 'C++' },
    { match: /^java$/i, key: 'java', label: 'Java' },
    { match: /^c$/i, key: 'c', label: 'C' },
    { match: /^c#$/i, key: 'csharp', label: 'C#' },
    { match: /^go(lang)?$/i, key: 'go', label: 'Go' },
    { match: /^rust$/i, key: 'rust', label: 'Rust' },
    { match: /^kotlin$/i, key: 'kotlin', label: 'Kotlin' },
    { match: /^swift$/i, key: 'swift', label: 'Swift' },
    { match: /^ruby$/i, key: 'ruby', label: 'Ruby' },
    { match: /^scala$/i, key: 'scala', label: 'Scala' },
    { match: /^php$/i, key: 'php', label: 'PHP' },
    { match: /^dart$/i, key: 'dart', label: 'Dart' },
    { match: /^mysql$/i, key: 'mysql', label: 'MySQL' },
    { match: /^postgresql$/i, key: 'postgresql', label: 'PostgreSQL' },
    { match: /^ms\s*sql\s*server$/i, key: 'mssql', label: 'MS SQL Server' },
    { match: /^oracle$/i, key: 'oraclesql', label: 'Oracle' },
    { match: /^sql$/i, key: 'mysql', label: 'SQL' },
    { match: /^pandas$/i, key: 'pandas', label: 'Pandas' },
  ];

  const processedSignatures = new Set(loadSessionSignatures());
  let lastReportedRoute = '';
  let debounceTimer = null;
  let activePromptSignature = '';

  /* ------------------------------------------------------------------------ */
  /* Session Deduplication Helpers                                            */
  /* ------------------------------------------------------------------------ */

  function loadSessionSignatures() {
    try {
      const raw = window.sessionStorage.getItem(SESSION_SYNC_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function rememberSignature(signature) {
    if (!signature) return;
    processedSignatures.add(signature);
    try {
      const recent = Array.from(processedSignatures).slice(-50);
      window.sessionStorage.setItem(SESSION_SYNC_KEY, JSON.stringify(recent));
    } catch {
      // Ignore storage availability errors cleanly.
    }
  }

  function hashString(input = '') {
    let hash = 2166136261;
    for (let i = 0; i < input.length; i += 1) {
      hash ^= input.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16);
  }

  /* ------------------------------------------------------------------------ */
  /* Route & Problem Metadata Extraction                                      */
  /* ------------------------------------------------------------------------ */

  function getRouteContext() {
    const pathname = window.location.pathname || '';
    const match = pathname.match(/^\/problems\/([^/]+)(?:\/([^/]+))?(?:\/([^/]+))?/);
    if (!match) {
      return { valid: false, slug: '', section: '', submissionId: '' };
    }

    const slug = match[1];
    const section = (match[2] || '').toLowerCase();
    const subParam = match[3] || '';

    if (section === 'solutions' || section === 'discuss' || section === 'editorial') {
      return { valid: false, slug, section, submissionId: '' };
    }

    const isSubmissionsList = section === 'submissions' && !/^\d+$/.test(subParam);
    const submissionId = section === 'submissions' && /^\d+$/.test(subParam) ? subParam : '';

    return {
      valid: !isSubmissionsList,
      slug,
      section,
      submissionId,
    };
  }

  function extractProblemMetadata(slug) {
    const url = `https://leetcode.com/problems/${slug}/`;
    let rawTitle = '';

    const titleLinks = Array.from(document.querySelectorAll(`a[href*="/problems/${slug}"]`));
    for (const anchor of titleLinks) {
      const text = anchor.textContent?.trim() || '';
      if (/^\d+\.\s+.+/.test(text)) {
        rawTitle = text;
        break;
      }
      if (!rawTitle && text && text.length < 140 && !/^(description|submissions|solutions)$/i.test(text)) {
        rawTitle = text;
      }
    }

    if (!rawTitle) {
      const fallbackEl =
        document.querySelector('[data-cy="question-title"]') ||
        document.querySelector('div[class*="text-title"]');
      rawTitle = fallbackEl?.textContent?.trim() || '';
    }

    if (!rawTitle) {
      rawTitle = document.title.replace(/\s*-\s*LeetCode.*$/i, '').trim();
    }

    const numberedMatch = rawTitle.match(/^(\d+)\.\s*(.+)$/);
    const id = numberedMatch ? numberedMatch[1] : '';
    const title = numberedMatch ? numberedMatch[2].trim() : rawTitle || slug;

    return { id, slug, title, url, difficulty: detectDifficulty() };
  }

  function detectDifficulty() {
    const explicit =
      document.querySelector('[class*="text-difficulty-easy"]') ||
      document.querySelector('[class*="text-difficulty-medium"]') ||
      document.querySelector('[class*="text-difficulty-hard"]');

    if (explicit) {
      const txt = explicit.textContent?.trim();
      if (/^(Easy|Medium|Hard)$/i.test(txt || '')) {
        return txt.charAt(0).toUpperCase() + txt.slice(1).toLowerCase();
      }
    }

    const badges = document.querySelectorAll('div[class*="rounded-full"], span[class*="rounded"]');
    for (const badge of badges) {
      const text = badge.textContent?.trim();
      if (text === 'Easy' || text === 'Medium' || text === 'Hard') {
        return text;
      }
    }

    return 'Unknown';
  }

  /* ------------------------------------------------------------------------ */
  /* Language Detection                                                       */
  /* ------------------------------------------------------------------------ */

  function normalizeLanguage(rawText = '') {
    const cleaned = String(rawText).trim();
    if (!cleaned) return null;

    for (const entry of KNOWN_LANGUAGES) {
      if (entry.match.test(cleaned)) {
        return { key: entry.key, label: entry.label };
      }
    }
    return null;
  }

  function detectSelectedLanguage(submissionContainer = null) {
    if (submissionContainer) {
      const candidates = submissionContainer.querySelectorAll('span, div, button');
      for (const node of candidates) {
        if (node.children.length > 0) continue;
        const matched = normalizeLanguage(node.textContent);
        if (matched) return matched;
      }

      const codeEl = submissionContainer.querySelector('code[class*="language-"]');
      if (codeEl) {
        const classMatch = codeEl.className.match(/language-([a-z0-9+#]+)/i);
        if (classMatch) {
          const matched = normalizeLanguage(classMatch[1]);
          if (matched) return matched;
        }
      }
    }

    const selectorCandidates = document.querySelectorAll(
      '[data-cy="lang-select"], button[id*="headlessui-listbox-button"], #editor button, [class*="editor"] button'
    );
    for (const btn of selectorCandidates) {
      const matched = normalizeLanguage(btn.textContent?.trim());
      if (matched) return matched;
    }

    return { key: 'txt', label: 'Unknown' };
  }

  /* ------------------------------------------------------------------------ */
  /* Accepted Submission Detection                                            */
  /* ------------------------------------------------------------------------ */

  function detectAcceptedSubmission() {
    const primaryResult = document.querySelector('[data-e2e-locator="submission-result"]');
    if (primaryResult) {
      const verdictText = primaryResult.textContent?.trim() || '';
      if (/^accepted$/i.test(verdictText)) {
        const container = findSubmissionContainer(primaryResult);
        return {
          accepted: true,
          container,
          ...extractSubmissionMetrics(container),
        };
      }
      return null;
    }

    const headings = document.querySelectorAll('[data-cy="submission-result"], h3, h4, span');
    for (const node of headings) {
      if (node.children.length > 0) continue;
      if (!/^accepted$/i.test(node.textContent?.trim() || '')) continue;
      if (node.closest('.monaco-editor, table, pre, code, [data-track-load="description_content"]')) {
        continue;
      }

      const container = findSubmissionContainer(node);
      if (!container || container.querySelector('.monaco-editor')) continue;

      const panelText = container.textContent || '';
      if (/\bRuntime\b/i.test(panelText) && /\bMemory\b/i.test(panelText)) {
        return {
          accepted: true,
          container,
          ...extractSubmissionMetrics(container),
        };
      }
    }

    return null;
  }

  function findSubmissionContainer(verdictElement) {
    let current = verdictElement;
    for (let depth = 0; depth < 7 && current; depth += 1) {
      const text = current.textContent || '';
      if (
        (/\bRuntime\b/i.test(text) && /\bMemory\b/i.test(text)) ||
        current.querySelector('pre code, code')
      ) {
        return current;
      }
      current = current.parentElement;
    }
    return verdictElement.parentElement;
  }

  function extractSubmissionMetrics(container) {
    if (!container) return { runtime: '', memory: '' };
    const text = container.innerText || '';
    const runtimeMatch = text.match(/Runtime[\s\n:]*([0-9.]+\s*ms)/i);
    const memoryMatch = text.match(/Memory[\s\n:]*([0-9.]+\s*MB)/i);
    return {
      runtime: runtimeMatch ? runtimeMatch[1].trim() : '',
      memory: memoryMatch ? memoryMatch[1].trim() : '',
    };
  }

  /* ------------------------------------------------------------------------ */
  /* Source Code Capture                                                      */
  /* ------------------------------------------------------------------------ */

  function captureUserSourceCode(submissionContainer) {
    if (submissionContainer) {
      const codeBlocks = Array.from(
        submissionContainer.querySelectorAll('pre code, pre, code[class*="language-"]')
      );
      for (const block of codeBlocks) {
        const rawCode = (block.innerText || block.textContent || '').replace(/\u00a0/g, ' ');
        if (rawCode.trim().length > 0) {
          return {
            reliable: true,
            code: rawCode.replace(/\n+$/, '\n'),
            source: 'submission-panel',
          };
        }
      }
    }

    return captureFromMonacoEditor();
  }

  function captureFromMonacoEditor() {
    const editorRoot = document.querySelector('.monaco-editor');
    if (!editorRoot) {
      const textarea = document.querySelector('textarea[data-cy="code-editor"], .CodeMirror textarea');
      if (textarea?.value?.trim()) {
        return {
          reliable: true,
          code: textarea.value,
          source: 'textarea-editor',
        };
      }
      return {
        reliable: false,
        code: '',
        source: 'unavailable',
        reason: 'Could not locate the submitted code block or active code editor.',
      };
    }

    const scrollable = editorRoot.querySelector('.monaco-scrollable-element');
    const isVirtualized = Boolean(
      scrollable && scrollable.scrollHeight > scrollable.clientHeight + 8
    );

    const viewLines = Array.from(editorRoot.querySelectorAll('.view-lines .view-line'));
    if (!viewLines.length) {
      return {
        reliable: false,
        code: '',
        source: 'monaco-empty',
        reason: 'Editor lines are not currently rendered in the DOM.',
      };
    }

    const sortedLines = viewLines
      .map((line) => ({
        top: parseFloat(line.style.top) || 0,
        text: (line.innerText || line.textContent || '').replace(/\u00a0/g, ' '),
      }))
      .sort((a, b) => a.top - b.top)
      .map((entry) => entry.text.replace(/\r?\n/g, ''));

    const code = sortedLines.join('\n').trimEnd();
    if (!code) {
      return {
        reliable: false,
        code: '',
        source: 'monaco-empty',
        reason: 'Captured editor content was empty.',
      };
    }

    if (isVirtualized) {
      return {
        reliable: false,
        code,
        source: 'monaco-virtualized',
        reason:
          'Your editor is scrolled/virtualized, so offscreen lines may not be in the DOM. Confirm or paste your full code before syncing.',
      };
    }

    return {
      reliable: true,
      code: `${code}\n`,
      source: 'monaco-editor',
    };
  }

  /* ------------------------------------------------------------------------ */
  /* Messaging to Background Service Worker                                   */
  /* ------------------------------------------------------------------------ */

  function sendRuntimeMessage(type, payload) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage({ type, payload }, (response) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          if (!response?.ok) {
            reject(new Error(response?.error || 'Background service worker rejected request.'));
            return;
          }
          resolve(response.data);
        });
      } catch (error) {
        reject(error);
      }
    });
  }

  function handleSyncOutcome(data, payload, overlay) {
    if (data?.conflict && data?.requiresOverwriteConfirm) {
      overlay.showOverwritePrompt({
        path: data.upload?.path || payload.slug,
        fileUrl: data.upload?.fileUrl || '',
        onConfirmOverwrite: async () => {
          await resolveOverwriteRequest(true, payload, overlay);
        },
        onCancelOverwrite: async () => {
          await resolveOverwriteRequest(false, payload, overlay);
        },
      });
      return;
    }

    if (data?.duplicate) {
      overlay.showStatus({
        tone: 'info',
        title: 'Already Synchronized',
        message: data.reason || 'Identical solution already exists in GitHub.',
        linkUrl: data.upload?.fileUrl || '',
      });
      return;
    }

    if (data?.skipped) {
      overlay.showStatus({
        tone: 'info',
        title: 'Sync Paused',
        message: data.reason || 'Skipped by configuration.',
      });
      return;
    }

    const upload = data?.upload;
    const shortSha = upload?.commitSha ? upload.commitSha.slice(0, 7) : 'committed';
    const verb = upload?.action === 'updated' ? 'Updated' : 'Synced';

    overlay.showStatus({
      tone: 'success',
      title: `${verb} to GitHub`,
      message: `${upload?.path || payload.slug} (${shortSha})`,
      linkUrl: upload?.commitUrl || upload?.fileUrl || '',
    });
  }

  async function resolveOverwriteRequest(confirm, payload, overlay) {
    if (!confirm) {
      await sendRuntimeMessage(MESSAGE_TYPES.RESOLVE_OVERWRITE, { confirm: false }).catch(() => {});
      overlay.showStatus({
        tone: 'info',
        title: 'Overwrite Skipped',
        message: 'Existing GitHub solution was preserved.',
      });
      return;
    }

    overlay.showProgress({
      title: 'Overwriting Solution...',
      message: 'Updating existing file in GitHub repository...',
      progress: 65,
    });

    try {
      const data = await sendRuntimeMessage(MESSAGE_TYPES.RESOLVE_OVERWRITE, {
        confirm: true,
        solutionPayload: payload,
      });
      handleSyncOutcome(data, payload, overlay);
    } catch (error) {
      overlay.showStatus({
        tone: 'error',
        title: 'Overwrite Failed',
        message: error.message || 'Unable to overwrite solution in GitHub.',
        onRetry: () => resolveOverwriteRequest(true, payload, overlay),
      });
    }
  }

  async function submitAcceptedSolution(payload, overlay) {
    const label = payload.id ? `${payload.id}. ${payload.title}` : payload.title;
    overlay.showProgress({
      title: 'Accepted — Syncing',
      message: `Checking repository and uploading "${label}"...`,
      progress: 45,
    });

    try {
      const data = await sendRuntimeMessage(MESSAGE_TYPES.SUBMISSION_ACCEPTED, payload);
      handleSyncOutcome(data, payload, overlay);
      return data;
    } catch (error) {
      overlay.showStatus({
        tone: 'error',
        title: 'CodeSync Upload Failed',
        message: error.message || 'Unable to sync solution to GitHub.',
        onRetry: () => submitAcceptedSolution({ ...payload, manual: true }, overlay),
      });
      throw error;
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Shadow DOM Overlay (FAB, Progress, Conflict Prompt, Capture Fallback)    */
  /* ------------------------------------------------------------------------ */

  function createOverlayUI({ onManualUploadClick }) {
    let host = document.getElementById('codesync-overlay-host');
    if (!host) {
      host = document.createElement('div');
      host.id = 'codesync-overlay-host';
      document.documentElement.appendChild(host);
    }

    const shadow = host.shadowRoot || host.attachShadow({ mode: 'open' });
    let hideTimer = null;

    function ensureBaseStyles() {
      if (shadow.querySelector('style')) return;
      const style = document.createElement('style');
      style.textContent = `
        :host {
          all: initial;
          position: fixed;
          right: 20px;
          bottom: 20px;
          z-index: 2147483647;
          font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        }
        .fab {
          display: inline-flex;
          align-items: center;
          gap: 7px;
          padding: 8px 13px;
          border-radius: 999px;
          border: 1px solid rgba(139, 92, 246, 0.48);
          background: linear-gradient(135deg, #0f172a 0%, #1e1b4b 100%);
          color: #f8fafc;
          font-size: 12px;
          font-weight: 600;
          cursor: pointer;
          box-shadow: 0 10px 26px rgba(2, 6, 23, 0.55);
          transition: transform 160ms ease, border-color 160ms ease;
        }
        .fab:hover {
          transform: translateY(-1px);
          border-color: #60a5fa;
        }
        .fab-dot {
          width: 7px;
          height: 7px;
          border-radius: 50%;
          background: linear-gradient(135deg, #3b82f6, #8b5cf6);
        }
        .card {
          width: 350px;
          max-width: calc(100vw - 32px);
          background: #0f172a;
          color: #f8fafc;
          border: 1px solid rgba(99, 102, 241, 0.45);
          border-radius: 12px;
          padding: 14px;
          box-shadow: 0 18px 40px rgba(2, 6, 23, 0.65);
          display: flex;
          flex-direction: column;
          gap: 10px;
        }
        .header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
        }
        .brand {
          display: flex;
          align-items: center;
          gap: 8px;
          font-size: 13px;
          font-weight: 700;
        }
        .dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          background: #3b82f6;
        }
        .dot--success { background: #22c55e; }
        .dot--error { background: #ef4444; }
        .dot--info { background: #f59e0b; }
        .close {
          background: transparent;
          border: none;
          color: #94a3b8;
          cursor: pointer;
          font-size: 16px;
          line-height: 1;
          padding: 2px 4px;
        }
        .close:hover { color: #f8fafc; }
        .msg {
          margin: 0;
          font-size: 12px;
          color: #cbd5e1;
          line-height: 1.45;
          word-break: break-word;
        }
        .progress-track {
          width: 100%;
          height: 6px;
          border-radius: 999px;
          background: #1e293b;
          overflow: hidden;
        }
        .progress-fill {
          height: 100%;
          border-radius: 999px;
          background: linear-gradient(90deg, #3b82f6, #8b5cf6);
          transition: width 220ms ease;
        }
        .link {
          color: #60a5fa;
          font-size: 12px;
          font-weight: 600;
          text-decoration: none;
        }
        .link:hover { text-decoration: underline; }
        textarea {
          width: 100%;
          min-height: 120px;
          box-sizing: border-box;
          resize: vertical;
          border-radius: 8px;
          border: 1px solid rgba(148, 163, 184, 0.28);
          background: #080c14;
          color: #f8fafc;
          padding: 8px;
          font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
          font-size: 11px;
        }
        .actions {
          display: flex;
          gap: 8px;
          justify-content: flex-end;
          flex-wrap: wrap;
        }
        .btn {
          border-radius: 8px;
          padding: 7px 11px;
          font-size: 11.5px;
          font-weight: 600;
          cursor: pointer;
          border: 1px solid rgba(148, 163, 184, 0.25);
          background: #1e293b;
          color: #f8fafc;
        }
        .btn--primary {
          border-color: rgba(139, 92, 246, 0.55);
          background: linear-gradient(135deg, #3b82f6 0%, #8b5cf6 100%);
          color: #ffffff;
        }
        .btn--warning {
          border-color: rgba(245, 158, 11, 0.5);
          background: rgba(245, 158, 11, 0.16);
          color: #fcd34d;
        }
        .btn:disabled {
          opacity: 0.5;
          cursor: not-allowed;
        }
      `;
      shadow.appendChild(style);
    }

    function ensureFab() {
      ensureBaseStyles();
      let fab = shadow.querySelector('.fab');
      if (!fab) {
        fab = document.createElement('button');
        fab.className = 'fab';
        fab.type = 'button';
        fab.title = 'Manually upload current Accepted solution to GitHub';

        const dot = document.createElement('span');
        dot.className = 'fab-dot';
        const label = document.createElement('span');
        label.textContent = 'CodeSync Upload';

        fab.append(dot, label);
        fab.addEventListener('click', () => onManualUploadClick());
        shadow.appendChild(fab);
      }
      const route = getRouteContext();
      fab.hidden = !(route.slug && route.valid);
      return fab;
    }

    function clearCard() {
      window.clearTimeout(hideTimer);
      const existing = shadow.querySelector('.card');
      if (existing) existing.remove();
      ensureFab();
    }

    function mountCard(card) {
      clearCard();
      const fab = ensureFab();
      fab.hidden = true;
      shadow.appendChild(card);
    }

    function createCardHeader(title, dotVariant = '') {
      const header = document.createElement('div');
      header.className = 'header';

      const brand = document.createElement('div');
      brand.className = 'brand';
      const dot = document.createElement('span');
      dot.className = `dot ${dotVariant}`;
      const label = document.createElement('span');
      label.textContent = title;
      brand.append(dot, label);

      const closeBtn = document.createElement('button');
      closeBtn.className = 'close';
      closeBtn.type = 'button';
      closeBtn.textContent = '×';
      closeBtn.addEventListener('click', () => {
        activePromptSignature = '';
        clearCard();
      });

      header.append(brand, closeBtn);
      return header;
    }

    function showProgress({ title, message, progress = 50 }) {
      ensureBaseStyles();
      const card = document.createElement('div');
      card.className = 'card';

      const msg = document.createElement('p');
      msg.className = 'msg';
      msg.textContent = message;

      const track = document.createElement('div');
      track.className = 'progress-track';
      const fill = document.createElement('div');
      fill.className = 'progress-fill';
      fill.style.width = `${Math.min(100, Math.max(10, progress))}%`;
      track.appendChild(fill);

      card.append(createCardHeader(title), msg, track);
      mountCard(card);
    }

    function showStatus({ tone = 'info', title, message, linkUrl = '', onRetry = null }) {
      ensureBaseStyles();
      const dotClass =
        tone === 'success' ? 'dot--success' : tone === 'error' ? 'dot--error' : 'dot--info';

      const card = document.createElement('div');
      card.className = 'card';

      const msg = document.createElement('p');
      msg.className = 'msg';
      msg.textContent = message;

      card.append(createCardHeader(title, dotClass), msg);

      if (linkUrl) {
        const link = document.createElement('a');
        link.className = 'link';
        link.href = linkUrl;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = 'View in GitHub →';
        card.appendChild(link);
      }

      if (onRetry) {
        const actions = document.createElement('div');
        actions.className = 'actions';
        const retryBtn = document.createElement('button');
        retryBtn.className = 'btn btn--primary';
        retryBtn.type = 'button';
        retryBtn.textContent = 'Retry Upload';
        retryBtn.addEventListener('click', () => onRetry());
        actions.appendChild(retryBtn);
        card.appendChild(actions);
      }

      mountCard(card);

      if (tone === 'success' || tone === 'info') {
        hideTimer = window.setTimeout(clearCard, 7500);
      }
    }

    function showOverwritePrompt({ path, fileUrl, onConfirmOverwrite, onCancelOverwrite }) {
      ensureBaseStyles();
      const card = document.createElement('div');
      card.className = 'card';

      const msg = document.createElement('p');
      msg.className = 'msg';
      msg.textContent = `A different solution already exists at "${path}". Overwrite it with your new Accepted submission?`;

      card.append(createCardHeader('Existing Solution Found', 'dot--info'), msg);

      if (fileUrl) {
        const link = document.createElement('a');
        link.className = 'link';
        link.href = fileUrl;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = 'Inspect existing GitHub file →';
        card.appendChild(link);
      }

      const actions = document.createElement('div');
      actions.className = 'actions';

      const cancelBtn = document.createElement('button');
      cancelBtn.className = 'btn';
      cancelBtn.type = 'button';
      cancelBtn.textContent = 'Keep Existing';
      cancelBtn.addEventListener('click', () => onCancelOverwrite());

      const overwriteBtn = document.createElement('button');
      overwriteBtn.className = 'btn btn--warning';
      overwriteBtn.type = 'button';
      overwriteBtn.textContent = 'Overwrite Solution';
      overwriteBtn.addEventListener('click', () => onConfirmOverwrite());

      actions.append(cancelBtn, overwriteBtn);
      card.appendChild(actions);
      mountCard(card);
    }

    function showManualCapturePrompt({ problemMeta, language, reason, initialCode, onConfirmSync }) {
      ensureBaseStyles();
      const card = document.createElement('div');
      card.className = 'card';

      const msg = document.createElement('p');
      msg.className = 'msg';
      msg.textContent = `Accepted: ${problemMeta.id ? `${problemMeta.id}. ` : ''}${problemMeta.title} (${language.label}). ${reason}`;

      const textarea = document.createElement('textarea');
      textarea.placeholder = 'Click "Confirm & Capture Editor Code" or paste your accepted solution here...';
      textarea.value = initialCode || '';

      const actions = document.createElement('div');
      actions.className = 'actions';

      const captureBtn = document.createElement('button');
      captureBtn.className = 'btn';
      captureBtn.type = 'button';
      captureBtn.textContent = 'Confirm & Capture Editor Code';

      const uploadBtn = document.createElement('button');
      uploadBtn.className = 'btn btn--primary';
      uploadBtn.type = 'button';
      uploadBtn.textContent = 'Sync to GitHub';
      uploadBtn.disabled = !textarea.value.trim();

      textarea.addEventListener('input', () => {
        uploadBtn.disabled = !textarea.value.trim();
      });

      captureBtn.addEventListener('click', () => {
        const latest = captureFromMonacoEditor();
        if (latest.code.trim()) {
          textarea.value = latest.code;
          uploadBtn.disabled = false;
        } else {
          msg.textContent = 'Editor lines unavailable in DOM. Paste your code below and click Sync to GitHub.';
        }
      });

      uploadBtn.addEventListener('click', async () => {
        const finalCode = textarea.value;
        if (!finalCode.trim()) return;
        uploadBtn.disabled = true;
        activePromptSignature = '';
        await onConfirmSync(finalCode);
      });

      actions.append(captureBtn, uploadBtn);
      card.append(
        createCardHeader('CodeSync — Confirm Editor Code', 'dot--info'),
        msg,
        textarea,
        actions
      );
      mountCard(card);
    }

    function syncFabVisibility() {
      if (shadow.querySelector('.card')) {
        return;
      }
      ensureFab();
    }

    ensureFab();
    return {
      showProgress,
      showStatus,
      showOverwritePrompt,
      showManualCapturePrompt,
      syncFabVisibility,
    };
  }

  /* ------------------------------------------------------------------------ */
  /* Manual Upload & Automatic Evaluation Loop                                */
  /* ------------------------------------------------------------------------ */

  const overlay = createOverlayUI({
    onManualUploadClick: () => runUploadEvaluation({ manual: true }),
  });

  function pingActiveProblem(problemMeta) {
    const routeKey = `${problemMeta.slug}::${problemMeta.title}`;
    if (routeKey === lastReportedRoute) return;
    lastReportedRoute = routeKey;

    sendRuntimeMessage(MESSAGE_TYPES.LEETCODE_PAGE_ACTIVE, {
      slug: problemMeta.slug,
      title: problemMeta.id ? `${problemMeta.id}. ${problemMeta.title}` : problemMeta.title,
    }).catch(() => {});
  }

  async function runUploadEvaluation({ manual = false } = {}) {
    try {
      const route = getRouteContext();
      if (!route.slug) {
        if (manual) {
          overlay.showStatus({
            tone: 'error',
            title: 'Problem Not Detected',
            message: 'Navigate to a LeetCode problem page before uploading.',
          });
        }
        return { ok: false, error: 'Not on a LeetCode problem page.' };
      }

      const problemMeta = extractProblemMetadata(route.slug);
      pingActiveProblem(problemMeta);

      if (!route.valid) {
        if (manual) {
          overlay.showStatus({
            tone: 'info',
            title: 'Switch to Submission View',
            message: 'Open your own submission result or problem tab (not community Solutions) to upload.',
          });
        }
        return { ok: false, error: 'Community solutions or history table view is excluded.' };
      }

      const verdict = detectAcceptedSubmission();
      if (!verdict || !verdict.accepted) {
        if (manual) {
          overlay.showStatus({
            tone: 'info',
            title: 'Accepted Verdict Required',
            message: 'Only Accepted solutions can be synchronized. Submit your solution and wait for Accepted first.',
          });
        }
        return { ok: false, error: 'No Accepted submission verdict visible on this page yet.' };
      }

      const language = detectSelectedLanguage(verdict.container);
      const capture = captureUserSourceCode(verdict.container);

      const signature = route.submissionId
        ? `sub:${route.slug}:${route.submissionId}`
        : `code:${route.slug}:${language.key}:${hashString(capture.code)}`;

      if (!manual && processedSignatures.has(signature)) {
        return { ok: true, skipped: true };
      }

      const basePayload = {
        accepted: true,
        manual,
        id: problemMeta.id,
        slug: problemMeta.slug,
        title: problemMeta.title,
        difficulty: problemMeta.difficulty,
        url: problemMeta.url,
        language: language.key,
        languageLabel: language.label,
        submissionId: route.submissionId || null,
        runtime: verdict.runtime,
        memory: verdict.memory,
      };

      if (capture.reliable && capture.code.trim()) {
        rememberSignature(signature);
        const result = await submitAcceptedSolution(
          {
            ...basePayload,
            code: capture.code,
            captureSource: capture.source,
          },
          overlay
        );
        return { ok: true, data: result };
      }

      if (!manual && activePromptSignature === signature) {
        return { ok: true, pendingPrompt: true };
      }
      activePromptSignature = signature;

      overlay.showManualCapturePrompt({
        problemMeta,
        language,
        reason: capture.reason || 'Automatic code capture was incomplete.',
        initialCode: capture.code,
        onConfirmSync: async (confirmedCode) => {
          rememberSignature(signature);
          await submitAcceptedSolution(
            {
              ...basePayload,
              code: confirmedCode,
              captureSource: 'user-confirmed-editor',
              manual: true,
            },
            overlay
          );
        },
      });
      return { ok: true, pendingPrompt: true };
    } catch (error) {
      console.warn('[CodeSync] Evaluation error:', error?.message || error);
      return { ok: false, error: error?.message || 'Unexpected CodeSync error.' };
    }
  }

  function scheduleEvaluation() {
    window.clearTimeout(debounceTimer);
    debounceTimer = window.setTimeout(() => {
      runUploadEvaluation({ manual: false });
    }, OBSERVER_DEBOUNCE_MS);
  }

  /* ------------------------------------------------------------------------ */
  /* Historical Visible DOM Scanner (Zero Cookies / Zero Hidden APIs)         */
  /* ------------------------------------------------------------------------ */

  function parseSubmissionDateFromText(text = '') {
    const clean = String(text).replace(/\s+/g, ' ').trim();
    const match = clean.match(
      /(\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2},\s+\d{4}(?:\s+\d{1,2}:\d{2})?|\b\d{4}-\d{2}-\d{2}\b|\b\d+\s+(?:minute|hour|day|week|month|year)s?\s+ago\b)/i
    );
    return match ? match[1] : '';
  }

  function extractProblemFromAnchor(anchor) {
    if (!anchor) return null;
    const href = anchor.getAttribute('href') || '';
    const slugMatch = href.match(/\/problems\/([^/]+)/);
    if (!slugMatch) return null;

    const slug = slugMatch[1];
    const raw = anchor.textContent?.trim() || slug;
    const numbered = raw.match(/^(\d+)\.\s*(.+)$/);
    return {
      id: numbered ? numbered[1] : '',
      slug,
      title: numbered ? numbered[2].trim() : raw,
      url: `https://leetcode.com/problems/${slug}/`,
    };
  }

  /**
   * Scans ONLY visible DOM elements on the user's open LeetCode page.
   * Never assumes a submissions list table contains source code.
   */
  function scanVisibleHistoricalSubmissions() {
    const pathname = window.location.pathname || '';
    const route = getRouteContext();
    const globalDetailMatch = pathname.match(/^\/submissions\/detail\/(\d+)/);
    const activeSubmissionId = route.submissionId || (globalDetailMatch ? globalDetailMatch[1] : '');

    // 1. Check if we are viewing a specific Accepted submission detail page
    const verdict = detectAcceptedSubmission();
    if (verdict && verdict.accepted && (route.slug || globalDetailMatch)) {
      let problemMeta = route.slug ? extractProblemMetadata(route.slug) : null;
      if (!problemMeta) {
        const problemLink = document.querySelector('a[href*="/problems/"]');
        const parsed = extractProblemFromAnchor(problemLink);
        if (parsed) {
          problemMeta = { ...parsed, difficulty: detectDifficulty() };
        }
      }

      if (problemMeta?.slug) {
        const language = detectSelectedLanguage(verdict.container);
        const capture = captureUserSourceCode(verdict.container);
        const dateText = parseSubmissionDateFromText(verdict.container?.innerText || '');

        return {
          pageType: 'submission-detail',
          items: [
            {
              localId: `lc_${problemMeta.slug}_${language.key}_${activeSubmissionId || 'active'}`,
              id: problemMeta.id,
              slug: problemMeta.slug,
              title: problemMeta.title,
              difficulty: problemMeta.difficulty || 'Unknown',
              url: problemMeta.url,
              language: language.key,
              languageLabel: language.label,
              submissionDate: dateText,
              submissionId: activeSubmissionId || null,
              submissionUrl: window.location.href,
              code: capture.reliable ? capture.code : '',
              sourceType: 'leetcode-scan',
            },
          ],
        };
      }
    }

    // 2. Scan visible Accepted rows in a Submissions list page (global or per-problem)
    const primaryRows = Array.from(document.querySelectorAll('table tbody tr, [role="row"]'));
    const tableRows = primaryRows.length
      ? primaryRows
      : Array.from(document.querySelectorAll('div[class*="submission"]')).filter(
          (el) => el.querySelectorAll('a[href*="/submissions/"]').length <= 1
        );

    const problemFallback = route.slug ? extractProblemMetadata(route.slug) : null;
    const scannedItems = [];
    const seenKeys = new Set();

    for (const row of tableRows) {
      if (row.querySelector('[role="row"], tr')) {
        continue;
      }
      const rowText = (row.innerText || row.textContent || '').replace(/\s+/g, ' ').trim();
      if (!rowText || !/\bAccepted\b/i.test(rowText)) {
        continue;
      }

      // Skip rows representing non-Accepted verdicts that happen to mention Accepted elsewhere
      const hasAcceptedBadge = Array.from(row.querySelectorAll('a, span, div')).some(
        (el) => el.children.length === 0 && /^accepted$/i.test(el.textContent?.trim() || '')
      );
      if (!hasAcceptedBadge) {
        continue;
      }

      const subAnchor = row.querySelector('a[href*="/submissions/"]');
      const subHref = subAnchor?.getAttribute('href') || '';
      const subIdMatch = subHref.match(/\/submissions\/(?:detail\/)?(\d+)/);
      const submissionId = subIdMatch ? subIdMatch[1] : null;
      const submissionUrl = subHref ? new URL(subHref, window.location.origin).href : '';

      const problemAnchor = row.querySelector('a[href*="/problems/"]');
      const parsedProblem = extractProblemFromAnchor(problemAnchor) || problemFallback;
      if (!parsedProblem?.slug) {
        continue;
      }

      // Detect language from cells/spans inside the row
      let language = { key: 'txt', label: 'Unknown' };
      const rowLeaves = Array.from(row.querySelectorAll('td, span, div, a'));
      for (const leaf of rowLeaves) {
        if (leaf.children.length > 0) continue;
        const matchedLang = normalizeLanguage(leaf.textContent);
        if (matchedLang) {
          language = matchedLang;
          break;
        }
      }

      const submissionDate = parseSubmissionDateFromText(rowText);
      const uniqueKey = submissionId
        ? `id:${submissionId}`
        : `${parsedProblem.slug}:${language.key}:${submissionDate}`;

      if (seenKeys.has(uniqueKey)) continue;
      seenKeys.add(uniqueKey);

      scannedItems.push({
        localId: `lc_${parsedProblem.slug}_${language.key}_${submissionId || seenKeys.size}`,
        id: parsedProblem.id,
        slug: parsedProblem.slug,
        title: parsedProblem.title,
        difficulty: problemFallback?.difficulty || 'Unknown',
        url: parsedProblem.url,
        language: language.key,
        languageLabel: language.label,
        submissionDate,
        submissionId,
        submissionUrl,
        // Submissions list rows do not contain original source code; user can open
        // the submission detail page or manually import local solution files.
        code: '',
        sourceType: 'leetcode-scan',
      });
    }

    return {
      pageType: scannedItems.length ? 'submissions-list' : 'empty',
      items: scannedItems,
    };
  }

  // Listen for manual upload & historical scan requests from the popup Dashboard
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === MESSAGE_TYPES.SCAN_HISTORICAL_SUBMISSIONS) {
      try {
        const result = scanVisibleHistoricalSubmissions();
        sendResponse({ ok: true, data: result });
      } catch (error) {
        sendResponse({
          ok: false,
          error: error?.message || 'Unable to scan LeetCode submissions on this page.',
        });
      }
      return false;
    }

    if (message?.type !== MESSAGE_TYPES.TRIGGER_MANUAL_SYNC) {
      return false;
    }

    runUploadEvaluation({ manual: true })
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error?.message || 'Manual sync failed.' }));

    return true;
  });

  function initCodeSyncObserver() {
    const observer = new MutationObserver(scheduleEvaluation);
    observer.observe(document.body || document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    let previousHref = window.location.href;
    window.setInterval(() => {
      if (window.location.href !== previousHref) {
        previousHref = window.location.href;
        overlay.syncFabVisibility();
        scheduleEvaluation();
      }
    }, 800);

    scheduleEvaluation();
  }

  initCodeSyncObserver();
})();
