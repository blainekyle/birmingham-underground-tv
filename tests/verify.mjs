/**
 * Birmingham Underground Television (BUT)
 * Automated Verification Suite (Node.js built-in test runner, zero dependencies)
 * Run: node --test tests/verify.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  toUtcSeconds,
  isProgramSuppressed,
  findNextValidProgram,
  resolvePlayoutState,
  detectScheduleGaps,
  findOverlaps,
  formatCountdownHHMMSS,
  computeChyronState
} from '../js/scheduler.js';
import {
  signRipcordToken,
  verifyRipcordToken,
  buildRipcordUrl,
  parseRipcordParams,
  applyRipcordOverride,
  removeRipcordOverride
} from '../js/ripcord-crypto.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function readJson(relPath) {
  const full = path.join(ROOT, relPath);
  return JSON.parse(fs.readFileSync(full, 'utf8'));
}

test('Manifest JSON files are valid and match BUT schemas', () => {
  const schedule = readJson('schedule.json');
  const overrides = readJson('overrides.json');
  const catalog = readJson('catalog.json');
  const audio = readJson('standby_audio.json');

  assert.equal(schedule.station, 'BUT');
  assert.ok(Array.isArray(schedule.programs) && schedule.programs.length >= 3);
  for (const p of schedule.programs) {
    assert.ok(p.film_id && typeof p.film_id === 'string');
    assert.ok(p.title && typeof p.title === 'string');
    assert.ok(typeof p.director === 'string');
    assert.ok(typeof p.year === 'number');
    assert.ok(typeof p.credits_handle === 'string');
    assert.ok(typeof p.runtime_sec === 'number' && p.runtime_sec > 0);
    assert.ok(typeof p.media_url === 'string' && p.media_url.length > 0);
    assert.ok(typeof p.start_utc === 'number');
    assert.ok(typeof p.end_utc === 'number' && p.end_utc > p.start_utc);
    assert.equal(typeof p.manual_pin, 'boolean');
  }
  assert.equal(findOverlaps(schedule.programs).length, 0, 'Sample schedule should have zero overlaps');

  assert.ok(Array.isArray(overrides.suppressed));
  assert.equal(overrides.suppressed[0].film_id, 'but_001');
  assert.equal(overrides.suppressed[0].effective_after_utc, 1797022800);
  assert.equal(overrides.suppressed[0].allow_finish_if_active, true);

  assert.ok(Array.isArray(catalog.films) && catalog.films.length >= 3);
  assert.ok(Array.isArray(audio.tracks) && audio.tracks.length >= 2);
  for (const t of audio.tracks) {
    assert.ok(t.title && t.artist && t.url && t.duration_sec > 0);
  }
});

test('Strict schedule locking: gaps engage Standby Slate and compute accurate countdown', () => {
  const schedule = {
    programs: [
      {
        film_id: 'but_a',
        title: 'Slot A',
        director: 'Dir A',
        year: 2025,
        credits_handle: '@dirA',
        runtime_sec: 1800,
        media_url: 'https://example.com/a.mp4',
        start_utc: 10000,
        end_utc: 11800,
        manual_pin: true
      },
      {
        film_id: 'but_b',
        title: 'Slot B',
        director: 'Dir B',
        year: 2026,
        credits_handle: '@dirB',
        runtime_sec: 1200,
        media_url: 'https://example.com/b.mp4',
        start_utc: 15000,
        end_utc: 16200,
        manual_pin: true
      }
    ]
  };

  // In gap between Slot A (ends 11800) and Slot B (starts 15000)
  const state = resolvePlayoutState(schedule, { suppressed: [] }, 12000, null);
  assert.equal(state.mode, 'standby');
  assert.equal(state.reason, 'gap');
  assert.equal(state.activeProgram, null);
  assert.equal(state.nextProgram.film_id, 'but_b');
  assert.equal(state.secondsToNext, 3000);
  assert.equal(formatCountdownHHMMSS(state.secondsToNext), '00:50:00');
  // Downstream start_utc unchanged
  assert.equal(schedule.programs[1].start_utc, 15000);
});

test('Strict schedule locking: early film finish engages Standby Slate instead of shifting next slot', () => {
  const schedule = {
    programs: [
      {
        film_id: 'but_a',
        title: 'Shortened Print',
        director: 'Dir A',
        year: 2025,
        credits_handle: '@dirA',
        runtime_sec: 1800,
        media_url: 'https://example.com/a.mp4',
        start_utc: 10000,
        end_utc: 11800,
        manual_pin: true
      },
      {
        film_id: 'but_b',
        title: 'Pinned Feature',
        director: 'Dir B',
        year: 2025,
        credits_handle: '@dirB',
        runtime_sec: 3600,
        media_url: 'https://example.com/b.mp4',
        start_utc: 12000,
        end_utc: 15600,
        manual_pin: true
      }
    ]
  };

  const session = {
    film_id: 'but_a',
    slot_start_utc: 10000,
    started_utc: 10000,
    ended_early: true
  };

  const state = resolvePlayoutState(schedule, { suppressed: [] }, 11700, session);
  assert.equal(state.mode, 'standby');
  assert.equal(state.reason, 'early_finish');
  assert.equal(state.nextProgram.film_id, 'but_b');
  assert.equal(state.secondsToNext, 300);
});

test('Overrides layer respects effective_after_utc and allow_finish_if_active', () => {
  const program = {
    film_id: 'but_001',
    title: 'Iron City Nocturne',
    director: 'Maya Hendricks',
    year: 2025,
    credits_handle: '@maya',
    runtime_sec: 1800,
    media_url: 'https://example.com/1.mp4',
    start_utc: 20000,
    end_utc: 21800,
    manual_pin: true
  };

  const gracefulOverride = {
    suppressed: [
      { film_id: 'but_001', effective_after_utc: 20500, allow_finish_if_active: true }
    ]
  };

  // Before effective_after_utc -> plays normally
  assert.equal(isProgramSuppressed(program, gracefulOverride, 20400, null).suppressed, false);

  // At/after cutoff WITH active session started BEFORE cutoff -> finishes gracefully
  const activeBefore = { film_id: 'but_001', slot_start_utc: 20000, started_utc: 20100 };
  const gracefulRes = isProgramSuppressed(program, gracefulOverride, 20600, activeBefore);
  assert.equal(gracefulRes.suppressed, false);
  assert.equal(gracefulRes.finishingGracefully, true);

  // New viewer tuning in AFTER cutoff -> suppressed to Standby Slate
  const lateViewerRes = isProgramSuppressed(program, gracefulOverride, 20600, null);
  assert.equal(lateViewerRes.suppressed, true);

  // Hard cut (allow_finish_if_active: false) -> suppresses even active session
  const hardOverride = {
    suppressed: [
      { film_id: 'but_001', effective_after_utc: 20500, allow_finish_if_active: false }
    ]
  };
  assert.equal(isProgramSuppressed(program, hardOverride, 20600, activeBefore).suppressed, true);
});

test('findNextValidProgram skips suppressed future programs for accurate Standby countdown', () => {
  const programs = [
    { film_id: 'but_001', title: 'Suppressed Slot', start_utc: 30000, end_utc: 31000, manual_pin: true },
    { film_id: 'but_002', title: 'Valid Next Slot', start_utc: 35000, end_utc: 36000, manual_pin: true }
  ];
  const overrides = {
    suppressed: [{ film_id: 'but_001', effective_after_utc: 29000, allow_finish_if_active: true }]
  };

  const next = findNextValidProgram(programs, overrides, 29500);
  assert.equal(next.film_id, 'but_002');
});

test('Automated lower-third chyron triggers at start+15s and end-30s', () => {
  const program = { film_id: 'but_001', title: 'Test', start_utc: 1000, end_utc: 2000, runtime_sec: 1000 };

  assert.deepEqual(computeChyronState(program, 10), { visible: false, phase: null });
  assert.deepEqual(computeChyronState(program, 15), { visible: true, phase: 'intro' });
  assert.deepEqual(computeChyronState(program, 24.9), { visible: true, phase: 'intro' });
  assert.deepEqual(computeChyronState(program, 25), { visible: false, phase: null });
  assert.deepEqual(computeChyronState(program, 969), { visible: false, phase: null });
  assert.deepEqual(computeChyronState(program, 970), { visible: true, phase: 'outro' });
  assert.deepEqual(computeChyronState(program, 979), { visible: true, phase: 'outro' });
  assert.deepEqual(computeChyronState(program, 980), { visible: false, phase: null });
});

test('detectScheduleGaps identifies unscheduled Standby Slate windows accurately', () => {
  const programs = [
    { film_id: 'p1', start_utc: 3600, end_utc: 7200 },
    { film_id: 'p2', start_utc: 10800, end_utc: 14400 }
  ];
  const gaps = detectScheduleGaps(programs, 0, 18000);
  assert.deepEqual(gaps, [
    { start_utc: 0, end_utc: 3600, duration_sec: 3600 },
    { start_utc: 7200, end_utc: 10800, duration_sec: 3600 },
    { start_utc: 14400, end_utc: 18000, duration_sec: 3600 }
  ]);
});

test('HMAC-SHA256 ripcord token generation, verification, tampering, and overrides mutation', async () => {
  const secret = 'vulcan-iron-city-test-secret-2026';
  const issued = 1796938200;
  const expires = issued + 86400;

  const { url, token } = await buildRipcordUrl('https://but.example/ripcord.html', secret, {
    film_id: 'but_001',
    title: 'Iron City Nocturne',
    issued_utc: issued,
    expires_utc: expires
  });

  const parsed = parseRipcordParams(url);
  assert.equal(parsed.film_id, 'but_001');
  assert.equal(parsed.title, 'Iron City Nocturne');
  assert.equal(parsed.sig, token.sig);

  const ok = await verifyRipcordToken(secret, parsed, issued + 100);
  assert.equal(ok.valid, true);

  // Tampered film_id must fail
  const tampered = await verifyRipcordToken(secret, { ...parsed, film_id: 'but_002' }, issued + 100);
  assert.equal(tampered.valid, false);

  // Expired link must fail
  const expired = await verifyRipcordToken(secret, parsed, expires + 1);
  assert.equal(expired.valid, false);

  // Overrides mutation
  const updated = applyRipcordOverride({ suppressed: [] }, {
    film_id: 'but_001',
    effective_after_utc: 1797022800,
    allow_finish_if_active: true
  });
  assert.deepEqual(updated, {
    suppressed: [
      { film_id: 'but_001', effective_after_utc: 1797022800, allow_finish_if_active: true }
    ]
  });

  const cleared = removeRipcordOverride(updated, 'but_001');
  assert.deepEqual(cleared, { suppressed: [] });
});

test('toUtcSeconds normalizes ISO, seconds, and milliseconds cleanly', () => {
  assert.equal(toUtcSeconds('2026-12-11T21:00:00Z'), 1797022800);
  assert.equal(toUtcSeconds(1797022800), 1797022800);
  assert.equal(toUtcSeconds(1797022800000), 1797022800);
});
