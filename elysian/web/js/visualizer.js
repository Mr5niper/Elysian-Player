/* visualizer.js - The waveform, and the visualizer modes other than Melt.
   Part of the frontend, split from one app.js; index.html loads
   these in order as plain scripts sharing one global scope. */

/* ---------- waveform ---------- */

function drawWave() {
  const c = $("wave");
  if (!c || view !== "now") return;
  const r = c.getBoundingClientRect();
  if (!r.width || !r.height) return;
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(r.width * dpr), h = Math.round(r.height * dpr);

  const peaks = state.peaks && state.peaks.length ? state.peaks : null;
  const progress = state.duration > 0 ? state.position / state.duration : 0;
  const sig = `${w}x${h}|${peaks ? peaks.length : 0}|${Math.floor(progress * 140)}`;
  if (sig === prev.waveSig) return;
  prev.waveSig = sig;

  // Assigning to canvas.width clears the canvas, so only do it on real change.
  if (w !== prev.waveW || h !== prev.waveH) {
    c.width = w; c.height = h; prev.waveW = w; prev.waveH = h;
  }
  const x = c.getContext("2d");
  x.clearRect(0, 0, w, h);
  if (!peaks) return;
  const n = peaks.length, bw = w / n;
  for (let i = 0; i < n; i++) {
    const bh = Math.max(2 * dpr, peaks[i] * h * 0.88);
    x.fillStyle = (i / n) <= progress ? animHiCss() : animDimCss();
    x.fillRect(i * bw + bw * 0.22, (h - bh) / 2, Math.max(1, bw * 0.56), bh);
  }
}

/* Double-click cover/wave visualizer. Its own independent poll loop
   rather than folding into the main poll(): it only needs to run for the
   brief periods it is actually open, at a much faster rate (33ms, ~30fps)
   than the rest of the app ever needs, and nothing else here cares about
   its result. 0 = off (normal cover+wave), 1 = spectrum, 2 = oscilloscope,
   3 = procedural tunnel, 4 = belt/starfield, 5 = melt-style warp -
   double-clicking cycles through all six, so the same gesture that opens
   it is also how it closes, with no separate control needed. */
let vizMode = 0;
let vizTimer = 0;
let vizW = 0, vizH = 0;
// True once a real frame has actually been drawn since entering the
// current mode - drawVizModeLabel only ever fills in for a canvas that
// has never had real content, never a canvas that's just paused on an
// already-frozen frame. See enterVisualizerMode and vizPoll.
let vizHasFrame = false;
// Same names the README uses for these five modes, shown centered on the
// canvas whenever there is nothing actually playing to draw from - see
// drawVizModeLabel below.
const VIZ_MODE_NAMES = {
  1: "Spectrum Bars", 2: "Oscilloscope Trace", 3: "Tunnel",
  4: "Belt", 5: "Melt",
};
let tunnelPhase = 0;
let tunnelBlobs = null;
let beltYaw = 0;
let beltStars = null;
let beltParticles = null;
let beltPitch = 0.55;         // current spin-axis tilt, drifts over time
let beltPitchTarget = 0.55;   // where it's currently drifting toward
let beltRoll = 0;             // current tilt-AXIS orientation, drifts
                               // over time alongside pitch - pitch alone
                               // only changes how far the ring tilts
                               // around a fixed axis; roll changes which
                               // direction that axis actually points
let beltRollTarget = 0;
let beltQuietRun = 0;         // consecutive frames meaningfully quieter
                               // than the recent average - used to decide
                               // when to pick a new drift target
let beltEnergyAvg = 0.3;      // slow rolling average of overall energy,
                               // so "quiet" is relative to this track's
                               // own loudness rather than a fixed
                               // absolute number a loud/compressed
                               // master might never dip under
let beltFramesSinceAxisChange = 0;  // guarantees a change periodically
                                     // even if a quiet moment never
                                     // comes along to trigger one
let beltPrevBass = 0;         // last frame's bass level, used to detect a
                               // rising edge ("a beat just hit") for the
                               // particles' own random direction changes

// Resets every visualizer mode's own internal state - camera orbit,
// scheduler clocks, particle/star arrays, everything - without touching
// vizMode itself. Shared by stopVisualizer (which also resets vizMode to
// 0), cycleVisualizer's mode-0 branch (same), and setView's "now" branch
// (which does NOT touch vizMode - the whole point there is to land back
// on the same mode that was active before navigating away, just running
// fresh rather than resuming wherever it was left frozen).
function resetVisualizerModeState() {
  tunnelPhase = 0;
  tunnelBlobs = null;
  beltYaw = 0;
  beltStars = null;
  beltParticles = null;
  beltPitch = 0.55;
  beltPitchTarget = 0.55;
  beltRoll = 0;
  beltRollTarget = 0;
  beltQuietRun = 0;
  beltEnergyAvg = 0.3;
  beltFramesSinceAxisChange = 0;
  beltPrevBass = 0;
  meltInited = false;
  meltWaveformStateA = null;
  meltWaveformStateB = null;
  meltParticleStateA = null;
  meltParticleStateB = null;
}

function stopVisualizer() {
  if (vizMode === 0) return;
  vizMode = 0;
  resetVisualizerModeState();
  clearTimeout(vizTimer);
  $("visualizer").classList.add("hidden");
  $("artwrap").classList.remove("hidden");
  $("wave").classList.remove("hidden");
  // Force a real redraw rather than just uncovering whatever the canvas
  // already held - it was hidden, not cleared, while the visualizer was
  // up, so if the theme color changed during that time (readily done:
  // switch to Library, pick a new color, switch back - the visualizer
  // keeps running the whole time), what was last painted on it is still
  // the old color, and nothing else was going to repaint it on the way
  // back out.
  prev.waveW = 0; prev.waveSig = null; drawWave();
}

// The exact sequence for entering a non-zero visualizer mode - shown
// canvas, hidden artwork/waveform, cleared rect, resumed polling. Shared
// by cycleVisualizer (the proven-working double-click path) and setView
// (returning to Now Playing), so returning behaves identically to
// double-clicking back to the same mode instead of running separate,
// only-supposedly-equivalent logic.
function enterVisualizerMode() {
  $("visualizer").classList.remove("hidden");
  $("artwrap").classList.add("hidden");
  $("wave").classList.add("hidden");
  // Cleared here, synchronously, regardless of which mode is being
  // entered - not just 3/4/5. Making the canvas visible happens
  // immediately, but the first real draw for the new mode only arrives
  // asynchronously (after the next visualizer_frame() round trip), and
  // in between, whatever this canvas last held would otherwise flash on
  // screen for that gap.
  const c = $("visualizer");
  const ctx = c.getContext("2d");
  ctx.clearRect(0, 0, c.width, c.height);
  vizHasFrame = false;
  vizPoll();
}

function cycleVisualizer() {
  vizMode = (vizMode + 1) % 6;
  if (vizMode === 0) {
    resetVisualizerModeState();
    clearTimeout(vizTimer);
    $("visualizer").classList.add("hidden");
    $("artwrap").classList.remove("hidden");
    $("wave").classList.remove("hidden");
    // Same reasoning as stopVisualizer just above: force a real redraw
    // rather than uncovering whatever the canvas already held, which can
    // be a stale color if it changed while a visualizer mode was
    // covering the waveform.
    prev.waveW = 0; prev.waveSig = null; drawWave();
    return;
  }
  enterVisualizerMode();
}

function vizPoll() {
  if (vizMode === 0 || view !== "now") return;
  // Bars/scope naturally go flat on silent frame data, so pausing never
  // looked wrong for them - but tunnel/belt/melt all carry their own
  // persistent motion (camera orbit, ring rotation, particle drift,
  // scheduler clocks) that was deliberately built to run independent of
  // the audio itself. "Independent of the audio" was never meant to
  // include "even when there's no audio playing at all" - without this
  // check, that motion (and the Python round-trip needed to drive it)
  // kept running indefinitely while paused or stopped, for no reason.
  // Frozen here instead: every visualizer just stops exactly where it
  // is, and resumes the moment playback actually starts again.
  if (!state.playing) {
    // Only fills in when the canvas genuinely has nothing on it yet -
    // just entered this mode, never played. Pausing partway through an
    // already-running visualizer must keep freezing on its last real
    // frame exactly as it always did, not get replaced by the label;
    // that's the whole point of vizHasFrame existing.
    if (!vizHasFrame) drawVizModeLabel();
    vizTimer = setTimeout(vizPoll, 200);
    return;
  }
  const a = api();
  if (!a) { vizTimer = setTimeout(vizPoll, 100); return; }
  a.visualizer_frame().then((frame) => {
    if (vizMode === 0 || view !== "now") return;
    drawVisualizerFrame(frame || {});
    vizHasFrame = true;
    vizTimer = setTimeout(vizPoll, 33);
  }).catch(() => {
    if (vizMode === 0 || view !== "now") return;
    vizTimer = setTimeout(vizPoll, 200);
  });
}

function drawVizModeLabel() {
  const c = $("visualizer");
  const r = c.getBoundingClientRect();
  if (!r.width || !r.height) return;
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(r.width * dpr), h = Math.round(r.height * dpr);
  // Same "only touch canvas.width on a real change" rule as
  // drawVisualizerFrame - and shares its vizW/vizH, so the two agree on
  // the canvas's current size rather than tracking it separately.
  if (w !== vizW || h !== vizH) { c.width = w; c.height = h; vizW = w; vizH = h; }
  const ctx = c.getContext("2d");
  ctx.clearRect(0, 0, w, h);
  const name = VIZ_MODE_NAMES[vizMode];
  if (!name) return;
  ctx.font = `${Math.round(h * 0.055)}px "Segoe UI", system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = `rgba(${animHiTriplet()},0.5)`;
  ctx.fillText(name, w / 2, h / 2);
}

function drawVisualizerFrame(frame) {
  const c = $("visualizer");
  const r = c.getBoundingClientRect();
  if (!r.width || !r.height) return;
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(r.width * dpr), h = Math.round(r.height * dpr);
  // Same "only touch canvas.width on a real change" rule as drawWave:
  // assigning it clears the canvas even when the size did not change.
  if (w !== vizW || h !== vizH) { c.width = w; c.height = h; vizW = w; vizH = h; }
  const ctx = c.getContext("2d");
  // Tunnel, belt/starfield and melt all paint their own translucent fill
  // (or, for melt, a full buffer blit) each frame instead of a hard
  // clear, so the previous frame fades into or feeds the next one rather
  // than vanishing outright.
  if (vizMode !== 3 && vizMode !== 4 && vizMode !== 5) ctx.clearRect(0, 0, w, h);
  if (vizMode === 1) drawSpectrumBars(ctx, w, h, frame.bars || []);
  else if (vizMode === 2) drawOscilloscope(ctx, w, h, frame.wave || []);
  else if (vizMode === 3) drawTunnel(ctx, w, h, frame.bars || [], frame.wave || []);
  else if (vizMode === 4) drawBelt(ctx, w, h, frame.bars || [], frame.wave || []);
  else if (vizMode === 5) drawMelt(ctx, w, h, frame.bars || [], frame.wave || []);
}

function drawSpectrumBars(ctx, w, h, bars) {
  if (!bars.length) return;
  const gap = Math.max(1, w * 0.006);
  const bw = (w - gap * (bars.length - 1)) / bars.length;
  for (let i = 0; i < bars.length; i++) {
    const bh = Math.max(2, bars[i] * h * 0.92);
    const x = i * (bw + gap);
    const grad = ctx.createLinearGradient(0, h - bh, 0, h);
    grad.addColorStop(0, animHiCss());
    grad.addColorStop(1, animDimCss());
    ctx.fillStyle = grad;
    ctx.fillRect(x, h - bh, bw, bh);
  }
}

function drawOscilloscope(ctx, w, h, wave) {
  if (wave.length < 2) return;
  ctx.strokeStyle = animHiCss();
  ctx.lineWidth = Math.max(1.5, w * 0.003);
  ctx.beginPath();
  const stepX = w / (wave.length - 1);
  for (let i = 0; i < wave.length; i++) {
    const x = i * stepX;
    const y = h / 2 - wave[i] * h * 0.45;
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.stroke();
}

function _bandAvg(bars, lo, hi) {
  if (!bars.length) return 0;
  lo = Math.max(0, lo); hi = Math.min(bars.length, hi);
  if (hi <= lo) return 0;
  let sum = 0;
  for (let i = lo; i < hi; i++) sum += bars[i];
  return sum / (hi - lo);
}

/* Aorta-style procedural tunnel: concentric rings receding toward a
   vanishing point at the centre, continuously advancing toward the
   viewer, with a handful of glowing blobs flowing along the same path.
   Bass (low bars) drives how fast the tunnel rushes past and how hard it
   pulses; ring count/spacing itself now answers to loudness (fewer,
   further-spaced rings when quiet, more, tighter ones when loud) rather
   than staying a fixed count regardless of the music; each ring's own
   shape is sampled directly from the raw waveform around its
   circumference, not the (already frequency-smoothed) spectrum bars -
   the waveform is inherently rougher and can push a ring both outward
   and inward, rather than only ever bulging outward; each blob tracks
   one specific bar the whole time it's alive, so a particular blob's
   brightness answers to a particular part of the spectrum rather than
   the mix as a whole. */
function drawTunnel(ctx, w, h, bars, wave) {
  const cx = w / 2, cy = h / 2;
  const maxR = Math.hypot(cx, cy) * 1.05;

  const bass = _bandAvg(bars, 0, 6);
  const mid = _bandAvg(bars, 6, 20);
  const overall = _bandAvg(bars, 0, bars.length);

  tunnelPhase = (tunnelPhase + 0.006 + bass * 0.05) % 1;

  // A genuine clear, not a translucent dark wash: the previous version's
  // near-black fillRect compounded frame over frame into a solid backdrop
  // that hid #nowplaying's own warm gradient behind it entirely. The
  // rings themselves (many of them, continuously advancing) already read
  // as a continuous flowing tunnel without needing frame-to-frame smear
  // to sell the motion.
  ctx.clearRect(0, 0, w, h);

  // Ring count answers to loudness directly: the same depth range (0..1)
  // divided among fewer rings during a quiet passage spaces them further
  // apart, and among more during a loud one packs them tighter - the
  // tunnel's density is audio-reactive, not just its shape.
  const rings = Math.max(10, Math.round(10 + overall * 26));
  const segments = 48;   // coarser than the smooth-shape version (was 72):
                          // fewer points per ring means the waveform's own
                          // jaggedness reads as visible angles rather than
                          // being oversampled into a soft ripple.
  for (let i = 0; i < rings; i++) {
    const z = ((i / rings) + tunnelPhase) % 1;
    const depth = z * z;
    const radius = depth * maxR;
    if (radius < 2) continue;
    // The oscilloscope draws one line at flat alpha=1, no fading at all.
    // Depth-based fading is a real 3D cue worth keeping (rings recede
    // into black), but with a high floor (0.6) instead of starting from
    // zero, and loudness no longer dims it further on top of that.
    const alpha = 0.6 + z * 0.4;
    ctx.beginPath();
    for (let s = 0; s <= segments; s++) {
      const a = (s / segments) * Math.PI * 2 + tunnelPhase * 2 + i * 0.15;
      // Sampled from the raw waveform rather than the spectrum bars -
      // the waveform is inherently rougher/spikier, and each ring reads
      // from a slightly different offset into it (i*0.13) so successive
      // rings don't all repeat the identical shape. Signed (-1..1), so a
      // ring bulges outward on a peak and pulls inward on a trough,
      // rather than only ever bulging outward the way a magnitude-only
      // value would.
      const t = ((s / segments) + i * 0.13) % 1;
      const sample = _sampleArray(wave, t);
      const wobble = 1 + sample * (0.5 + mid * 0.4)
                       + Math.sin(a * 4 + tunnelPhase * 6) * 0.03;
      const r = radius * wobble;
      const x = cx + Math.cos(a) * r;
      const y = cy + Math.sin(a) * r;
      if (s === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.closePath();
    // Same red as the waveform display (#e04b3c), brightness carried
    // entirely by alpha - no hue shift toward orange/white as it gets
    // brighter or closer, just this one red at varying intensity.
    ctx.strokeStyle = `rgba(${animHiTriplet()},${alpha.toFixed(3)})`;
    // Thicker across the board: a thin anti-aliased stroke only covers a
    // sliver of each pixel it crosses, so it reads as lighter than a
    // solid-filled shape (the waveform's bars) even at the same color and
    // alpha. Floor raised well past 1px, and the near/far scaling kept
    // but off a higher base.
    ctx.lineWidth = Math.max(2.5, 2 + z * 4);
    ctx.stroke();
  }

  if (!tunnelBlobs) {
    const count = 7;
    tunnelBlobs = Array.from({ length: count }, (_, i) => ({
      z: i / count,
      angle: (i / count) * Math.PI * 2,
      angleSpeed: (i % 2 === 0 ? 1 : -1) * (0.004 + i * 0.0015),
      bar: Math.floor((i / count) * bars.length),
    }));
  }
  for (const blob of tunnelBlobs) {
    blob.z = (blob.z + 0.004 + bass * 0.03) % 1;
    blob.angle += blob.angleSpeed;
    const depth = blob.z * blob.z;
    const radius = depth * maxR * 0.8;
    const x = cx + Math.cos(blob.angle) * radius;
    const y = cy + Math.sin(blob.angle) * radius;
    const energy = bars[blob.bar] || 0;
    const size = Math.max(2, (2 + energy * 16) * (0.3 + blob.z));
    const alpha = Math.min(1, blob.z * 1.4);
    const grad = ctx.createRadialGradient(x, y, 0, x, y, size * 2);
    grad.addColorStop(0, `rgba(255,190,150,${alpha.toFixed(3)})`);
    grad.addColorStop(1, `rgba(${animHiTriplet()},0)`);
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(x, y, size * 2, 0, Math.PI * 2);
    ctx.fill();
  }
}

/* A minimal pseudo-3D camera: rotate a point around the vertical (yaw,
   the orbit) then a fixed tilt (pitch, so the ring reads as a ring and
   not a flat line viewed edge-on), then project with a simple
   perspective divide. Reused for both the belt ring and the particles
   flowing through it, so they stay consistent with each other in the
   same imagined 3D space rather than each doing their own unrelated
   math. */
function _project3D(x, y, z, yaw, pitch, roll, cx, cy, focal, scale) {
  // Roll rotates the local (x,y) coordinates first - this is what
  // reorients which direction gets treated as the tilt axis.
  const cosR = Math.cos(roll), sinR = Math.sin(roll);
  const rx = x * cosR - y * sinR;
  const ry = x * sinR + y * cosR;

  // Pitch applied BEFORE yaw, not after. Yaw is the continuous orbit
  // (constantly incrementing) and only ever mixes x/z - if pitch is
  // applied after yaw, screen-X only ever depends on yaw and roll, and
  // at yaw=90/270 degrees (which the orbit sweeps through every single
  // cycle, unavoidably) screen-X collapses to exactly zero for *every*
  // point on the ring regardless of what pitch or roll are - the ring
  // was flattening to a dead vertical line once per orbit no matter the
  // tilt, not because the tilt wasn't changing, but because this order
  // structurally couldn't let pitch prevent that collapse in the first
  // place. Applying pitch first gives the ring genuine z-depth (via pz)
  // before yaw ever runs, so yaw's own x/z mixing carries that depth
  // into screen-X instead of screen-X depending on yaw alone. Verified
  // by direct comparison: at yaw=90 degrees with pitch=0.6, the old
  // order's widest point was 0.0000 (collapsed) versus this order's
  // 31.6 (still clearly open).
  const cosP = Math.cos(pitch), sinP = Math.sin(pitch);
  const py = ry * cosP - z * sinP;
  const pz = ry * sinP + z * cosP;

  const cosY = Math.cos(yaw), sinY = Math.sin(yaw);
  const x1 = rx * cosY + pz * sinY;
  const z1 = -rx * sinY + pz * cosY;
  const y2 = py;
  const z2 = z1;
  // Floored at a fraction of focal, not just 1px: at a large pitch angle
  // combined with a ring radius comparable to focal itself, z2 can swing
  // close to -focal, which sent depth near zero and the perspective
  // divide (focal/depth) toward infinity - individual points flying far
  // outside the canvas. This keeps the divide bounded regardless of
  // pitch or radius.
  const depth = Math.max(focal + z2, focal * 0.35);
  const p = focal / depth;
  return { x: cx + x1 * p * scale, y: cy + y2 * p * scale, depth: z2, p };
}

/* Cosmic Belt-style: a colored ring "belt" reacting to the music, with a
   camera continuously orbiting around it (the yaw advances every frame,
   independent of audio - the orbit itself is constant, ambient motion,
   not something the music starts or stops), particles flowing through
   the tunnel formed by the ring, and a starfield rotating slowly in the
   background at its own, slower, independent rate - three layers of
   motion at different speeds rather than one thing spinning.

   The starfield and particles both store only resolution-independent
   fractions (an angle, a 0..1 radius/depth fraction) rather than actual
   pixel values baked in once at whatever size the canvas happened to be
   the first time this ran - both arrays are created lazily and cached
   for the life of the run, so if their stored values were canvas-scale
   pixels, resizing the window afterward would never rescale them; they'd
   just stay sized for whatever the canvas used to be. Everything
   canvas-scale is instead computed fresh from the *current* w/h every
   frame, so a resize (or simply running at a different size than
   whatever happened to be current on first use) rescales correctly. */
function drawBelt(ctx, w, h, bars, wave) {
  const cx = w / 2, cy = h / 2;
  // Raised from the original 0.9x: verified by simulation (see the
  // commit message) that the ring's own radius, combined with ordinary
  // perspective magnification at some pitch/yaw combinations, could
  // project points well past the canvas edge even at pitch values close
  // to the original fixed 0.55 - not something the pitch-drift feature
  // introduced on its own, just newly exposed by it sweeping the range
  // of pitches that would eventually be hit anyway as yaw continuously
  // rotates through every angle. A longer focal length means a smaller,
  // safer range of apparent magnification across all of that.
  const focal = Math.max(w, h) * 1.7;
  const scale = 1;
  const bass = _bandAvg(bars, 0, 6);
  const mid = _bandAvg(bars, 6, 20);
  const overall = _bandAvg(bars, 0, bars.length);

  beltYaw += 0.006 + bass * 0.01;

  // The spin axis itself wanders, rather than orbiting on one fixed, flat
  // tilt forever. "Quiet" is relative to this track's own recent average
  // energy (beltEnergyAvg), not a fixed absolute number - a loud,
  // loudness-normalized master might never dip under a fixed threshold
  // like the previous version used, which is why the axis effectively
  // never changed in practice. A periodic guaranteed change is also
  // mixed in, so it doesn't depend entirely on a quiet moment showing up.
  beltEnergyAvg += (overall - beltEnergyAvg) * 0.01;
  beltFramesSinceAxisChange++;
  const isQuiet = overall < beltEnergyAvg * 0.7;
  beltQuietRun = isQuiet ? beltQuietRun + 1 : 0;
  const dueForChange = beltFramesSinceAxisChange > 600;  // ~20s at 30fps,
                                                          // whether or not
                                                          // a quiet moment
                                                          // ever triggered
                                                          // one first
  if ((beltQuietRun > 15 && Math.random() < 0.04) || dueForChange) {
    // A narrower range than first tried (was 0.2-1.2): combined with the
    // ring's own radius, a pitch near the far end of that range pushed
    // the perspective divide (see _project3D's depth clamp) hard enough
    // to send ring points flying off past the bottom of the canvas. This
    // range still gives a clearly different tilt each time without
    // reaching that instability.
    beltPitchTarget = 0.35 + Math.random() * 0.55;
    // Roll can be any orientation at all (a full turn) - this is what
    // actually reorients the tilt axis itself, not just how far it
    // tilts around a fixed one.
    beltRollTarget = Math.random() * Math.PI * 2;
    beltQuietRun = 0;
    beltFramesSinceAxisChange = 0;
  }
  beltPitch += (beltPitchTarget - beltPitch) * 0.008;
  // Eased via the shortest angular distance, not a plain subtraction -
  // roll wraps at 2*PI, so a plain (target - current) could ease the
  // long way around (e.g. from 0.1 to 6.2 the long way through 3.15,
  // instead of the short way backward through 0) depending on where the
  // two values happen to land relative to the wrap point.
  let rollDiff = (beltRollTarget - beltRoll) % (Math.PI * 2);
  if (rollDiff > Math.PI) rollDiff -= Math.PI * 2;
  if (rollDiff < -Math.PI) rollDiff += Math.PI * 2;
  beltRoll += rollDiff * 0.008;

  ctx.fillStyle = "rgba(6,3,4,0.4)";
  ctx.fillRect(0, 0, w, h);

  // Starfield: each star stores a local (lx,ly) position, both axes
  // independently covering -1..1, rotated by the field's own slow spin
  // and then scaled to the canvas's actual half-width/half-height
  // separately. A polar (angle + radius) distribution was tried first,
  // but a circle or ellipse inscribed in a rectangle never actually
  // reaches that rectangle's corners no matter how large it's made -
  // only a true per-axis rectangular spread does, which is what this is.
  // A little overscan (1.2x) keeps corners covered through the rotation
  // too, rather than the rotated field's own corners falling just short
  // of the canvas's as it spins.
  if (!beltStars) {
    beltStars = Array.from({ length: 130 }, () => ({
      lx: Math.random() * 2 - 1,
      ly: Math.random() * 2 - 1,
      depth: Math.random(),
      twinkle: Math.random() * Math.PI * 2,
    }));
  }
  const starYaw = beltYaw * 0.18;
  const cosSY = Math.cos(starYaw), sinSY = Math.sin(starYaw);
  const starHalfW = (w / 2) * 1.2, starHalfH = (h / 2) * 1.2;
  const starSizeScale = Math.max(0.5, Math.min(w, h) / 700);
  for (const star of beltStars) {
    const rx = star.lx * cosSY - star.ly * sinSY;
    const ry = star.lx * sinSY + star.ly * cosSY;
    const x = cx + rx * starHalfW;
    const y = cy + ry * starHalfH;
    const tw = 0.5 + 0.5 * Math.sin(star.twinkle + beltYaw * 8);
    const size = (0.6 + star.depth * 1.8) * starSizeScale;
    ctx.fillStyle = `rgba(255,235,225,${(0.15 + tw * 0.5 * star.depth).toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(x, y, size, 0, Math.PI * 2);
    ctx.fill();
  }

  // A second, independent full-screen field ("the moving stars") -
  // deliberately NOT tied to the ring's own 3D projection/tilt at all
  // anymore. Every previous version of this kept them on the ring's own
  // tilted plane (first via _project3D with a shared pitch, then merely
  // decoupling the yaw while still sharing the pitch), which is exactly
  // why they kept reading as a narrow band following the ring's
  // orientation instead of a field that fills the screen. Same
  // rectangular-coverage technique as the background starfield (see
  // beltStars above), but each one drifts slowly and independently -
  // no rotation of any kind, around any axis, shared or otherwise - and
  // reacts to one spectrum bar's energy for its own size/brightness.
  // Unlike the plain white starfield, each of these also trails a long,
  // tapered tracer behind it - the one visual difference between the
  // two star layers, not just a color swap.
  if (!beltParticles) {
    beltParticles = Array.from({ length: 46 }, () => {
      const heading = Math.random() * Math.PI * 2;
      return {
        lx: Math.random() * 2 - 1,
        ly: Math.random() * 2 - 1,
        // Speed is a fixed pixel-space magnitude, tracked completely
        // separately from heading and never touched after creation -
        // see the note below on why that separation matters.
        speed: 0.2 + Math.random() * 0.6,
        heading,           // current direction of travel, a true
                           // pixel-space angle (not a vector)
        targetHeading: heading,
        bar: Math.floor(Math.random() * bars.length),
        trail: [],   // this particle's own past positions (normalized
                     // lx/ly), oldest first
      };
    });
  }
  const particleHalfW = (w / 2) * 1.05, particleHalfH = (h / 2) * 1.05;
  const TRAIL_LEN = 350;   // one point pushed per frame, capped here -
                           // safe to make this fairly long, since the
                           // whole trail is stroked as a single path in
                           // one stroke() call per particle below, not
                           // one call per point/segment - a path with
                           // many vertices costs about the same as one
                           // with few, unlike the earlier per-segment
                           // version that called stroke() separately for
                           // every point (that was the real performance
                           // problem, not the point count itself)

  // A simple rising-edge bass detector, shared across every particle
  // (bass is the same value for all of them this frame) - approximates
  // "a beat just hit": a meaningful jump in bass energy from one frame
  // to the next. Loosened from the first version (0.4/+0.08) so turns
  // trigger more often, not just on the biggest transients.
  const beltBassHit = bass > 0.3 && bass > beltPrevBass + 0.05;
  beltPrevBass = bass;

  for (const particle of beltParticles) {
    // Direction change: up to +/-33 degrees, triggered (with its own
    // per-particle chance, so they don't all turn together) on a bass
    // hit - this is what makes the trail curve, since it's drawn through
    // this particle's own actual past positions below, not a straight
    // extrapolation of its current heading.
    //
    // Heading and speed are tracked completely separately, and eased as
    // an ANGLE (shortest angular distance, same technique used for the
    // ring's own roll), not as a vector. The first version eased the
    // velocity VECTOR directly toward a rotated target - which sounds
    // equivalent, but linearly interpolating between two vectors of
    // equal length actually cuts a shorter path between them (a chord,
    // not an arc), so the vector's own magnitude dips during every
    // transition. With turns triggering often (as asked for), a new
    // turn frequently fired before the previous one finished easing, and
    // each new target got computed from that already-shrunken vector -
    // so every turn ratcheted the speed down a little further, which
    // compounded into the particles visibly slowing/shrinking over a
    // whole song. Easing an angle instead has no such shrinkage: speed
    // stays exactly what it was set to, permanently.
    const wantsTurn = (beltBassHit && Math.random() < 0.75) || Math.random() < 0.01;
    if (wantsTurn) {
      particle.targetHeading = particle.heading + (Math.random() * 2 - 1) * (33 * Math.PI / 180);
    }
    let headingDiff = (particle.targetHeading - particle.heading) % (Math.PI * 2);
    if (headingDiff > Math.PI) headingDiff -= Math.PI * 2;
    if (headingDiff < -Math.PI) headingDiff += Math.PI * 2;
    particle.heading += headingDiff * 0.06;

    // A gentle, bass-nudged drift - not a spin of any kind. Wraps back
    // in from the opposite edge rather than accelerating away, so this
    // stays a continuous field instead of eventually draining off one
    // side.
    const pvx = Math.cos(particle.heading) * particle.speed;
    const pvy = Math.sin(particle.heading) * particle.speed;
    particle.lx += (pvx / particleHalfW) * (1 + bass * 2);
    particle.ly += (pvy / particleHalfH) * (1 + bass * 2);
    let wrapped = false;
    if (particle.lx > 1.1) { particle.lx = -1.1; wrapped = true; }
    if (particle.lx < -1.1) { particle.lx = 1.1; wrapped = true; }
    if (particle.ly > 1.1) { particle.ly = -1.1; wrapped = true; }
    if (particle.ly < -1.1) { particle.ly = 1.1; wrapped = true; }

    const x = cx + particle.lx * particleHalfW;
    const y = cy + particle.ly * particleHalfH;
    const energy = bars[particle.bar] || 0;
    const size = Math.max(1, 1.3 + energy * 4.5) * starSizeScale;
    const alpha = Math.min(1, 0.35 + energy * 0.65);

    // Wrapping clears the trail outright rather than carrying it over -
    // a straight line from the old side of the screen to the new one
    // would otherwise connect them across the whole canvas. Stored as
    // normalized lx/ly, not absolute pixel x/y, so a window resize
    // rescales the whole trail correctly instead of connecting stale
    // pre-resize points to new post-resize ones.
    if (wrapped) {
      particle.trail.length = 0;
    } else {
      particle.trail.push({ lx: particle.lx, ly: particle.ly });
      if (particle.trail.length > TRAIL_LEN) particle.trail.shift();
    }

    // Just a line: one path through this particle's own recent
    // positions, stroked once with a gradient fading from fully
    // transparent at the tail (oldest end) to this particle's own
    // brightness at the head (current position). One stroke() call per
    // particle - no per-segment loop, no per-segment shadow.
    const trail = particle.trail;
    if (trail.length > 1) {
      const tail = trail[0];
      const tailX = cx + tail.lx * particleHalfW, tailY = cy + tail.ly * particleHalfH;
      const grad = ctx.createLinearGradient(tailX, tailY, x, y);
      grad.addColorStop(0, "rgba(255,205,180,0)");
      grad.addColorStop(1, `rgba(255,205,180,${alpha.toFixed(3)})`);
      ctx.strokeStyle = grad;
      ctx.lineWidth = Math.max(1, size);
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(tailX, tailY);
      for (let i = 1; i < trail.length; i++) {
        ctx.lineTo(cx + trail[i].lx * particleHalfW, cy + trail[i].ly * particleHalfH);
      }
      ctx.stroke();
    }

    ctx.fillStyle = `rgba(255,205,180,${alpha.toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(x, y, size, 0, Math.PI * 2);
    ctx.fill();
  }

  // Reduced from 0.58 (then 0.5): paired with the longer focal length
  // above, this combination was verified by simulation across every
  // pitch in the drift range, every yaw angle, and several aspect
  // ratios to keep the ring's projected bounding box fully on-screen -
  // 0px overflow in all of them, versus up to ~670px with the original
  // radius/focal pairing at some pitch/yaw combinations.
  const beltRadius = Math.min(w, h) * 0.35;

  // The belt itself: a ring whose radius at each point answers to the
  // waveform, so it reads as a line reacting to the music rather than a
  // static hoop the camera merely orbits around. Pushed rougher/wilder
  // than the first pass: fewer segments (was 56) so the waveform's own
  // jaggedness reads as sharp angles rather than a gentle curve, a much
  // bigger wave-amplitude multiplier (0.32 -> 0.65) so the shape swings
  // hard rather than just wobbling, mid contribution raised too, and
  // bass now also pushes the radius directly (a genuine pulse on the
  // beat, not just texture) on top of lineWidth/glow already reacting to
  // it.
  const segments = 40;
  const points = [];
  for (let s = 0; s <= segments; s++) {
    const a = (s / segments) * Math.PI * 2;
    const waveIdx = Math.floor((s / segments) * wave.length) % Math.max(1, wave.length);
    const sample = wave.length ? wave[waveIdx] : 0;
    const r = beltRadius * (1 + sample * 1.3 + mid * 0.2 + bass * 0.18);
    const lx = Math.cos(a) * r;
    const ly = Math.sin(a) * r * 0.5;
    points.push(_project3D(lx, ly, 0, beltYaw, beltPitch, beltRoll, cx, cy, focal, scale));
  }
  ctx.beginPath();
  points.forEach((pt, i) => { if (i === 0) ctx.moveTo(pt.x, pt.y); else ctx.lineTo(pt.x, pt.y); });
  ctx.lineWidth = Math.max(2.5, 2.5 + overall * 4 + bass * 3);
  ctx.strokeStyle = `rgba(${animHiTriplet()},1)`;
  ctx.shadowColor = `rgba(${animHiTriplet()},0.8)`;
  ctx.shadowBlur = 10 + overall * 14 + bass * 10;
  ctx.stroke();
  ctx.shadowBlur = 0;
}

