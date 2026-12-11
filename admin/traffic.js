/**
 * Birmingham Underground Television (BUT)
 * Browser-Based Traffic Scheduler & Ripcord Generator (admin/traffic.js)
 */

import {
  toUtcSeconds,
  normalizeSchedulePrograms,
  detectScheduleGaps,
  findOverlaps,
  isProgramSuppressed,
  formatCountdownHHMMSS
} from '../js/scheduler.js';
import {
  buildRipcordUrl,
  removeRipcordOverride
} from '../js/ripcord-crypto.js';

const SECRET_STORAGE_KEY = 'but_station_hmac_secret';

document.addEventListener('DOMContentLoaded', () => {
  // Application State
  let scheduleData = {
    station: 'BUT',
    station_name: 'Birmingham Underground Television',
    version: '1.0',
    generated_utc: Math.floor(Date.now() / 1000),
    programs: []
  };
  let catalogData = { station: 'BUT', version: '1.0', films: [] };
  let audioData = { station: 'BUT', version: '1.0', tracks: [] };
  let overridesData = { suppressed: [] };

  // DOM References
  const tabButtons = document.querySelectorAll('.tab-btn');
  const tabPanels = document.querySelectorAll('.tab-panel');
  const toastEl = document.getElementById('toast');

  // Timeline DOM
  const gridDateInput = document.getElementById('grid-date-utc');
  const timelineRuler = document.getElementById('timeline-ruler');
  const timelineTrackBar = document.getElementById('timeline-track-bar');
  const overlapWarning = document.getElementById('overlap-warning');
  const scheduleTableBody = document.getElementById('schedule-table-body');
  const scheduleCountBadge = document.getElementById('schedule-count-badge');
  const pinSlotForm = document.getElementById('pin-slot-form');
  const pinFilmSelect = document.getElementById('pin-film-select');
  const pinStartUtc = document.getElementById('pin-start-utc');
  const pinRuntimeOverride = document.getElementById('pin-runtime-override');
  const pinManualFlag = document.getElementById('pin-manual-flag');

  // Catalog DOM
  const catalogForm = document.getElementById('catalog-form');
  const catalogTableBody = document.getElementById('catalog-table-body');
  const catalogCountBadge = document.getElementById('catalog-count-badge');

  // Audio DOM
  const audioForm = document.getElementById('audio-form');
  const audioTableBody = document.getElementById('audio-table-body');
  const audioCountBadge = document.getElementById('audio-count-badge');

  // Ripcord DOM
  const ripcordGenForm = document.getElementById('ripcord-gen-form');
  const rcFilmSelect = document.getElementById('rc-film-select');
  const rcSecret = document.getElementById('rc-secret');
  const rcExpiryDays = document.getElementById('rc-expiry-days');
  const rcBaseUrl = document.getElementById('rc-base-url');
  const rcOutputBox = document.getElementById('rc-output-box');
  const rcGeneratedUrl = document.getElementById('rc-generated-url');
  const btnOpenRcUrl = document.getElementById('btn-open-rc-url');
  const overridesTableBody = document.getElementById('overrides-table-body');

  // =========================================================================
  // HELPERS
  // =========================================================================
  let toastTimer = null;
  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2800);
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function downloadJson(obj, filename) {
    const blob = new Blob([JSON.stringify(obj, null, 2) + '\n'], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast(`Exported ${filename}`);
  }

  function formatUtcIso(sec) {
    return new Date(sec * 1000).toISOString().replace('.000Z', 'Z');
  }

  function formatUtcHHMM(sec) {
    return new Date(sec * 1000).toISOString().slice(11, 16);
  }

  function buildExportSchedulePayload() {
    return {
      station: 'BUT',
      station_name: 'Birmingham Underground Television',
      version: '1.0',
      generated_utc: Math.floor(Date.now() / 1000),
      programs: normalizeSchedulePrograms(scheduleData)
    };
  }

  // =========================================================================
  // TABS
  // =========================================================================
  tabButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      tabButtons.forEach((b) => b.classList.toggle('active', b === btn));
      tabPanels.forEach((p) => p.classList.toggle('active', p.id === `tab-${target}`));
    });
  });

  // =========================================================================
  // TIMELINE RENDERING (24-HOUR WALL-CLOCK GRID WITH EXPLICIT STANDBY GAPS)
  // =========================================================================
  function buildRuler() {
    timelineRuler.innerHTML = '';
    for (let h = 0; h < 24; h++) {
      const cell = document.createElement('span');
      cell.textContent = `${String(h).padStart(2, '0')}h`;
      timelineRuler.appendChild(cell);
    }
  }

  function getSelectedDayWindowUtc() {
    const dateStr = gridDateInput.value || new Date().toISOString().slice(0, 10);
    const startMs = Date.parse(`${dateStr}T00:00:00Z`);
    const startUtc = Number.isFinite(startMs) ? Math.floor(startMs / 1000) : Math.floor(Date.now() / 86400000) * 86400;
    return { startUtc, endUtc: startUtc + 86400 };
  }

  function renderTimeline() {
    const programs = normalizeSchedulePrograms(scheduleData);
    scheduleCountBadge.textContent = `${programs.length} Program${programs.length === 1 ? '' : 's'}`;

    // Check overlaps across full schedule
    const overlaps = findOverlaps(programs);
    if (overlaps.length > 0) {
      overlapWarning.style.display = 'block';
      overlapWarning.textContent = `Schedule overlap detected: ${overlaps.map((o) => `"${o.a.title}" overlaps "${o.b.title}"`).join('; ')}`;
    } else {
      overlapWarning.style.display = 'none';
    }

    // Visual 24h bar
    const { startUtc, endUtc } = getSelectedDayWindowUtc();
    const daySpan = endUtc - startUtc;
    timelineTrackBar.innerHTML = '';

    const dayPrograms = programs.filter((p) => p.end_utc > startUtc && p.start_utc < endUtc);
    const dayGaps = detectScheduleGaps(dayPrograms, startUtc, endUtc);

    // Render Standby Slate gaps
    for (const gap of dayGaps) {
      const leftPct = ((gap.start_utc - startUtc) / daySpan) * 100;
      const widthPct = ((gap.end_utc - gap.start_utc) / daySpan) * 100;
      const el = document.createElement('div');
      el.className = 'timeline-block gap';
      el.style.left = `${leftPct}%`;
      el.style.width = `${widthPct}%`;
      el.title = `STANDBY SLATE GAP: ${formatUtcHHMM(gap.start_utc)}–${formatUtcHHMM(gap.end_utc)} UTC (${formatCountdownHHMMSS(gap.duration_sec)})`;
      if (widthPct >= 6) {
        el.textContent = `STANDBY (${formatCountdownHHMMSS(gap.duration_sec)})`;
      }
      timelineTrackBar.appendChild(el);
    }

    // Render pinned program blocks
    for (const prog of dayPrograms) {
      const clampedStart = Math.max(startUtc, prog.start_utc);
      const clampedEnd = Math.min(endUtc, prog.end_utc);
      const leftPct = ((clampedStart - startUtc) / daySpan) * 100;
      const widthPct = Math.max(0.8, ((clampedEnd - clampedStart) / daySpan) * 100);
      const sup = isProgramSuppressed(prog, overridesData, prog.start_utc, null);

      const el = document.createElement('div');
      el.className = `timeline-block program${sup.suppressed ? ' suppressed' : ''}`;
      el.style.left = `${leftPct}%`;
      el.style.width = `${widthPct}%`;
      el.title = `${prog.title} (${prog.film_id}) | ${formatUtcIso(prog.start_utc)} – ${formatUtcIso(prog.end_utc)}${sup.suppressed ? ' [SUPPRESSED]' : ''}`;
      el.innerHTML = `<strong>${escapeHtml(prog.title)}</strong><span>${formatUtcHHMM(prog.start_utc)}–${formatUtcHHMM(prog.end_utc)}Z</span>`;
      timelineTrackBar.appendChild(el);
    }

    // Build chronological table interleaving programs and explicit Standby Slate gaps
    scheduleTableBody.innerHTML = '';
    if (programs.length === 0) {
      scheduleTableBody.innerHTML = '<tr class="gap-row"><td colspan="6">No programs pinned — Standby Slate airs continuously (24/7).</td></tr>';
      return;
    }

    programs.forEach((prog, idx) => {
      // Interleave gap row before this program if separated from previous slot
      if (idx > 0 && prog.start_utc > programs[idx - 1].end_utc) {
        const gapSec = prog.start_utc - programs[idx - 1].end_utc;
        const gapTr = document.createElement('tr');
        gapTr.className = 'gap-row';
        gapTr.innerHTML = `
          <td>${formatUtcIso(programs[idx - 1].end_utc)} &rarr; ${formatUtcIso(prog.start_utc)}</td>
          <td>${formatCountdownHHMMSS(gapSec)}</td>
          <td colspan="4">STANDBY SLATE AUTO-ENGAGES (Music-Over-Logo + Countdown to "${escapeHtml(prog.title)}")</td>
        `;
        scheduleTableBody.appendChild(gapTr);
      }

      const sup = isProgramSuppressed(prog, overridesData, prog.start_utc, null);
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td class="mono">${formatUtcIso(prog.start_utc)}<br><span class="muted">&rarr; ${formatUtcIso(prog.end_utc)}</span></td>
        <td class="mono">${formatCountdownHHMMSS(prog.end_utc - prog.start_utc)}</td>
        <td><strong>${escapeHtml(prog.title)}</strong><br><span class="muted">${escapeHtml(prog.director)} (${prog.year || 'Indie'})</span></td>
        <td class="mono">${escapeHtml(prog.film_id)}<br><span class="muted">${escapeHtml(prog.credits_handle || '—')}</span></td>
        <td>
          ${prog.manual_pin ? '<span class="badge badge-pin">manual_pin</span>' : '<span class="badge">grid</span>'}
          ${sup.suppressed ? '<span class="badge badge-suppressed" style="margin-left:4px;">suppressed</span>' : ''}
        </td>
        <td>
          <button class="btn btn-danger btn-sm" data-remove-slot="${idx}">Unpin</button>
        </td>
      `;
      scheduleTableBody.appendChild(tr);
    });

    scheduleTableBody.querySelectorAll('[data-remove-slot]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const i = Number(btn.dataset.removeSlot);
        const sorted = normalizeSchedulePrograms(scheduleData);
        sorted.splice(i, 1);
        scheduleData.programs = sorted;
        renderTimeline();
        showToast('Program unpinned (downstream slots remain locked)');
      });
    });
  }

  // =========================================================================
  // CATALOG RENDERING & FORM
  // =========================================================================
  function renderCatalog() {
    const films = catalogData.films || [];
    catalogCountBadge.textContent = `${films.length} Film${films.length === 1 ? '' : 's'}`;

    // Populate dropdowns
    const optionsHtml = films.map((f) =>
      `<option value="${escapeHtml(f.film_id)}">${escapeHtml(f.film_id)} — ${escapeHtml(f.title)} (${Math.round(f.runtime_sec / 60)}m)</option>`
    ).join('') || '<option value="">(Add a film in Catalog tab first)</option>';

    pinFilmSelect.innerHTML = optionsHtml;
    rcFilmSelect.innerHTML = optionsHtml;
    syncPinRuntimeFromSelection();

    catalogTableBody.innerHTML = '';
    films.forEach((film, idx) => {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td class="mono">${escapeHtml(film.film_id)}</td>
        <td><strong>${escapeHtml(film.title)}</strong><br><span class="muted">Dir. ${escapeHtml(film.director)} (${film.year || '—'})</span></td>
        <td class="mono">${escapeHtml(film.credits_handle || '—')}</td>
        <td class="mono">${formatCountdownHHMMSS(film.runtime_sec)}</td>
        <td class="mono" style="max-width:240px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(film.media_url)}">${escapeHtml(film.media_url)}</td>
        <td>
          <button class="btn btn-sm" data-edit-film="${idx}">Edit</button>
          <button class="btn btn-danger btn-sm" data-del-film="${idx}">Delete</button>
        </td>
      `;
      catalogTableBody.appendChild(tr);
    });

    catalogTableBody.querySelectorAll('[data-edit-film]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const f = catalogData.films[Number(btn.dataset.editFilm)];
        if (!f) return;
        document.getElementById('cat-film-id').value = f.film_id;
        document.getElementById('cat-title').value = f.title;
        document.getElementById('cat-director').value = f.director;
        document.getElementById('cat-year').value = f.year || 2026;
        document.getElementById('cat-handle').value = f.credits_handle || '';
        document.getElementById('cat-runtime').value = f.runtime_sec || 900;
        document.getElementById('cat-media-url').value = f.media_url || '';
        document.getElementById('cat-synopsis').value = f.synopsis || '';
        showToast(`Loaded ${f.film_id} into editor`);
      });
    });

    catalogTableBody.querySelectorAll('[data-del-film]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.delFilm);
        const removed = catalogData.films.splice(idx, 1)[0];
        renderCatalog();
        showToast(`Removed ${removed.film_id} from catalog`);
      });
    });
  }

  function syncPinRuntimeFromSelection() {
    const selectedId = pinFilmSelect.value;
    const film = (catalogData.films || []).find((f) => f.film_id === selectedId);
    if (film) {
      pinRuntimeOverride.value = film.runtime_sec || 900;
    }
  }

  pinFilmSelect.addEventListener('change', syncPinRuntimeFromSelection);

  catalogForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const entry = {
      film_id: document.getElementById('cat-film-id').value.trim(),
      title: document.getElementById('cat-title').value.trim(),
      director: document.getElementById('cat-director').value.trim(),
      year: Number(document.getElementById('cat-year').value) || null,
      credits_handle: document.getElementById('cat-handle').value.trim(),
      runtime_sec: Math.max(10, Math.round(Number(document.getElementById('cat-runtime').value) || 900)),
      media_url: document.getElementById('cat-media-url').value.trim(),
      synopsis: document.getElementById('cat-synopsis').value.trim()
    };

    const existingIdx = catalogData.films.findIndex((f) => f.film_id === entry.film_id);
    if (existingIdx >= 0) {
      catalogData.films[existingIdx] = entry;
      showToast(`Updated catalog film ${entry.film_id}`);
    } else {
      catalogData.films.push(entry);
      showToast(`Added catalog film ${entry.film_id}`);
    }
    catalogForm.reset();
    renderCatalog();
  });

  document.getElementById('btn-catalog-reset').addEventListener('click', () => catalogForm.reset());

  // =========================================================================
  // STANDBY AUDIO POOL RENDERING & FORM
  // =========================================================================
  function renderAudioPool() {
    const tracks = audioData.tracks || [];
    audioCountBadge.textContent = `${tracks.length} Track${tracks.length === 1 ? '' : 's'}`;
    audioTableBody.innerHTML = '';

    tracks.forEach((track, idx) => {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td class="mono">${escapeHtml(track.track_id || `audio_${idx + 1}`)}</td>
        <td class="mono">♪ ${escapeHtml(track.title)} — ${escapeHtml(track.artist)}</td>
        <td class="mono">${formatCountdownHHMMSS(track.duration_sec)}</td>
        <td class="mono">${escapeHtml(track.url)}</td>
        <td>
          <button class="btn btn-sm" data-edit-track="${idx}">Edit</button>
          <button class="btn btn-danger btn-sm" data-del-track="${idx}">Delete</button>
        </td>
      `;
      audioTableBody.appendChild(tr);
    });

    audioTableBody.querySelectorAll('[data-edit-track]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const t = audioData.tracks[Number(btn.dataset.editTrack)];
        if (!t) return;
        document.getElementById('audio-track-id').value = t.track_id || '';
        document.getElementById('audio-title').value = t.title || '';
        document.getElementById('audio-artist').value = t.artist || '';
        document.getElementById('audio-duration').value = t.duration_sec || 180;
        document.getElementById('audio-url').value = t.url || '';
      });
    });

    audioTableBody.querySelectorAll('[data-del-track]').forEach((btn) => {
      btn.addEventListener('click', () => {
        audioData.tracks.splice(Number(btn.dataset.delTrack), 1);
        renderAudioPool();
        showToast('Removed track from Standby Audio Pool');
      });
    });
  }

  audioForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const track = {
      track_id: document.getElementById('audio-track-id').value.trim(),
      title: document.getElementById('audio-title').value.trim(),
      artist: document.getElementById('audio-artist').value.trim(),
      duration_sec: Math.max(10, Math.round(Number(document.getElementById('audio-duration').value) || 180)),
      url: document.getElementById('audio-url').value.trim()
    };

    const existingIdx = audioData.tracks.findIndex((t) => t.track_id === track.track_id);
    if (existingIdx >= 0) {
      audioData.tracks[existingIdx] = track;
    } else {
      audioData.tracks.push(track);
    }
    audioForm.reset();
    renderAudioPool();
    showToast(`Saved standby track ${track.title}`);
  });

  document.getElementById('btn-audio-reset').addEventListener('click', () => audioForm.reset());

  // =========================================================================
  // PINNING TO TIMELINE
  // =========================================================================
  function snapPinToNextWholeHour() {
    const nowSec = Math.floor(Date.now() / 1000);
    const nextHour = Math.ceil(nowSec / 3600) * 3600;
    pinStartUtc.value = formatUtcIso(nextHour);
  }

  document.getElementById('btn-pin-next-hour').addEventListener('click', snapPinToNextWholeHour);

  pinSlotForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const filmId = pinFilmSelect.value;
    const film = (catalogData.films || []).find((f) => f.film_id === filmId);
    if (!film) {
      showToast('Select a valid catalog film first');
      return;
    }

    const startUtc = toUtcSeconds(pinStartUtc.value);
    if (startUtc === null) {
      showToast('Invalid UTC start time. Use ISO-8601 (e.g. 2026-12-10T22:00:00Z) or epoch seconds.');
      return;
    }

    const runtimeSec = Math.max(10, Math.round(Number(pinRuntimeOverride.value) || film.runtime_sec));
    const newProgram = {
      film_id: film.film_id,
      title: film.title,
      director: film.director,
      year: film.year,
      credits_handle: film.credits_handle,
      runtime_sec: runtimeSec,
      media_url: film.media_url,
      synopsis: film.synopsis || '',
      start_utc: startUtc,
      end_utc: startUtc + runtimeSec,
      manual_pin: pinManualFlag.checked
    };

    scheduleData.programs = normalizeSchedulePrograms([...scheduleData.programs, newProgram]);
    gridDateInput.value = formatUtcIso(startUtc).slice(0, 10);
    renderTimeline();
    showToast(`Pinned "${film.title}" at ${formatUtcIso(startUtc)}`);
  });

  // =========================================================================
  // RIPCORD GENERATOR & OVERRIDES TABLE
  // =========================================================================
  function renderOverridesTable() {
    const list = (overridesData && Array.isArray(overridesData.suppressed)) ? overridesData.suppressed : [];
    overridesTableBody.innerHTML = '';

    if (list.length === 0) {
      overridesTableBody.innerHTML = '<tr><td colspan="4" class="muted mono">No active suppressions in overrides.json</td></tr>';
      return;
    }

    list.forEach((rule) => {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td class="mono">${escapeHtml(rule.film_id)}</td>
        <td class="mono">${rule.effective_after_utc} <span class="muted">(${formatUtcIso(rule.effective_after_utc)})</span></td>
        <td class="mono">${rule.allow_finish_if_active ? '<span class="badge badge-ok">true (graceful)</span>' : '<span class="badge badge-suppressed">false (hard cut)</span>'}</td>
        <td><button class="btn btn-danger btn-sm" data-clear-override="${escapeHtml(rule.film_id)}">Clear</button></td>
      `;
      overridesTableBody.appendChild(tr);
    });

    overridesTableBody.querySelectorAll('[data-clear-override]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const fid = btn.dataset.clearOverride;
        overridesData = removeRipcordOverride(overridesData, fid);
        renderOverridesTable();
        renderTimeline();
        showToast(`Cleared suppression for ${fid}`);
      });
    });
  }

  document.getElementById('btn-gen-secret').addEventListener('click', () => {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    rcSecret.value = hex;
    rcSecret.type = 'text';
    localStorage.setItem(SECRET_STORAGE_KEY, hex);
    showToast('Generated new station HMAC secret (saved locally)');
  });

  ripcordGenForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const filmId = rcFilmSelect.value;
    const film = (catalogData.films || []).find((f) => f.film_id === filmId);
    const secret = rcSecret.value.trim();
    if (!filmId || !secret) {
      showToast('Film ID and HMAC secret are required.');
      return;
    }

    localStorage.setItem(SECRET_STORAGE_KEY, secret);
    const nowUtc = Math.floor(Date.now() / 1000);
    const expDays = Number(rcExpiryDays.value) || 0;
    const expires_utc = expDays > 0 ? nowUtc + expDays * 86400 : 0;

    try {
      const { url } = await buildRipcordUrl(rcBaseUrl.value.trim(), secret, {
        film_id: filmId,
        title: film ? film.title : '',
        issued_utc: nowUtc,
        expires_utc
      });
      rcGeneratedUrl.textContent = url;
      btnOpenRcUrl.href = url;
      rcOutputBox.style.display = 'block';
      showToast(`Generated HMAC-signed ripcord link for ${filmId}`);
    } catch (err) {
      showToast(`Signing failed: ${err.message}`);
    }
  });

  document.getElementById('btn-copy-rc-url').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(rcGeneratedUrl.textContent);
      showToast('Copied signed ripcord URL');
    } catch (_) {
      showToast('Copy failed — select URL text manually');
    }
  });

  // =========================================================================
  // DATE NAVIGATION & IMPORT / EXPORT
  // =========================================================================
  function shiftGridDate(deltaDays) {
    const { startUtc } = getSelectedDayWindowUtc();
    gridDateInput.value = formatUtcIso(startUtc + deltaDays * 86400).slice(0, 10);
    renderTimeline();
  }

  gridDateInput.addEventListener('change', renderTimeline);
  document.getElementById('btn-date-prev').addEventListener('click', () => shiftGridDate(-1));
  document.getElementById('btn-date-next').addEventListener('click', () => shiftGridDate(1));

  document.getElementById('btn-export-schedule').addEventListener('click', () => {
    downloadJson(buildExportSchedulePayload(), 'schedule.json');
  });

  document.getElementById('btn-copy-schedule').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(buildExportSchedulePayload(), null, 2));
      showToast('Copied schedule.json to clipboard');
    } catch (_) {
      showToast('Clipboard copy unavailable');
    }
  });

  document.getElementById('btn-export-catalog').addEventListener('click', () => {
    downloadJson(catalogData, 'catalog.json');
  });

  document.getElementById('btn-export-audio').addEventListener('click', () => {
    downloadJson(audioData, 'standby_audio.json');
  });

  document.getElementById('btn-export-overrides').addEventListener('click', () => {
    downloadJson(overridesData, 'overrides.json');
  });

  function wireJsonImport(inputId, onLoad) {
    document.getElementById(inputId).addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = (ev) => {
        try {
          onLoad(JSON.parse(ev.target.result));
        } catch (err) {
          showToast(`Invalid JSON: ${err.message}`);
        }
        e.target.value = '';
      };
      reader.readAsText(file);
    });
  }

  wireJsonImport('import-schedule-input', (parsed) => {
    scheduleData = parsed;
    renderTimeline();
    showToast('Imported schedule.json');
  });
  wireJsonImport('import-catalog-input', (parsed) => {
    catalogData = parsed;
    renderCatalog();
    showToast('Imported catalog.json');
  });
  wireJsonImport('import-audio-input', (parsed) => {
    audioData = parsed;
    renderAudioPool();
    showToast('Imported standby_audio.json');
  });

  // =========================================================================
  // INITIAL BOOTSTRAP
  // =========================================================================
  async function loadInitialJson(path) {
    try {
      const res = await fetch(`${path}?_cb=${Date.now()}`, { cache: 'no-store' });
      if (res.ok) return await res.json();
    } catch (_) {}
    return null;
  }

  async function boot() {
    buildRuler();
    const defaultRipcordUrl = new URL('../ripcord.html', window.location.href).href;
    rcBaseUrl.value = defaultRipcordUrl;
    const savedSecret = localStorage.getItem(SECRET_STORAGE_KEY);
    if (savedSecret) rcSecret.value = savedSecret;

    const [sched, cat, aud, ovr] = await Promise.all([
      loadInitialJson('../schedule.json'),
      loadInitialJson('../catalog.json'),
      loadInitialJson('../standby_audio.json'),
      loadInitialJson('../overrides.json')
    ]);

    if (sched && Array.isArray(sched.programs)) scheduleData = sched;
    if (cat && Array.isArray(cat.films)) catalogData = cat;
    if (aud && Array.isArray(aud.tracks)) audioData = aud;
    if (ovr && Array.isArray(ovr.suppressed)) overridesData = ovr;

    const progs = normalizeSchedulePrograms(scheduleData);
    gridDateInput.value = progs.length > 0
      ? formatUtcIso(progs[0].start_utc).slice(0, 10)
      : new Date().toISOString().slice(0, 10);

    snapPinToNextWholeHour();
    renderCatalog();
    renderAudioPool();
    renderOverridesTable();
    renderTimeline();
  }

  boot();
});
