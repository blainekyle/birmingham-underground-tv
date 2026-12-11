/**
 * Birmingham Underground Television (BUT)
 * HMAC-SHA256 Filmmaker Ripcord Token & Overrides Utility
 *
 * Pure ES module using Web Crypto API (works in modern browsers & Node.js 18+).
 */

import { toUtcSeconds } from './scheduler.js';

const TOKEN_VERSION = 'BUT-RIPCORD-V1';

function getSubtleCrypto() {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || !cryptoObj.subtle) {
    throw new Error('Web Crypto API (crypto.subtle) is unavailable in this environment.');
  }
  return cryptoObj.subtle;
}

function bytesToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  const b64 = typeof btoa === 'function'
    ? btoa(binary)
    : Buffer.from(bytes).toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function timingSafeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Canonical string signed by HMAC-SHA256.
 */
export function buildCanonicalPayload({ film_id, issued_utc, expires_utc = 0 }) {
  const cleanId = String(film_id || '').trim();
  const iat = toUtcSeconds(issued_utc) ?? 0;
  const exp = toUtcSeconds(expires_utc) ?? 0;
  return `${TOKEN_VERSION}|${cleanId}|${iat}|${exp}`;
}

/**
 * Generate a URL-safe HMAC-SHA256 signature for a filmmaker ripcord link.
 * @param {string} secret - Station signing secret
 * @param {{ film_id: string, issued_utc: number, expires_utc?: number }} payload
 * @returns {Promise<string>}
 */
export async function signRipcordToken(secret, payload) {
  if (!secret || typeof secret !== 'string' || secret.trim().length < 4) {
    throw new Error('Station signing secret must be at least 4 characters.');
  }
  if (!payload || !payload.film_id) {
    throw new Error('film_id is required to sign a ripcord token.');
  }
  const subtle = getSubtleCrypto();
  const encoder = new TextEncoder();
  const key = await subtle.importKey(
    'raw',
    encoder.encode(secret.trim()),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const canonical = buildCanonicalPayload(payload);
  const sigBuf = await subtle.sign('HMAC', key, encoder.encode(canonical));
  return bytesToBase64Url(new Uint8Array(sigBuf));
}

/**
 * Verify a ripcord link token against a station signing secret.
 * @param {string} secret
 * @param {{ film_id: string, issued_utc: number, expires_utc?: number, sig: string }} tokenData
 * @param {number} [nowUtcSec]
 * @returns {Promise<{ valid: boolean, reason: string }>}
 */
export async function verifyRipcordToken(secret, tokenData, nowUtcSec = Math.floor(Date.now() / 1000)) {
  if (!secret || !secret.trim()) {
    return { valid: false, reason: 'Missing station signing secret.' };
  }
  if (!tokenData || !tokenData.film_id || !tokenData.sig) {
    return { valid: false, reason: 'Incomplete ripcord token parameters.' };
  }
  const exp = toUtcSeconds(tokenData.expires_utc) ?? 0;
  if (exp > 0 && nowUtcSec > exp) {
    return { valid: false, reason: 'Ripcord link has expired.' };
  }
  try {
    const expected = await signRipcordToken(secret, {
      film_id: tokenData.film_id,
      issued_utc: tokenData.issued_utc,
      expires_utc: exp
    });
    if (!timingSafeEqualStrings(expected, String(tokenData.sig).trim())) {
      return { valid: false, reason: 'Invalid HMAC signature.' };
    }
    return { valid: true, reason: 'Signature verified.' };
  } catch (err) {
    return { valid: false, reason: err.message || 'Signature verification failed.' };
  }
}

/**
 * Build a full signed Filmmaker Ripcord URL targeting ripcord.html.
 * @param {string} baseUrl - e.g. 'https://blainekyle.github.io/birmingham-underground-tv/ripcord.html'
 * @param {string} secret
 * @param {{ film_id: string, title?: string, issued_utc?: number, expires_utc?: number }} options
 * @returns {Promise<{ url: string, token: object }>}
 */
export async function buildRipcordUrl(baseUrl, secret, options) {
  const issued_utc = toUtcSeconds(options.issued_utc) ?? Math.floor(Date.now() / 1000);
  const expires_utc = toUtcSeconds(options.expires_utc) ?? 0;
  const sig = await signRipcordToken(secret, {
    film_id: options.film_id,
    issued_utc,
    expires_utc
  });

  const params = new URLSearchParams();
  params.set('film_id', options.film_id);
  if (options.title) params.set('title', options.title);
  params.set('iat', String(issued_utc));
  if (expires_utc > 0) params.set('exp', String(expires_utc));
  params.set('sig', sig);

  const cleanBase = String(baseUrl || 'ripcord.html').split('?')[0];
  return {
    url: `${cleanBase}?${params.toString()}`,
    token: {
      film_id: options.film_id,
      title: options.title || '',
      issued_utc,
      expires_utc,
      sig
    }
  };
}

/**
 * Parse ripcord parameters from a query string or full URL.
 * @param {string} searchOrUrl
 * @returns {{ film_id: string, title: string, issued_utc: number, expires_utc: number, sig: string }}
 */
export function parseRipcordParams(searchOrUrl) {
  let query = String(searchOrUrl || '');
  const qIndex = query.indexOf('?');
  if (qIndex >= 0) {
    query = query.slice(qIndex + 1);
  }
  const params = new URLSearchParams(query);
  return {
    film_id: (params.get('film_id') || '').trim(),
    title: (params.get('title') || '').trim(),
    issued_utc: toUtcSeconds(params.get('iat')) ?? 0,
    expires_utc: toUtcSeconds(params.get('exp')) ?? 0,
    sig: (params.get('sig') || '').trim()
  };
}

/**
 * Apply or update a suppression entry in an overrides.json document.
 * Does not mutate the input object.
 *
 * @param {object|null} overrides
 * @param {{ film_id: string, effective_after_utc: number, allow_finish_if_active: boolean }} entry
 * @returns {{ suppressed: Array<{ film_id: string, effective_after_utc: number, allow_finish_if_active: boolean }> }}
 */
export function applyRipcordOverride(overrides, entry) {
  if (!entry || !entry.film_id) {
    throw new Error('film_id is required for suppression entry.');
  }
  const filmId = String(entry.film_id).trim();
  const effectiveAfter = toUtcSeconds(entry.effective_after_utc);
  if (effectiveAfter === null) {
    throw new Error('effective_after_utc must be a valid UTC timestamp.');
  }

  const existing = (overrides && Array.isArray(overrides.suppressed))
    ? overrides.suppressed.filter((item) => item && item.film_id && item.film_id !== filmId)
    : [];

  const nextList = [
    ...existing.map((item) => ({
      film_id: String(item.film_id),
      effective_after_utc: toUtcSeconds(item.effective_after_utc) ?? 0,
      allow_finish_if_active: Boolean(item.allow_finish_if_active)
    })),
    {
      film_id: filmId,
      effective_after_utc: effectiveAfter,
      allow_finish_if_active: Boolean(entry.allow_finish_if_active)
    }
  ].sort((a, b) => a.effective_after_utc - b.effective_after_utc || a.film_id.localeCompare(b.film_id));

  return { suppressed: nextList };
}

/**
 * Remove a film_id from overrides.json suppressed list.
 * @param {object|null} overrides
 * @param {string} filmId
 * @returns {{ suppressed: Array<object> }}
 */
export function removeRipcordOverride(overrides, filmId) {
  const existing = (overrides && Array.isArray(overrides.suppressed))
    ? overrides.suppressed
    : [];
  return {
    suppressed: existing.filter((item) => item && item.film_id !== filmId)
  };
}
