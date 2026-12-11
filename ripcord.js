/**
 * Birmingham Underground Television (BUT)
 * Standalone Filmmaker Ripcord Interface (ripcord.js)
 *
 * Static-friendly workflow: verifies HMAC-SHA256 ripcord links and updates
 * overrides.json immediately or at a specified future UTC timestamp via
 * JSON export, local playout preview, or optional GitHub Contents API commit.
 */

import { toUtcSeconds } from './js/scheduler.js';
import {
  parseRipcordParams,
  verifyRipcordToken,
  applyRipcordOverride
} from './js/ripcord-crypto.js';

const SECRET_STORAGE_KEY = 'but_station_hmac_secret';
const LOCAL_OVERRIDES_KEY = 'but_local_overrides_preview';

document.addEventListener('DOMContentLoaded', () => {
  const tokenBadge = document.getElementById('token-badge');
  const tokenSummary = document.getElementById('token-summary');
  const verifyFilmId = document.getElementById('verify-film-id');
  const verifySecret = document.getElementById('verify-secret');
  const btnVerifyToken = document.getElementById('btn-verify-token');

  const timingMode = document.getElementById('rc-timing-mode');
  const futureUtcField = document.getElementById('future-utc-field');
  const futureUtcInput = document.getElementById('rc-future-utc');
  const allowFinishCheckbox = document.getElementById('rc-allow-finish');
  const btnBuildOverride = document.getElementById('btn-build-override');

  const resultPanel = document.getElementById('result-panel');
  const overridesPreview = document.getElementById('overrides-json-preview');
  const btnDownload = document.getElementById('btn-download-overrides');
  const btnCopy = document.getElementById('btn-copy-overrides');
  const btnApplyLocal = document.getElementById('btn-apply-local-preview');
  const btnClearLocal = document.getElementById('btn-clear-local-preview');
  const btnGhCommit = document.getElementById('btn-gh-commit');
  const ghCommitStatus = document.getElementById('gh-commit-status');
  const toastEl = document.getElementById('toast');

  let currentOverrides = { suppressed: [] };
  let updatedOverrides = null;
  let parsedParams = parseRipcordParams(window.location.search);

  let toastTimer = null;
  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 3000);
  }

  function formatUtcIso(sec) {
    return new Date(sec * 1000).toISOString().replace('.000Z', 'Z');
  }

  async function runVerification() {
    const filmId = verifyFilmId.value.trim() || parsedParams.film_id;
    const secret = verifySecret.value.trim();

    if (!parsedParams.sig) {
      tokenBadge.className = 'badge badge-pin';
      tokenBadge.textContent = 'Manual Mode';
      tokenSummary.className = 'alert alert-warn';
      tokenSummary.textContent =
        'No signed ripcord query token detected in URL. You can still manually generate an updated overrides.json below, or open a signed link from admin/traffic.html.';
      return;
    }

    const titlePart = parsedParams.title ? ` ("${parsedParams.title}")` : '';
    const expPart = parsedParams.expires_utc > 0
      ? ` · Expires ${formatUtcIso(parsedParams.expires_utc)}`
      : ' · No expiration';

    if (!secret) {
      tokenBadge.className = 'badge badge-pin';
      tokenBadge.textContent = 'Token Present';
      tokenSummary.className = 'alert alert-warn';
      tokenSummary.textContent =
        `Signed token loaded for film_id "${filmId}"${titlePart}${expPart}. Enter the station HMAC secret to verify the signature locally.`;
      return;
    }

    const res = await verifyRipcordToken(secret, {
      film_id: filmId,
      issued_utc: parsedParams.issued_utc,
      expires_utc: parsedParams.expires_utc,
      sig: parsedParams.sig
    });

    if (res.valid) {
      tokenBadge.className = 'badge badge-ok';
      tokenBadge.textContent = 'HMAC Verified';
      tokenSummary.className = 'alert alert-ok';
      tokenSummary.textContent =
        `Cryptographically verified ripcord token for film_id "${filmId}"${titlePart}${expPart}.`;
    } else {
      tokenBadge.className = 'badge badge-suppressed';
      tokenBadge.textContent = 'Invalid Token';
      tokenSummary.className = 'alert alert-danger';
      tokenSummary.textContent = `Token verification failed: ${res.reason}`;
    }
  }

  timingMode.addEventListener('change', () => {
    const isFuture = timingMode.value === 'future';
    futureUtcField.style.display = isFuture ? 'flex' : 'none';
    if (isFuture && !futureUtcInput.value) {
      futureUtcInput.value = formatUtcIso(Math.floor(Date.now() / 1000) + 3600);
    }
  });

  btnVerifyToken.addEventListener('click', runVerification);

  btnBuildOverride.addEventListener('click', () => {
    const filmId = verifyFilmId.value.trim();
    if (!filmId) {
      showToast('Target film_id is required.');
      return;
    }

    let effectiveAfterUtc;
    if (timingMode.value === 'immediate') {
      effectiveAfterUtc = Math.floor(Date.now() / 1000);
    } else {
      effectiveAfterUtc = toUtcSeconds(futureUtcInput.value);
      if (effectiveAfterUtc === null) {
        showToast('Enter a valid future UTC ISO timestamp or Unix epoch seconds.');
        return;
      }
    }

    updatedOverrides = applyRipcordOverride(currentOverrides, {
      film_id: filmId,
      effective_after_utc: effectiveAfterUtc,
      allow_finish_if_active: allowFinishCheckbox.checked
    });

    overridesPreview.textContent = JSON.stringify(updatedOverrides, null, 2);
    resultPanel.style.display = 'block';
    resultPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    showToast(`Generated suppression rule for ${filmId}`);
  });

  btnDownload.addEventListener('click', () => {
    if (!updatedOverrides) return;
    const blob = new Blob([JSON.stringify(updatedOverrides, null, 2) + '\n'], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'overrides.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast('Downloaded overrides.json');
  });

  btnCopy.addEventListener('click', async () => {
    if (!updatedOverrides) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(updatedOverrides, null, 2));
      showToast('Copied overrides.json to clipboard');
    } catch (_) {
      showToast('Copy failed — copy directly from preview block');
    }
  });

  btnApplyLocal.addEventListener('click', () => {
    if (!updatedOverrides) return;
    localStorage.setItem(LOCAL_OVERRIDES_KEY, JSON.stringify(updatedOverrides));
    showToast('Applied to local playout preview — open index.html to test immediately');
  });

  btnClearLocal.addEventListener('click', () => {
    localStorage.removeItem(LOCAL_OVERRIDES_KEY);
    showToast('Cleared local playout preview overrides');
  });

  // Optional serverless commit directly to GitHub Contents API
  btnGhCommit.addEventListener('click', async () => {
    if (!updatedOverrides) {
      showToast('Generate an overrides.json payload first.');
      return;
    }
    const owner = document.getElementById('gh-owner').value.trim();
    const repo = document.getElementById('gh-repo').value.trim();
    const branch = document.getElementById('gh-branch').value.trim() || 'main';
    const pat = document.getElementById('gh-pat').value.trim();

    if (!owner || !repo || !pat) {
      ghCommitStatus.textContent = 'Owner, repository, and GitHub PAT are required.';
      return;
    }

    const apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/overrides.json`;
    ghCommitStatus.textContent = 'Fetching current overrides.json SHA from GitHub...';

    try {
      const headers = {
        Authorization: `Bearer ${pat}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28'
      };

      let existingSha;
      const getRes = await fetch(`${apiUrl}?ref=${encodeURIComponent(branch)}`, { headers });
      if (getRes.ok) {
        const meta = await getRes.json();
        existingSha = meta.sha;
      } else if (getRes.status !== 404) {
        throw new Error(`GitHub lookup failed (HTTP ${getRes.status})`);
      }

      const contentText = JSON.stringify(updatedOverrides, null, 2) + '\n';
      const contentB64 = btoa(unescape(encodeURIComponent(contentText)));

      const putRes = await fetch(apiUrl, {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: `Ripcord override update for ${verifyFilmId.value.trim()}`,
          content: contentB64,
          branch,
          ...(existingSha ? { sha: existingSha } : {})
        })
      });

      if (!putRes.ok) {
        const errBody = await putRes.json().catch(() => ({}));
        throw new Error(errBody.message || `HTTP ${putRes.status}`);
      }

      const result = await putRes.json();
      ghCommitStatus.textContent = `Committed overrides.json (${result.commit.sha.slice(0, 7)}) on ${branch}.`;
      showToast('overrides.json committed directly to GitHub!');
    } catch (err) {
      ghCommitStatus.textContent = `Commit failed: ${err.message}`;
    }
  });

  // Boot: load existing overrides.json and initialize token UI
  async function boot() {
    if (parsedParams.film_id) {
      verifyFilmId.value = parsedParams.film_id;
    }
    const savedSecret = localStorage.getItem(SECRET_STORAGE_KEY);
    if (savedSecret) {
      verifySecret.value = savedSecret;
    }

    try {
      const res = await fetch(`overrides.json?_cb=${Date.now()}`, { cache: 'no-store' });
      if (res.ok) {
        const parsed = await res.json();
        if (parsed && Array.isArray(parsed.suppressed)) {
          currentOverrides = parsed;
        }
      }
    } catch (_) {}

    await runVerification();
  }

  boot();
});
