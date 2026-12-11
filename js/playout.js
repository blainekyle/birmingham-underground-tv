/**
 * Birmingham Underground Television (BUT)
 * Linear Broadcast Playout Client
 *
 * Traffic-vs.-Playout Architecture:
 * - Reads static absolute wall-clock manifest (schedule.json)
 * - Polls ripcord override layer (overrides.json) before loading any media asset & every 15s
 * - Enforces Strict Schedule Locking (never shifts downstream start_utc forward)
 * - Engages Music-Over-Logo Standby Slate during gaps, suppressions, or early finishes
 * - Drives non-destructive Secondary Events: toggleable BUT corner bug + automated lower-third chyrons
 */

import {
  resolvePlayoutState,
  normalizeSchedulePrograms,
  isProgramSuppressed,
  formatCountdownHHMMSS,
  computeChyronState
} from './scheduler.js';
import { StandbyAudioPool } from './standby-audio.js';

const SCHEDULE_URL = 'schedule.json';
const OVERRIDES_URL = 'overrides.json';
const STANDBY_AUDIO_URL = 'standby_audio.json';
const LOCAL_OVERRIDES_KEY = 'but_local_overrides_preview';
const BUG_PREF_KEY = 'but_corner_bug_enabled';

const OVERRIDE_POLL_MS = 15000;
const SCHEDULE_POLL_MS = 60000;
const DRIFT_TOLERANCE_SEC = 2.5;

document.addEventListener('DOMContentLoaded', () => {
  // DOM References
  const mainVideo = document.getElementById('main-video');
  const spartanVideo = document.getElementById('spartan-video');
  const leanInView = document.getElementById('lean-in-view');
  const exitLeanInBtn = document.getElementById('exit-lean-in');
  const leanInBtn = document.getElementById('lean-in-btn');

  const statusPill = document.getElementById('status-pill');
  const statusPillLabel = document.getElementById('status-pill-label');
  const wallClockEl = document.getElementById('wall-clock');
  const localOverrideBanner = document.getElementById('local-override-banner');

  const ctrlMute = document.getElementById('ctrl-mute');
  const ctrlBug = document.getElementById('ctrl-bug');
  const ctrlInfo = document.getElementById('ctrl-info');

  // Standby Slate DOM
  const standbySlate = document.getElementById('standby-slate');
  const standbySignalTag = document.getElementById('standby-signal-tag');
  const standbyCountdownLine = document.getElementById('standby-countdown-line');
  const standbyNextMeta = document.getElementById('standby-next-meta');
  const standbyAudioBug = document.getElementById('standby-audio-bug');
  const standbyAudioText = document.getElementById('standby-audio-text');
  const standbyClockBug = document.getElementById('standby-clock-bug');
  const standbyAudioUnlock = document.getElementById('standby-audio-unlock');

  // Secondary Event Overlays (main + lean-in mirrors)
  const cornerBugs = [
    document.getElementById('but-corner-bug-main'),
    document.getElementById('but-corner-bug-spartan')
  ].filter(Boolean);

  const chyrons = [
    {
      root: document.getElementById('but-chyron-main'),
      kicker: document.getElementById('chyron-kicker-main'),
      title: document.getElementById('chyron-title-main'),
      credits: document.getElementById('chyron-credits-main')
    },
    {
      root: document.getElementById('but-chyron-spartan'),
      kicker: document.getElementById('chyron-kicker-spartan'),
      title: document.getElementById('chyron-title-spartan'),
      credits: document.getElementById('chyron-credits-spartan')
    }
  ].filter((c) => c.root);

  // Floor status & Info drawer
  const nowLabel = document.getElementById('floor-now-label');
  const nowTitle = document.getElementById('floor-now-title');
  const nowMeta = document.getElementById('floor-now-meta');
  const nextTitle = document.getElementById('floor-next-title');
  const nextMeta = document.getElementById('floor-next-meta');

  const infoDrawer = document.getElementById('info-drawer');
  const infoTitle = document.getElementById('info-title');
  const infoMetaRow = document.getElementById('info-meta-row');
  const infoSynopsis = document.getElementById('info-synopsis');
  const timelineCurrent = document.getElementById('timeline-current');
  const timelineRemaining = document.getElementById('timeline-remaining');
  const timelineBar = document.getElementById('timeline-bar');
  const upcomingList = document.getElementById('upcoming-list');

  // Playout State
  let networkTimeOffsetMs = 0;
  let scheduleData = { programs: [] };
  let overridesData = { suppressed: [] };
  let activeVideo = mainVideo;
  let activeSession = null; // { film_id, slot_start_utc, started_utc, ended_early }
  let currentMode = 'standby'; // 'program' | 'standby'
  let isLoadingAsset = false;
  let cornerBugEnabled = localStorage.getItem(BUG_PREF_KEY) !== 'false';
  let infoHideTimer = null;
  let leanInInvokedFullscreen = false;
  let isMuted = false;

  // Standby Audio Pool instance
  const standbyAudio = new StandbyAudioPool({
    volume: 0.72,
    onTrackChange: (track) => {
      if (track) {
        standbyAudioText.textContent = `♪ ${track.title} — ${track.artist}`;
      } else {
        standbyAudioText.textContent = '♪ Birmingham Underground Standby Pool';
      }
    }
  });

  // =========================================================================
  // CLOCK SYNCHRONIZATION
  // =========================================================================
  async function syncNetworkTime() {
    try {
      const startReq = Date.now();
      const res = await fetch('https://timeapi.io/api/time/current/zone?timeZone=UTC', {
        cache: 'no-store'
      });
      if (res.ok) {
        const data = await res.json();
        const serverMs = new Date(`${data.dateTime}Z`).getTime();
        if (Number.isFinite(serverMs)) {
          const rtt = Date.now() - startReq;
          networkTimeOffsetMs = (serverMs + rtt / 2) - Date.now();
          console.log(`[BUT Clock] Synced via TimeAPI: offset ${Math.round(networkTimeOffsetMs)}ms`);
        }
      }
    } catch (_) {
      console.warn('[BUT Clock] TimeAPI unavailable; using local UTC wall clock.');
    }
  }

  function getNowUtcFloat() {
    return (Date.now() + networkTimeOffsetMs) / 1000;
  }

  function formatUtcClock(utcSec) {
    const d = new Date(utcSec * 1000);
    return d.toISOString().slice(11, 19) + ' UTC';
  }

  function formatLocalSlotTime(utcSec) {
    const d = new Date(utcSec * 1000);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function formatMediaTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    if (h > 0) {
      return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    }
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  // =========================================================================
  // MANIFEST & OVERRIDE POLLING
  // =========================================================================
  async function fetchJsonNoCache(url) {
    const sep = url.includes('?') ? '&' : '?';
    const res = await fetch(`${url}${sep}_cb=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status} loading ${url}`);
    return res.json();
  }

  function mergeLocalPreviewOverrides(remoteOverrides) {
    const base = remoteOverrides && Array.isArray(remoteOverrides.suppressed)
      ? [...remoteOverrides.suppressed]
      : [];
    try {
      const rawLocal = localStorage.getItem(LOCAL_OVERRIDES_KEY);
      if (!rawLocal) {
        localOverrideBanner.style.display = 'none';
        return { suppressed: base };
      }
      const parsed = JSON.parse(rawLocal);
      if (parsed && Array.isArray(parsed.suppressed) && parsed.suppressed.length > 0) {
        localOverrideBanner.style.display = 'inline-block';
        const byFilm = new Map(base.map((r) => [r.film_id, r]));
        for (const r of parsed.suppressed) {
          if (r && r.film_id) byFilm.set(r.film_id, r);
        }
        return { suppressed: Array.from(byFilm.values()) };
      }
    } catch (_) {}
    localOverrideBanner.style.display = 'none';
    return { suppressed: base };
  }

  async function refreshOverrides() {
    try {
      const remote = await fetchJsonNoCache(OVERRIDES_URL);
      overridesData = mergeLocalPreviewOverrides(remote);
    } catch (err) {
      console.warn('[BUT Overrides] Could not fetch overrides.json:', err.message);
      overridesData = mergeLocalPreviewOverrides(overridesData);
    }
    return overridesData;
  }

  async function refreshSchedule() {
    try {
      const data = await fetchJsonNoCache(SCHEDULE_URL);
      if (data && Array.isArray(data.programs)) {
        scheduleData = data;
      }
    } catch (err) {
      console.warn('[BUT Schedule] Could not fetch schedule.json:', err.message);
    }
  }

  async function refreshStandbyAudioPool() {
    try {
      const data = await fetchJsonNoCache(STANDBY_AUDIO_URL);
      standbyAudio.setPool(data);
    } catch (err) {
      console.warn('[BUT Standby Audio] Could not fetch standby_audio.json:', err.message);
    }
  }

  // =========================================================================
  // SECONDARY EVENTS (CORNER BUG & LOWER-THIRD CHYRON)
  // =========================================================================
  function syncCornerBugVisibility() {
    const show = cornerBugEnabled && currentMode === 'program';
    for (const el of cornerBugs) {
      el.classList.toggle('visible', show);
    }
    ctrlBug.textContent = cornerBugEnabled ? 'Bug: On' : 'Bug: Off';
    ctrlBug.classList.toggle('active', cornerBugEnabled);
  }

  function updateChyronOverlay(program, offsetSec) {
    if (!program || currentMode !== 'program') {
      for (const c of chyrons) c.root.classList.remove('visible');
      return;
    }

    const state = computeChyronState(program, offsetSec);
    for (const c of chyrons) {
      if (state.visible) {
        c.kicker.textContent = state.phase === 'outro'
          ? 'YOU ARE WATCHING · BIRMINGHAM UNDERGROUND TV'
          : 'NOW AIRING · BIRMINGHAM UNDERGROUND TV';
        c.title.textContent = program.title;
        const yearPart = program.year ? ` (${program.year})` : '';
        const dirPart = program.director ? `Dir. ${program.director}${yearPart}` : '';
        const handleHtml = program.credits_handle
          ? `<span class="chyron-handle">${escapeHtml(program.credits_handle)}</span>`
          : '';
        c.credits.innerHTML = `${escapeHtml(dirPart)}${handleHtml}`;
        c.root.classList.add('visible');
      } else {
        c.root.classList.remove('visible');
      }
    }
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // =========================================================================
  // STANDBY SLATE & PROGRAM PLAYOUT TRANSITIONS
  // =========================================================================
  function enterStandbyMode(state) {
    const wasProgram = currentMode === 'program';
    currentMode = 'standby';

    if (wasProgram || !mainVideo.paused || !spartanVideo.paused) {
      mainVideo.pause();
      spartanVideo.pause();
      mainVideo.removeAttribute('src');
      spartanVideo.removeAttribute('src');
      mainVideo.load();
      spartanVideo.load();
    }

    standbySlate.classList.remove('hidden');
    statusPill.classList.remove('on-air');
    statusPillLabel.textContent = 'STANDBY';
    syncCornerBugVisibility();
    updateChyronOverlay(null, 0);

    if (state.reason === 'suppressed') {
      standbySignalTag.textContent = 'STANDBY SLATE · PROGRAMMING HELD';
    } else if (state.reason === 'early_finish') {
      standbySignalTag.textContent = 'STANDBY SLATE · INTERMISSION';
    } else {
      standbySignalTag.textContent = 'STANDBY SLATE · BIRMINGHAM UNDERGROUND TV';
    }

    standbyAudio.setMuted(isMuted);
    standbyAudio.start().catch(() => {
      standbyAudioUnlock.style.display = 'inline-flex';
    });
  }

  async function startProgramSlot(program) {
    if (isLoadingAsset) return;
    isLoadingAsset = true;

    try {
      // Mandatory fresh overrides.json check immediately before loading ANY media asset
      await refreshOverrides();
      const nowFloat = getNowUtcFloat();
      const postCheck = resolvePlayoutState(scheduleData, overridesData, nowFloat, activeSession);

      if (
        postCheck.mode !== 'program' ||
        !postCheck.activeProgram ||
        postCheck.activeProgram.film_id !== program.film_id ||
        postCheck.activeProgram.start_utc !== program.start_utc
      ) {
        enterStandbyMode(postCheck);
        return;
      }

      // Transition cleanly out of Standby Slate
      standbyAudio.stop();
      currentMode = 'program';
      activeSession = {
        film_id: program.film_id,
        slot_start_utc: program.start_utc,
        started_utc: Math.floor(nowFloat),
        ended_early: false
      };

      standbySlate.classList.add('hidden');
      statusPill.classList.add('on-air');
      statusPillLabel.textContent = 'ON AIR';
      syncCornerBugVisibility();

      const targetOffset = Math.max(0, nowFloat - program.start_utc);
      mainVideo.src = program.media_url;
      spartanVideo.src = program.media_url;
      mainVideo.muted = isMuted;
      spartanVideo.muted = isMuted;

      const seekAndPlay = async (vid) => {
        try {
          if (targetOffset > 0 && (!vid.duration || targetOffset < vid.duration)) {
            vid.currentTime = targetOffset;
          }
        } catch (_) {}
        try {
          await vid.play();
        } catch (_) {
          // Autoplay fallback: mute and start playback
          isMuted = true;
          mainVideo.muted = true;
          spartanVideo.muted = true;
          standbyAudio.setMuted(true);
          ctrlMute.textContent = 'Sound Off';
          await vid.play().catch((err) => console.error('[BUT Playout] Video play error:', err));
        }
      };

      activeVideo.onloadedmetadata = () => {
        seekAndPlay(activeVideo);
      };
      activeVideo.load();
    } finally {
      isLoadingAsset = false;
    }
  }

  function updateStandbyCountdownUI(state) {
    const nowFloat = getNowUtcFloat();
    standbyClockBug.textContent = formatUtcClock(nowFloat);

    if (state.nextProgram) {
      const countdownStr = formatCountdownHHMMSS(state.secondsToNext);
      standbyCountdownLine.textContent = `NEXT PROGRAM: ${state.nextProgram.title} IN ${countdownStr}`;
      const localStart = formatLocalSlotTime(state.nextProgram.start_utc);
      const utcStart = formatUtcClock(state.nextProgram.start_utc);
      standbyNextMeta.textContent =
        `Dir. ${state.nextProgram.director} (${state.nextProgram.year || 'Indie'}) · Scheduled ${localStart} (${utcStart})`;
    } else {
      standbyCountdownLine.textContent = 'NEXT PROGRAM: STANDING BY FOR NEXT SCHEDULED BLOCK';
      standbyNextMeta.textContent = 'Check admin/traffic.html to pin upcoming broadcasts.';
    }

    // Smooth 5-second audio fade-out leading into next scheduled program
    standbyAudio.updateProgramCountdown(state.secondsToNext);
    const isFading = state.secondsToNext !== null && state.secondsToNext <= 5;
    standbyAudioBug.classList.toggle('fading', isFading);
  }

  function updateFloorAndInfoUI(state) {
    const nowFloat = getNowUtcFloat();
    wallClockEl.textContent = formatUtcClock(nowFloat);

    if (state.mode === 'program' && state.activeProgram) {
      const prog = state.activeProgram;
      nowLabel.textContent = state.finishingGracefully ? 'ON AIR (FINISHING SLOT):' : 'ON AIR:';
      nowTitle.textContent = prog.title;
      const pinTag = prog.manual_pin ? ' · PINNED' : '';
      nowMeta.textContent =
        `Dir. ${prog.director}${prog.year ? ` (${prog.year})` : ''}${prog.credits_handle ? ` · ${prog.credits_handle}` : ''}${pinTag}`;

      infoTitle.textContent = `${prog.title}${prog.year ? ` (${prog.year})` : ''}`;
      infoMetaRow.innerHTML = [
        `<span>ID: ${escapeHtml(prog.film_id)}</span>`,
        `<span>Director: ${escapeHtml(prog.director)}</span>`,
        prog.credits_handle ? `<span>Handle: ${escapeHtml(prog.credits_handle)}</span>` : '',
        `<span>Slot: ${formatLocalSlotTime(prog.start_utc)}–${formatLocalSlotTime(prog.end_utc)}</span>`,
        `<span>${prog.manual_pin ? 'Manual Pin' : 'Standard Grid'}</span>`
      ].filter(Boolean).join('');
      infoSynopsis.textContent = prog.synopsis || 'Independent broadcast presentation on Birmingham Underground Television.';

      const dur = prog.runtime_sec || (prog.end_utc - prog.start_utc);
      const elapsed = Math.min(dur, state.offsetSec);
      const rem = Math.max(0, dur - elapsed);
      timelineCurrent.textContent = formatMediaTime(elapsed);
      timelineRemaining.textContent = `-${formatMediaTime(rem)}`;
      timelineBar.style.width = `${dur > 0 ? Math.min(100, (elapsed / dur) * 100) : 0}%`;
    } else {
      nowLabel.textContent = 'ON STANDBY:';
      nowTitle.textContent = 'BUT Music-Over-Logo Standby Slate';
      const track = standbyAudio.getCurrentTrack();
      nowMeta.textContent = track
        ? `♪ ${track.title} — ${track.artist}`
        : 'Birmingham Underground Television';

      infoTitle.textContent = 'BUT Standby Slate';
      infoMetaRow.innerHTML = `<span>Reason: ${escapeHtml(state.reason || 'gap')}</span><span>Strict Schedule Locking Active</span>`;
      infoSynopsis.textContent =
        'Broadcast is currently in an unscheduled gap or held slot. Downstream start_utc times remain strictly locked.';
      timelineCurrent.textContent = '--:--';
      timelineRemaining.textContent = state.secondsToNext !== null
        ? `-${formatCountdownHHMMSS(state.secondsToNext)}`
        : '--:--:--';
      timelineBar.style.width = '0%';
    }

    if (state.nextProgram) {
      nextTitle.textContent = state.nextProgram.title;
      nextMeta.textContent =
        `${formatLocalSlotTime(state.nextProgram.start_utc)} (${formatUtcClock(state.nextProgram.start_utc)}) · IN ${formatCountdownHHMMSS(state.secondsToNext)}`;
    } else {
      nextTitle.textContent = 'No Upcoming Pinned Programs';
      nextMeta.textContent = 'Standby Slate continues indefinitely';
    }

    // Populate upcoming schedule preview in Info Drawer
    if (infoDrawer.style.display === 'block') {
      const programs = normalizeSchedulePrograms(scheduleData)
        .filter((p) => p.end_utc > nowFloat)
        .slice(0, 5);
      upcomingList.innerHTML = programs.map((p) => {
        const sup = isProgramSuppressed(p, overridesData, Math.max(nowFloat, p.start_utc), activeSession);
        const cls = sup.suppressed ? ' class="suppressed-row"' : '';
        const statusTxt = sup.suppressed ? ' [SUPPRESSED]' : (p.manual_pin ? ' [PIN]' : '');
        return `<li${cls}><span>${escapeHtml(p.title)}${statusTxt}</span><span>${formatLocalSlotTime(p.start_utc)} (${formatUtcClock(p.start_utc)})</span></li>`;
      }).join('') || '<li><span>No programs scheduled</span><span>—</span></li>';
    }
  }

  // =========================================================================
  // MASTER 1HZ BROADCAST CLOCK TICK
  // =========================================================================
  function tickBroadcastClock() {
    const nowFloat = getNowUtcFloat();
    const state = resolvePlayoutState(scheduleData, overridesData, nowFloat, activeSession);

    if (state.mode === 'standby') {
      if (currentMode !== 'standby') {
        enterStandbyMode(state);
      }
      updateStandbyCountdownUI(state);
    } else if (state.mode === 'program' && state.activeProgram) {
      const prog = state.activeProgram;
      const isSameSlot =
        currentMode === 'program' &&
        activeSession &&
        activeSession.film_id === prog.film_id &&
        activeSession.slot_start_utc === prog.start_utc;

      if (!isSameSlot) {
        startProgramSlot(prog);
      } else {
        // Drift re-sync & secondary chyron checks
        if (activeVideo && !activeVideo.paused && activeVideo.readyState >= 2) {
          const drift = Math.abs(activeVideo.currentTime - state.offsetSec);
          if (drift > DRIFT_TOLERANCE_SEC && (!activeVideo.duration || state.offsetSec < activeVideo.duration - 1)) {
            console.log(`[BUT Sync] Correcting drift of ${drift.toFixed(2)}s`);
            try {
              activeVideo.currentTime = state.offsetSec;
            } catch (_) {}
          }
        }
        updateChyronOverlay(prog, state.offsetSec);
      }
    }

    updateFloorAndInfoUI(state);
  }

  // Early-finish handler: strict schedule locking engages Standby Slate until next locked start_utc
  function handleMediaEnded() {
    if (currentMode === 'program' && activeSession) {
      activeSession.ended_early = true;
      tickBroadcastClock();
    }
  }

  mainVideo.addEventListener('ended', handleMediaEnded);
  spartanVideo.addEventListener('ended', handleMediaEnded);

  // =========================================================================
  // USER CONTROLS, LEAN-IN FULLSCREEN, KEYBOARD & GAMEPAD
  // =========================================================================
  function toggleMute() {
    isMuted = !isMuted;
    mainVideo.muted = isMuted;
    spartanVideo.muted = isMuted;
    standbyAudio.setMuted(isMuted);
    ctrlMute.textContent = isMuted ? 'Sound Off' : 'Sound On';
  }

  function toggleCornerBug() {
    cornerBugEnabled = !cornerBugEnabled;
    localStorage.setItem(BUG_PREF_KEY, String(cornerBugEnabled));
    syncCornerBugVisibility();
  }

  function toggleInfo() {
    clearTimeout(infoHideTimer);
    if (infoDrawer.style.display === 'block' && infoDrawer.style.opacity === '1') {
      infoDrawer.style.opacity = '0';
      setTimeout(() => { infoDrawer.style.display = 'none'; }, 250);
    } else {
      infoDrawer.style.display = 'block';
      tickBroadcastClock();
      setTimeout(() => { infoDrawer.style.opacity = '1'; }, 10);
      infoHideTimer = setTimeout(() => {
        infoDrawer.style.opacity = '0';
        setTimeout(() => { infoDrawer.style.display = 'none'; }, 250);
      }, 12000);
    }
  }

  function enterLeanInMode() {
    const pos = activeVideo.currentTime || 0;
    const wasPlaying = currentMode === 'program' && !activeVideo.paused;
    mainVideo.pause();
    leanInView.style.display = 'block';
    activeVideo = spartanVideo;
    if (currentMode === 'program') {
      try { activeVideo.currentTime = pos; } catch (_) {}
      if (wasPlaying) activeVideo.play().catch(() => {});
    }
    if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
      document.documentElement.requestFullscreen()
        .then(() => { leanInInvokedFullscreen = true; })
        .catch(() => { leanInInvokedFullscreen = false; });
    }
    exitLeanInBtn.focus();
  }

  function exitLeanInMode() {
    const pos = activeVideo.currentTime || 0;
    const wasPlaying = currentMode === 'program' && !activeVideo.paused;
    spartanVideo.pause();
    leanInView.style.display = 'none';
    activeVideo = mainVideo;
    if (currentMode === 'program') {
      try { activeVideo.currentTime = pos; } catch (_) {}
      if (wasPlaying) activeVideo.play().catch(() => {});
    }
    if (document.fullscreenElement && leanInInvokedFullscreen) {
      document.exitFullscreen().catch(() => {});
    }
    leanInInvokedFullscreen = false;
    leanInBtn.focus();
  }

  standbyAudioUnlock.addEventListener('click', () => {
    standbyAudioUnlock.style.display = 'none';
    isMuted = false;
    ctrlMute.textContent = 'Sound On';
    standbyAudio.setMuted(false);
    standbyAudio.stop();
    standbyAudio.start();
  });

  ctrlMute.addEventListener('click', toggleMute);
  ctrlBug.addEventListener('click', toggleCornerBug);
  ctrlInfo.addEventListener('click', toggleInfo);
  leanInBtn.addEventListener('click', enterLeanInMode);
  exitLeanInBtn.addEventListener('click', exitLeanInMode);

  window.addEventListener('storage', (e) => {
    if (e.key === LOCAL_OVERRIDES_KEY) {
      refreshOverrides().then(() => tickBroadcastClock());
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
    switch (e.key) {
      case 'm':
      case 'M':
        toggleMute();
        break;
      case 'b':
      case 'B':
        toggleCornerBug();
        break;
      case 'i':
      case 'I':
        toggleInfo();
        break;
      case 'f':
      case 'F':
        e.preventDefault();
        if (leanInView.style.display === 'block') exitLeanInMode();
        else enterLeanInMode();
        break;
      case 'Escape':
        if (leanInView.style.display === 'block') {
          exitLeanInMode();
        } else if (infoDrawer.style.display === 'block') {
          infoDrawer.style.opacity = '0';
          setTimeout(() => { infoDrawer.style.display = 'none'; }, 250);
        }
        break;
    }
  });

  // Gamepad support (preserving TV remote UX)
  const prevGamepadButtons = {};
  function pollGamepads() {
    const gamepads = navigator.getGamepads ? navigator.getGamepads() : [];
    for (const gp of gamepads) {
      if (!gp) continue;
      const wasJustPressed = (index) => {
        const key = `${gp.index}-${index}`;
        const pressed = Boolean(gp.buttons[index] && (gp.buttons[index].pressed || gp.buttons[index].value > 0.5));
        const just = pressed && !prevGamepadButtons[key];
        prevGamepadButtons[key] = pressed;
        return just;
      };
      if (wasJustPressed(2)) toggleInfo();
      if (wasJustPressed(3)) toggleMute();
      if (wasJustPressed(8)) {
        if (leanInView.style.display === 'block') exitLeanInMode();
        else enterLeanInMode();
      }
      if (wasJustPressed(1)) {
        if (leanInView.style.display === 'block') exitLeanInMode();
        else if (infoDrawer.style.display === 'block') toggleInfo();
      }
    }
    requestAnimationFrame(pollGamepads);
  }
  requestAnimationFrame(pollGamepads);

  // =========================================================================
  // BOOTSTRAP
  // =========================================================================
  async function boot() {
    syncCornerBugVisibility();
    await Promise.all([
      syncNetworkTime(),
      refreshSchedule(),
      refreshOverrides(),
      refreshStandbyAudioPool()
    ]);

    tickBroadcastClock();
    setInterval(tickBroadcastClock, 1000);
    setInterval(async () => {
      await refreshOverrides();
      tickBroadcastClock();
    }, OVERRIDE_POLL_MS);
    setInterval(refreshSchedule, SCHEDULE_POLL_MS);
  }

  boot();
});
