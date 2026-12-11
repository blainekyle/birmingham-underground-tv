/**
 * Birmingham Underground Television (BUT)
 * Fixed-Grid Schedule Manifest & Override Resolution Engine
 *
 * Pure ES module (browser + Node.js compatible).
 * Enforces Strict Schedule Locking: downstream start_utc times are NEVER
 * shifted forward when a slot is suppressed or finishes early.
 */

export const CHYRON_INTRO_START_SEC = 15;
export const CHYRON_OUTRO_BEFORE_END_SEC = 30;
export const CHYRON_DISPLAY_DURATION_SEC = 10;

/**
 * Normalize a timestamp (UTC epoch seconds, milliseconds, or ISO-8601 string)
 * to integer UTC epoch seconds.
 * @param {number|string|Date|null|undefined} value
 * @returns {number|null}
 */
export function toUtcSeconds(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    // Heuristic: values > 1e12 are milliseconds
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      return num > 1e12 ? Math.floor(num / 1000) : Math.floor(num);
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
  }
  return null;
}

/**
 * Normalize a single program entry from schedule.json without mutating input.
 * @param {object} raw
 * @returns {object|null}
 */
export function normalizeProgram(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const start_utc = toUtcSeconds(raw.start_utc);
  const runtime_sec = Number.isFinite(Number(raw.runtime_sec))
    ? Math.max(0, Math.round(Number(raw.runtime_sec)))
    : null;
  let end_utc = toUtcSeconds(raw.end_utc);
  if (start_utc === null) return null;
  if (end_utc === null && runtime_sec !== null) {
    end_utc = start_utc + runtime_sec;
  }
  if (end_utc === null || end_utc <= start_utc) return null;

  return {
    film_id: String(raw.film_id || ''),
    title: String(raw.title || 'Untitled Program'),
    director: String(raw.director || 'Unknown Director'),
    year: raw.year !== undefined && raw.year !== null ? Number(raw.year) : null,
    credits_handle: String(raw.credits_handle || ''),
    runtime_sec: runtime_sec !== null ? runtime_sec : (end_utc - start_utc),
    media_url: String(raw.media_url || ''),
    synopsis: String(raw.synopsis || ''),
    start_utc,
    end_utc,
    manual_pin: Boolean(raw.manual_pin)
  };
}

/**
 * Normalize and sort all valid programs from a schedule manifest.
 * Never alters start_utc or end_utc values (Strict Schedule Locking).
 * @param {object|Array} schedule
 * @returns {Array<object>}
 */
export function normalizeSchedulePrograms(schedule) {
  const list = Array.isArray(schedule)
    ? schedule
    : (schedule && Array.isArray(schedule.programs) ? schedule.programs : []);
  return list
    .map(normalizeProgram)
    .filter(Boolean)
    .sort((a, b) => a.start_utc - b.start_utc || a.end_utc - b.end_utc);
}

/**
 * Normalize suppression rules from overrides.json.
 * @param {object|null|undefined} overrides
 * @returns {Array<{film_id: string, effective_after_utc: number, allow_finish_if_active: boolean}>}
 */
export function normalizeOverrides(overrides) {
  if (!overrides || !Array.isArray(overrides.suppressed)) return [];
  return overrides.suppressed
    .filter((entry) => entry && entry.film_id)
    .map((entry) => {
      const eff = toUtcSeconds(entry.effective_after_utc);
      return {
        film_id: String(entry.film_id),
        effective_after_utc: eff !== null ? eff : 0,
        allow_finish_if_active: Boolean(entry.allow_finish_if_active)
      };
    });
}

/**
 * Evaluate whether a scheduled program is suppressed at a given UTC timestamp.
 *
 * Respects `allow_finish_if_active`: if the playout client already started
 * playing this exact slot BEFORE `effective_after_utc`, playback is allowed
 * to finish gracefully.
 *
 * @param {object} program - Normalized program with film_id & start_utc
 * @param {object|null} overrides - Raw or normalized overrides.json payload
 * @param {number} nowUtcSec - Current synchronized UTC epoch seconds
 * @param {object|null} [activeSession] - { film_id, slot_start_utc, started_utc }
 * @returns {{ suppressed: boolean, finishingGracefully: boolean, rule: object|null }}
 */
export function isProgramSuppressed(program, overrides, nowUtcSec, activeSession = null) {
  if (!program || !program.film_id) {
    return { suppressed: false, finishingGracefully: false, rule: null };
  }
  const now = toUtcSeconds(nowUtcSec);
  if (now === null) {
    return { suppressed: false, finishingGracefully: false, rule: null };
  }

  const rules = normalizeOverrides(overrides).filter((r) => r.film_id === program.film_id);
  if (rules.length === 0) {
    return { suppressed: false, finishingGracefully: false, rule: null };
  }

  let gracefulRule = null;
  for (const rule of rules) {
    if (now < rule.effective_after_utc) {
      continue;
    }

    const isActivelyPlayingBeforeCutoff =
      rule.allow_finish_if_active === true &&
      activeSession &&
      activeSession.film_id === program.film_id &&
      toUtcSeconds(activeSession.slot_start_utc) === program.start_utc &&
      toUtcSeconds(activeSession.started_utc) !== null &&
      toUtcSeconds(activeSession.started_utc) < rule.effective_after_utc;

    if (isActivelyPlayingBeforeCutoff) {
      gracefulRule = rule;
      continue;
    }

    return { suppressed: true, finishingGracefully: false, rule };
  }

  if (gracefulRule) {
    return { suppressed: false, finishingGracefully: true, rule: gracefulRule };
  }

  return { suppressed: false, finishingGracefully: false, rule: null };
}

/**
 * Find the earliest upcoming program (`start_utc > afterUtcSec`) that will NOT
 * be suppressed at its scheduled `start_utc`.
 *
 * @param {Array<object>} programs - Normalized programs
 * @param {object|null} overrides - overrides.json payload
 * @param {number} afterUtcSec - Reference UTC timestamp in seconds
 * @returns {object|null}
 */
export function findNextValidProgram(programs, overrides, afterUtcSec) {
  const after = toUtcSeconds(afterUtcSec);
  if (after === null) return null;
  const sorted = [...programs].sort((a, b) => a.start_utc - b.start_utc);

  for (const prog of sorted) {
    if (prog.start_utc <= after) continue;
    const status = isProgramSuppressed(prog, overrides, prog.start_utc, null);
    if (!status.suppressed) {
      return prog;
    }
  }
  return null;
}

/**
 * Resolve the exact linear playout state at `nowUtcSec`.
 * Enforces Strict Schedule Locking: gaps, suppressions, and early finishes
 * ALWAYS engage the Standby Slate and NEVER pull future slots forward.
 *
 * @param {object|Array} schedule - schedule.json payload
 * @param {object|null} overrides - overrides.json payload
 * @param {number} nowUtcSec - Synchronized UTC wall-clock time in seconds (float allowed for sub-second seeking)
 * @param {object|null} [activeSession] - { film_id, slot_start_utc, started_utc, ended_early }
 * @returns {object}
 */
export function resolvePlayoutState(schedule, overrides, nowUtcSec, activeSession = null) {
  const nowFloat = typeof nowUtcSec === 'number' && Number.isFinite(nowUtcSec)
    ? (nowUtcSec > 1e12 ? nowUtcSec / 1000 : nowUtcSec)
    : toUtcSeconds(nowUtcSec);

  const nowSec = Math.floor(nowFloat);
  const programs = normalizeSchedulePrograms(schedule);
  const nextProgram = findNextValidProgram(programs, overrides, nowFloat);
  const secondsToNext = nextProgram ? Math.max(0, nextProgram.start_utc - nowFloat) : null;

  // Prefer manually pinned slot if two slots ever overlap at nowFloat
  const matchingSlots = programs.filter(
    (p) => p.start_utc <= nowFloat && nowFloat < p.end_utc
  );
  const activeSlot = matchingSlots.find((p) => p.manual_pin) || matchingSlots[0] || null;

  if (!activeSlot) {
    return {
      mode: 'standby',
      reason: 'gap',
      activeProgram: null,
      suppressedProgram: null,
      finishingGracefully: false,
      offsetSec: 0,
      remainingSec: 0,
      nextProgram,
      secondsToNext
    };
  }

  // If media ended early before slot end_utc, fall back to Standby Slate
  // rather than shifting the next pinned block forward.
  if (
    activeSession &&
    activeSession.ended_early === true &&
    activeSession.film_id === activeSlot.film_id &&
    toUtcSeconds(activeSession.slot_start_utc) === activeSlot.start_utc
  ) {
    return {
      mode: 'standby',
      reason: 'early_finish',
      activeProgram: null,
      suppressedProgram: null,
      finishingGracefully: false,
      offsetSec: 0,
      remainingSec: 0,
      nextProgram,
      secondsToNext
    };
  }

  const suppression = isProgramSuppressed(activeSlot, overrides, nowSec, activeSession);
  if (suppression.suppressed) {
    return {
      mode: 'standby',
      reason: 'suppressed',
      activeProgram: null,
      suppressedProgram: activeSlot,
      suppressionRule: suppression.rule,
      finishingGracefully: false,
      offsetSec: 0,
      remainingSec: 0,
      nextProgram,
      secondsToNext
    };
  }

  const offsetSec = Math.max(0, nowFloat - activeSlot.start_utc);
  const remainingSec = Math.max(0, activeSlot.end_utc - nowFloat);

  return {
    mode: 'program',
    reason: suppression.finishingGracefully ? 'finishing_gracefully' : 'scheduled',
    activeProgram: activeSlot,
    suppressedProgram: null,
    suppressionRule: suppression.rule,
    finishingGracefully: suppression.finishingGracefully,
    offsetSec,
    remainingSec,
    nextProgram,
    secondsToNext
  };
}

/**
 * Compute explicit Standby Slate gap windows within [windowStartUtc, windowEndUtc].
 * Used by the Traffic Scheduler visual timeline grid.
 *
 * @param {Array<object>} programs
 * @param {number} windowStartUtc
 * @param {number} windowEndUtc
 * @returns {Array<{start_utc: number, end_utc: number, duration_sec: number}>}
 */
export function detectScheduleGaps(programs, windowStartUtc, windowEndUtc) {
  const start = toUtcSeconds(windowStartUtc);
  const end = toUtcSeconds(windowEndUtc);
  if (start === null || end === null || end <= start) return [];

  const normalized = normalizeSchedulePrograms(programs).filter(
    (p) => p.end_utc > start && p.start_utc < end
  );

  const gaps = [];
  let cursor = start;

  for (const prog of normalized) {
    const clampedStart = Math.max(start, prog.start_utc);
    const clampedEnd = Math.min(end, prog.end_utc);
    if (clampedStart > cursor) {
      gaps.push({
        start_utc: cursor,
        end_utc: clampedStart,
        duration_sec: clampedStart - cursor
      });
    }
    if (clampedEnd > cursor) {
      cursor = clampedEnd;
    }
  }

  if (cursor < end) {
    gaps.push({
      start_utc: cursor,
      end_utc: end,
      duration_sec: end - cursor
    });
  }

  return gaps;
}

/**
 * Find any overlapping pairs of scheduled programs.
 * @param {Array<object>} programs
 * @returns {Array<{a: object, b: object}>}
 */
export function findOverlaps(programs) {
  const sorted = normalizeSchedulePrograms(programs);
  const overlaps = [];
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      if (sorted[j].start_utc < sorted[i].end_utc) {
        overlaps.push({ a: sorted[i], b: sorted[j] });
      } else {
        break;
      }
    }
  }
  return overlaps;
}

/**
 * Format non-negative seconds as HH:MM:SS for Standby Slate countdowns.
 * @param {number|null|undefined} totalSeconds
 * @returns {string}
 */
export function formatCountdownHHMMSS(totalSeconds) {
  if (totalSeconds === null || totalSeconds === undefined || !Number.isFinite(totalSeconds)) {
    return '--:--:--';
  }
  const clamped = Math.max(0, Math.ceil(totalSeconds));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = clamped % 60;
  return [
    String(hours).padStart(2, '0'),
    String(minutes).padStart(2, '0'),
    String(seconds).padStart(2, '0')
  ].join(':');
}

/**
 * Determine whether the automated lower-third credit chyron should be visible.
 * Automatically triggers at `start + 15s` and `end - 30s` (each for 10 seconds).
 *
 * @param {object|null} program
 * @param {number} offsetSec - Elapsed seconds into the program
 * @returns {{ visible: boolean, phase: 'intro'|'outro'|null }}
 */
export function computeChyronState(program, offsetSec) {
  if (!program || !Number.isFinite(offsetSec) || offsetSec < 0) {
    return { visible: false, phase: null };
  }
  const slotDuration = program.end_utc && program.start_utc
    ? program.end_utc - program.start_utc
    : 0;
  const duration = Number(program.runtime_sec) > 0 ? Number(program.runtime_sec) : slotDuration;
  if (!duration || duration <= 0) {
    return { visible: false, phase: null };
  }

  const introStart = CHYRON_INTRO_START_SEC;
  const introEnd = introStart + CHYRON_DISPLAY_DURATION_SEC;

  const outroStart = duration - CHYRON_OUTRO_BEFORE_END_SEC;
  const outroEnd = outroStart + CHYRON_DISPLAY_DURATION_SEC;

  // Check intro trigger (start + 15s)
  if (duration > introStart + 5 && offsetSec >= introStart && offsetSec < Math.min(introEnd, duration)) {
    return { visible: true, phase: 'intro' };
  }

  // Check outro trigger (end - 30s), avoiding overlap with intro on very short clips
  if (outroStart >= introEnd && offsetSec >= outroStart && offsetSec < Math.min(outroEnd, duration)) {
    return { visible: true, phase: 'outro' };
  }

  return { visible: false, phase: null };
}
