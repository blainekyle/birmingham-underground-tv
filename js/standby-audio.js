/**
 * Birmingham Underground Television (BUT)
 * Standby Audio Pool Engine
 *
 * Continuous, randomized/shuffled playback of local Birmingham / indie
 * instrumental tracks from standby_audio.json with:
 * - Dual-deck crossfade between consecutive tracks
 * - Smooth 5-second fade-out prior to the next scheduled program
 * - Live corner credit bug callbacks (♪ [Track Title] — [Artist])
 * - Optional gentle Web Audio ambient fallback when media files are unavailable offline
 */

export const STANDBY_FADE_LEAD_SEC = 5;
const TRACK_CROSSFADE_SEC = 2.5;

function shuffleTracks(list, lastTrackId = null) {
  const arr = [...list];
  const cryptoObj = globalThis.crypto;
  for (let i = arr.length - 1; i > 0; i--) {
    let rand;
    if (cryptoObj && cryptoObj.getRandomValues) {
      const buf = new Uint32Array(1);
      cryptoObj.getRandomValues(buf);
      rand = buf[0] / 4294967296;
    } else {
      rand = Math.random();
    }
    const j = Math.floor(rand * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  // Avoid immediate back-to-back repeat across reshuffles when pool has 2+ tracks
  if (arr.length > 1 && lastTrackId && (arr[0].track_id || arr[0].url) === lastTrackId) {
    [arr[0], arr[arr.length - 1]] = [arr[arr.length - 1], arr[0]];
  }
  return arr;
}

export class StandbyAudioPool {
  constructor(options = {}) {
    this.onTrackChange = options.onTrackChange || (() => {});
    this.onPlaybackStateChange = options.onPlaybackStateChange || (() => {});

    this.tracks = [];
    this.shuffledQueue = [];
    this.currentTrack = null;
    this.isActive = false;
    this.muted = false;
    this.masterVolume = typeof options.volume === 'number' ? options.volume : 0.72;
    this.fadeMultiplier = 1.0;

    // Dual HTML5 Audio decks for smooth crossfading
    this.decks = [this._createDeck(), this._createDeck()];
    this.activeDeckIdx = 0;
    this.crossfadeTimer = null;
    this.monitorTimer = null;
    this.isCrossfading = false;

    // Subtle Web Audio fallback synth (only activated if audio URLs cannot load)
    this.audioCtx = null;
    this.ambientGain = null;
    this.ambientNodes = [];
    this.usingAmbientFallback = false;
  }

  _createDeck() {
    const audio = new Audio();
    audio.preload = 'auto';
    audio.crossOrigin = 'anonymous';
    audio.volume = 0;
    return audio;
  }

  /**
   * Load or update tracks from standby_audio.json
   * @param {object|Array} poolData
   */
  setPool(poolData) {
    const rawTracks = Array.isArray(poolData)
      ? poolData
      : (poolData && Array.isArray(poolData.tracks) ? poolData.tracks : []);

    this.tracks = rawTracks
      .filter((t) => t && t.title && t.artist)
      .map((t, idx) => ({
        track_id: t.track_id || `standby_${idx + 1}`,
        title: String(t.title),
        artist: String(t.artist),
        url: String(t.url || ''),
        duration_sec: Number(t.duration_sec) || 180
      }));

    if (this.tracks.length > 0 && this.shuffledQueue.length === 0) {
      this.shuffledQueue = shuffleTracks(this.tracks, this.currentTrack && (this.currentTrack.track_id || this.currentTrack.url));
    }
  }

  _nextTrackFromQueue() {
    if (this.tracks.length === 0) return null;
    if (this.shuffledQueue.length === 0) {
      const lastId = this.currentTrack ? (this.currentTrack.track_id || this.currentTrack.url) : null;
      this.shuffledQueue = shuffleTracks(this.tracks, lastId);
    }
    return this.shuffledQueue.shift();
  }

  /**
   * Engage standby audio playback (idempotent if already active).
   */
  async start() {
    if (this.isActive) return;
    this.isActive = true;
    this.fadeMultiplier = 1.0;
    this.onPlaybackStateChange({ active: true });

    if (this.tracks.length === 0) {
      this.onTrackChange(null);
      return;
    }

    const next = this._nextTrackFromQueue();
    await this._playTrackOnDeck(next, this.activeDeckIdx, 1.2);
    this._startMonitor();
  }

  /**
   * Stop standby audio immediately (called when program goes on air).
   */
  stop() {
    this.isActive = false;
    this.isCrossfading = false;
    this.fadeMultiplier = 1.0;

    if (this.crossfadeTimer) {
      clearInterval(this.crossfadeTimer);
      this.crossfadeTimer = null;
    }
    if (this.monitorTimer) {
      clearInterval(this.monitorTimer);
      this.monitorTimer = null;
    }

    for (const deck of this.decks) {
      try {
        deck.pause();
        deck.currentTime = 0;
        deck.volume = 0;
      } catch (_) {}
    }

    this._stopAmbientFallback();
    this.onPlaybackStateChange({ active: false });
  }

  /**
   * Synchronize fade-out envelope when approaching next scheduled program.
   * Smoothly ramps volume down to 0 over the final 5 seconds before program start.
   *
   * @param {number|null} secondsToNext
   */
  updateProgramCountdown(secondsToNext) {
    if (!this.isActive) return;

    if (secondsToNext === null || secondsToNext === undefined || secondsToNext > STANDBY_FADE_LEAD_SEC) {
      if (this.fadeMultiplier !== 1.0) {
        this.fadeMultiplier = 1.0;
        this._applyMasterVolume();
      }
      return;
    }

    // Smooth ease-out curve across the final 5 seconds
    const ratio = Math.max(0, Math.min(1, secondsToNext / STANDBY_FADE_LEAD_SEC));
    this.fadeMultiplier = ratio * ratio;
    this._applyMasterVolume();
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    for (const deck of this.decks) {
      deck.muted = this.muted;
    }
    this._applyMasterVolume();
  }

  setVolume(vol) {
    this.masterVolume = Math.max(0, Math.min(1, Number(vol) || 0));
    this._applyMasterVolume();
  }

  getCurrentTrack() {
    return this.currentTrack;
  }

  _effectiveVolume() {
    return this.muted ? 0 : Math.max(0, Math.min(1, this.masterVolume * this.fadeMultiplier));
  }

  _applyMasterVolume() {
    if (!this.isCrossfading) {
      const activeDeck = this.decks[this.activeDeckIdx];
      if (activeDeck) {
        activeDeck.volume = this._effectiveVolume();
      }
    }
    if (this.ambientGain && this.audioCtx) {
      const target = this.usingAmbientFallback ? this._effectiveVolume() * 0.14 : 0;
      try {
        this.ambientGain.gain.setTargetAtTime(target, this.audioCtx.currentTime, 0.12);
      } catch (_) {}
    }
  }

  _startMonitor() {
    if (this.monitorTimer) clearInterval(this.monitorTimer);
    this.monitorTimer = setInterval(() => {
      if (!this.isActive || this.isCrossfading) return;
      const deck = this.decks[this.activeDeckIdx];
      if (!deck || this.usingAmbientFallback) return;

      if (deck.duration && Number.isFinite(deck.duration) && deck.duration > TRACK_CROSSFADE_SEC + 1) {
        const remaining = deck.duration - deck.currentTime;
        if (remaining <= TRACK_CROSSFADE_SEC && remaining > 0) {
          this._crossfadeToNextTrack();
        }
      }
    }, 400);
  }

  async _crossfadeToNextTrack() {
    if (!this.isActive || this.isCrossfading || this.tracks.length === 0) return;
    this.isCrossfading = true;

    const outgoingIdx = this.activeDeckIdx;
    const incomingIdx = (this.activeDeckIdx + 1) % 2;
    const outgoingDeck = this.decks[outgoingIdx];
    const nextTrack = this._nextTrackFromQueue();

    this.activeDeckIdx = incomingIdx;
    await this._playTrackOnDeck(nextTrack, incomingIdx, TRACK_CROSSFADE_SEC, outgoingDeck);
    this.isCrossfading = false;
  }

  async _playTrackOnDeck(track, deckIdx, fadeInSec = 1.2, outgoingDeck = null) {
    if (!track || !this.isActive) return;
    this.currentTrack = track;
    this.onTrackChange(track);

    const deck = this.decks[deckIdx];
    deck.muted = this.muted;
    deck.volume = 0;

    deck.onended = () => {
      if (this.isActive && deckIdx === this.activeDeckIdx && !this.isCrossfading) {
        const next = this._nextTrackFromQueue();
        this._playTrackOnDeck(next, deckIdx, 0.8);
      }
    };

    if (!track.url) {
      this._startAmbientFallback();
      return;
    }

    deck.src = track.url;
    deck.load();

    try {
      await deck.play();
      this._stopAmbientFallback();
      this._rampDecks(deck, outgoingDeck, fadeInSec);
    } catch (err) {
      // Autoplay blocked or placeholder audio asset unavailable offline -> gentle standby synth
      console.warn('[BUT Standby Audio] Falling back to ambient standby tone:', err.message || err);
      this._startAmbientFallback();
      if (outgoingDeck) {
        try {
          outgoingDeck.pause();
          outgoingDeck.volume = 0;
        } catch (_) {}
      }
    }
  }

  _rampDecks(incomingDeck, outgoingDeck, durationSec) {
    if (this.crossfadeTimer) clearInterval(this.crossfadeTimer);
    const steps = Math.max(1, Math.round(durationSec * 20));
    let step = 0;

    this.crossfadeTimer = setInterval(() => {
      if (!this.isActive) {
        clearInterval(this.crossfadeTimer);
        this.crossfadeTimer = null;
        return;
      }
      step++;
      const progress = Math.min(1, step / steps);
      const targetVol = this._effectiveVolume();

      incomingDeck.volume = Math.max(0, Math.min(1, targetVol * progress));
      if (outgoingDeck) {
        outgoingDeck.volume = Math.max(0, Math.min(1, targetVol * (1 - progress)));
      }

      if (progress >= 1) {
        clearInterval(this.crossfadeTimer);
        this.crossfadeTimer = null;
        if (outgoingDeck) {
          try {
            outgoingDeck.pause();
            outgoingDeck.currentTime = 0;
            outgoingDeck.volume = 0;
          } catch (_) {}
        }
      }
    }, 50);
  }

  /**
   * Subtle retro broadcast standby drone/pad when hosted audio files are not yet populated
   * or cannot be fetched offline. Never throws if AudioContext is locked before user gesture.
   */
  _startAmbientFallback() {
    if (this.usingAmbientFallback) {
      this._applyMasterVolume();
      return;
    }
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!this.audioCtx) {
        this.audioCtx = new AudioCtx();
      }
      if (this.audioCtx.state === 'suspended') {
        this.audioCtx.resume().catch(() => {});
      }

      const masterGain = this.audioCtx.createGain();
      masterGain.gain.setValueAtTime(0.0001, this.audioCtx.currentTime);
      const filter = this.audioCtx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(420, this.audioCtx.currentTime);

      masterGain.connect(filter);
      filter.connect(this.audioCtx.destination);

      // Warm analog fifth chord (A2 + E3 + B3)
      const freqs = [110, 164.81, 246.94];
      const nodes = freqs.map((freq, idx) => {
        const osc = this.audioCtx.createOscillator();
        osc.type = idx === 0 ? 'triangle' : 'sine';
        osc.frequency.setValueAtTime(freq, this.audioCtx.currentTime);
        const oscGain = this.audioCtx.createGain();
        oscGain.gain.setValueAtTime(idx === 0 ? 0.5 : 0.25, this.audioCtx.currentTime);
        osc.connect(oscGain);
        oscGain.connect(masterGain);
        osc.start();
        return osc;
      });

      this.ambientGain = masterGain;
      this.ambientNodes = nodes;
      this.usingAmbientFallback = true;
      this._applyMasterVolume();
    } catch (_) {
      this.usingAmbientFallback = false;
    }
  }

  _stopAmbientFallback() {
    if (!this.usingAmbientFallback) return;
    this.usingAmbientFallback = false;
    for (const node of this.ambientNodes) {
      try {
        node.stop();
        node.disconnect();
      } catch (_) {}
    }
    this.ambientNodes = [];
    if (this.ambientGain) {
      try {
        this.ambientGain.disconnect();
      } catch (_) {}
      this.ambientGain = null;
    }
  }
}
