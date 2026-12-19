/* melt.js - The Melt visualizer (vizMode 5).
   Part of the frontend, split from one app.js; index.html loads
   these in order as plain scripts sharing one global scope. */

/* ==========================================================================
   Melt-style warp visualizer (vizMode 5)
   ==========================================================================
   Inspired by the real "Smear" Sonique plugin (mykel & xplo, 2000), which
   works by continuously resampling its own previous frame through a
   per-pixel coordinate remap ("Movemap"), so anything drawn into it keeps
   getting dragged, spiraled or rippled by whatever transform is active -
   that resample-of-self is what produces the melt look, not any one single
   effect drawn fresh each frame. This is an original implementation of that
   technique, not a port of that plugin's code.

   PART 1 of this mode implements just that core warp engine, plus enough
   of a placeholder draw (the oscilloscope trace, in a single fixed color)
   to prove the buffer is actually warping frame to frame. Parts 2-4 (a
   proper 256-entry Colormap-style palette, Waveform-script-style paths,
   and Particle-script-style shapes) replace that placeholder without
   touching the warp engine itself. Part 5 adds the independent hold/fade
   rotation between presets.

   Run at a low-ish internal resolution (MELT_W x MELT_H) rather than the
   full visible canvas:
     - A true per-pixel remap needs a JS loop over every buffer pixel, every
       frame; at full canvas resolution (which can be many hundreds of
       thousands of pixels once devicePixelRatio is factored in) that loop
       alone could cost more per frame than the rest of this app's entire
       30fps budget.
     - Went 192x108 -> 384x216 -> 576x324 while chasing a reported
       slowdown, on the assumption that content-drawing optimizations
       (several were tried, on the waveform/particle side, in the git
       history around this point - all reverted) would keep pace with it.
       They didn't, and were themselves a mistake: several were built and
       benchmarked in isolation under Node, which has no real GPU/canvas
       pipeline and so cannot show whether hand-written pixel-blending
       loops are actually faster than native Canvas2D fill/stroke/arc
       calls in a real browser - in practice they were reported as worse,
       not better, and were reverted back to plain canvas calls
       (meltDrawWaveformScript/meltDrawParticleScript). Separately, the
       warp pass itself measured ~19ms/frame at 576x324 during a movemap
       crossfade, in isolation, before any content is drawn or the buffer
       is even shown - already the majority of a 33ms frame on its own, so
       no content-drawing change was ever going to fix that regardless.
       Reverted to 384x216 (2x the original 192x108, not 3x). The warp
       loop's own optimizations (see meltWarpFrame's comments -
       zero-allocation movemaps, shared radius/theta, precomputed
       coordinate tables) are kept, since those target a cost proven
       dominant by measurement rather than assumption, and are unaffected
       by which approach the content-drawing side uses. If this ever
       needs to come back down further, or go back up once there's
       headroom to spare, this is the one number to change - everything
       above scales with it automatically.
     - The softly-interpolated look this produces when the buffer is
       scaled up onto the visible canvas is not a compromise to hide - it
       is genuinely close to how a real-time software-rendered feedback
       effect actually looked at the resolutions common in 2000.

   That low-res CPU pass is now only the fallback. When WebGL2 is
   available (it is in WebView2), the GPU path further down runs the same
   idea - warp last frame, draw new content in, repeat - as fragment
   shaders at close to the window's own resolution, every display frame.
   It differs from the CPU pass in three ways that fix how the CPU pass
   looked, not just how fast it runs:
     - The buffer holds brightness, not color. Color comes from the
       palette at display time, the way the original indexed-color
       effects worked, so a palette change recolors everything at once
       and old colors can never get stranded in the trails.
     - Every frame fades a little (decay), so nothing sticks: a pixel that
       a movemap holds in place still fades out instead of keeping
       whatever color it last had forever.
     - Waveforms and particles are drawn into two separate brightness
       channels, each with its own palette, and new content only
       brightens what is there (max, not paint-over), so shapes in the
       middle can't flood the whole picture. */
const MELT_W = 384, MELT_H = 216;

/* Shared by the CPU and GPU paths: how far one frame moves things,
   relative to a 30fps frame, so the GPU path's 60fps runs at the same
   pace rather than twice as fast. */
let meltStepNow = 1;
/* Movement runs at the song's tempo, not its peaks. meltMoveStep is
   meltStepNow scaled by how fast the music is, and meltMoveClock is a
   clock that runs at that same speed. Everything that travels, turns or
   drifts (the warps, rotating rings, cubes, fireflies, sparks) uses
   these; things that dance to the music (shapes reaching out, waveform
   lines, brightness) still react to it directly. */
let meltMoveStep = 1;
let meltMoveClock = 0;
let meltTempo = 0.3;        // 0 = slow song .. 1 = fast song, eased
let meltTempoAvg = 0, meltTempoBeats = 2, meltTempoSince = 1;

/* Updates meltTempo and the movement step from this frame's spectrum.
   Bass hits (no closer than 0.2 s apart) go into a tally that forgets
   over about four seconds, giving hits per second; that eases over about
   two seconds, so a fast song speeds everything up and a slow one lets
   it float, and no single peak shows. Movement runs from half speed
   (slow or quiet) to one and a half times (fast). */
function meltUpdateTempo(bars) {
  const step = meltStepNow;
  const bass = bars.length ? _bandAvg(bars, 0, 4) : 0;
  meltTempoSince += step / 30;
  if (bass > meltTempoAvg + 0.05 && meltTempoSince > 0.2) {
    meltTempoBeats += 1;
    meltTempoSince = 0;
  }
  meltTempoAvg = meltTempoAvg * 0.85 + bass * 0.15;
  meltTempoBeats *= Math.exp(-step / (4 * 30));
  const pace = Math.min(1, meltTempoBeats / 4 / 3.5);   // 0..3.5 hits a second
  meltTempo += (pace - meltTempo) * (1 - Math.exp(-step / (2 * 30)));
  meltMoveStep = step * (0.5 + meltTempo);
  meltMoveClock += meltMoveStep / 30;
}
/* Where the waveform/particle scripts draw. Set by whichever path is
   drawing (see meltSetTarget): the CPU path draws palette colors into its
   low-res buffer, the GPU path draws brightness into a full-size overlay. */
let meltTgt = null;
/* Horizontal half-span, in script units, of the visible area. 1 for the
   CPU buffer (which stretches -1..1 over its whole width), the aspect
   ratio for the GPU overlay (which keeps circles round). Scripts that
   want to run edge to edge, like the scope trace, multiply by it. */
let meltSpan = 1;

/* Everything below depends only on MELT_W/MELT_H, which never change at
   runtime, so it's computed exactly once here rather than being redone
   for every pixel of every frame inside meltWarpFrame's hot loop:
     - MELT_NX/MELT_NY: the aspect-corrected -1..1 coordinate each column/
       row maps to (previously a division done per pixel, per frame).
     - MELT_WARP_SX_SCALE/X_OFFSET/Y_SCALE: the reverse conversion, source
       coordinate back to a buffer pixel index, reduced to one multiply-
       add instead of the divisions the original per-pixel version did. */
const MELT_ASPECT = MELT_W / MELT_H;
const MELT_NX = new Float32Array(MELT_W);
const MELT_NY = new Float32Array(MELT_H);
for (let px = 0; px < MELT_W; px++) {
  MELT_NX[px] = ((px / (MELT_W - 1)) * 2 - 1) * MELT_ASPECT;
}
for (let py = 0; py < MELT_H; py++) {
  MELT_NY[py] = (py / (MELT_H - 1)) * 2 - 1;
}
const MELT_WARP_SX_SCALE = (0.5 * (MELT_W - 1)) / MELT_ASPECT;
const MELT_WARP_X_OFFSET = 0.5 * (MELT_W - 1);
const MELT_WARP_Y_SCALE = 0.5 * (MELT_H - 1);

let meltCanvas = null;      // offscreen canvas holding the low-res buffer
let meltCtx = null;
let meltPixels = null;      // ImageData: current frame, about to be read from
let meltScratch = null;     // ImageData: next frame, being built
let meltInited = false;
let meltClock = 0;          // seconds - tracks actual elapsed wall-clock
                             // time (see meltLastFrameTime below), so it
                             // stays accurate regardless of whether real
                             // frame delivery is perfectly steady. Still
                             // naturally stops advancing whenever this
                             // mode isn't actually being polled/drawn,
                             // since nothing updates it unless drawMelt()
                             // itself runs.
let meltLastFrameTime = 0;  // performance.now() at the last drawMelt()
                             // call - used to compute the real elapsed
                             // time each frame represents, rather than
                             // assuming every call represents a fixed
                             // 1/30s. That fixed assumption was the
                             // actual bug behind melt seeming to
                             // transition much slower after returning
                             // from another view than after cycling
                             // through modes without ever leaving "now":
                             // if real frame delivery is ever irregular
                             // for any reason (a view switch doing DOM/
                             // layout work being an obvious candidate),
                             // meltClock drifted from real time
                             // regardless, since it had no way to know
                             // frames weren't landing on schedule.

/* ---------- Independent hold/fade scheduler (part 5) ----------
   Each of the four preset categories (movemap, colormap, waveform,
   particle) rotates and cross-fades entirely on its own clock, exactly
   the way the original plugin's vis.ini drove its own four categories:
   a "hold" duration for how long a preset stays active, a "fade" duration
   for the crossfade into the next one, and both randomized within +/-50%
   of their base value each time, so no two runs land on the same rhythm.

   A scheduler only tracks *which* index is active/incoming and *how far*
   the current fade has gotten (0..1, "blend"); it has no opinion on what a
   "preset" actually is. Each category's own draw code decides what to do
   with .a (current index), .b (incoming index, or -1 when not fading) and
   .blend. */
const MELT_HOLD_FADE = {
  movemap:  { hold: 14, fade: 3.0 },
  colormap: { hold: 11, fade: 2.5 },
  waveform: { hold: 13, fade: 2.5 },
  particle: { hold: 10, fade: 2.0 },
};

// +/-50% of base, matching the original's own "the actual value will be
// +/- 50% each time it is used" note for every one of its hold/fade knobs.
function meltJitter(base) {
  return base * (0.5 + Math.random());
}

function meltMakeScheduler(count, holdBase, fadeBase) {
  return {
    count, holdBase, fadeBase,
    a: Math.floor(Math.random() * count),
    b: -1,
    blend: 0,               // 0 = fully on `a`, 1 = fully on `b`
    // The very first hold, right after a fresh start, is capped short
    // (a few seconds) instead of the full jittered holdBase range.
    // meltJitter(holdBase) can roll up to 1.5x holdBase (up to ~21s for
    // the slowest category), and with four independent schedulers all
    // rolling fresh every time this mode starts, it's entirely possible
    // for all four to land on a long first hold at once - showing no
    // visible transition for a long stretch right when it starts.
    // meltTickScheduler computes every hold AFTER this first one from
    // sched.holdBase directly, unaffected by this - only the initial
    // wait is shortened, steady-state cycling pace is untouched.
    holdUntil: meltClock + meltJitter(Math.min(holdBase, 4)),
    fadeUntil: -1,
    fadeDuration: fadeBase,
    bag: [],                // what is still to come this round
    spinny: null,           // optional: which picks count as spinning
  };
}

/* The next pick. A pure random pick kept landing on the same few looks;
   now every one gets a turn, in shuffled order, before any repeats.

   If the scheduler has a `spinny` set (the GPU warps, where six of the
   ten styles spin), a round plays every calm style but only one fewer
   spinning style than calm ones, each spinning one between two calm
   ones, so a spinning warp is on screen well under half the time and
   never twice in a row. The spinning styles take turns from a queue of
   their own, so each still comes up every round or two. */
function _meltShuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function meltNextPick(sched) {
  if (!sched.bag.length) {
    const rest = [];
    for (let i = 0; i < sched.count; i++) if (i !== sched.a) rest.push(i);
    if (!sched.spinny) {
      sched.bag = _meltShuffle(rest);
    } else {
      const calm = _meltShuffle(rest.filter((m) => !sched.spinny.has(m)));
      const want = Math.max(1, calm.length - 1);
      const spin = [];
      if (!sched.spinQueue) sched.spinQueue = [];
      while (spin.length < want) {
        if (!sched.spinQueue.length) sched.spinQueue = _meltShuffle([...sched.spinny]);
        const m = sched.spinQueue.shift();
        if (m !== sched.a && !spin.includes(m)) spin.push(m);
      }
      // Calm, spin, calm, spin ... calm.
      for (let i = 0; i < calm.length; i++) {
        sched.bag.push(calm[i]);
        if (i < spin.length) sched.bag.push(spin[i]);
      }
    }
  }
  return sched.bag.shift();
}

function meltTickScheduler(sched) {
  if (sched.count <= 1) return; // nothing else to rotate to
  if (sched.b === -1) {
    if (meltClock < sched.holdUntil) return;
    sched.b = meltNextPick(sched);
    sched.fadeDuration = meltJitter(sched.fadeBase);
    sched.fadeUntil = meltClock + sched.fadeDuration;
    sched.blend = 0;
    return;
  }
  const remaining = sched.fadeUntil - meltClock;
  sched.blend = Math.max(0, Math.min(1, 1 - remaining / sched.fadeDuration));
  if (meltClock >= sched.fadeUntil) {
    sched.a = sched.b;
    sched.b = -1;
    sched.blend = 0;
    sched.holdUntil = meltClock + meltJitter(sched.holdBase);
  }
}

let meltMovemapSched = null;
let meltColormapSched = null;
let meltWaveformSched = null;
let meltParticleSched = null;
// Waveform and particle scripts carry their own per-instance state (random
// parameters picked once when a script becomes active, then reused every
// frame it runs) - two slots each, since during a crossfade the outgoing
// and incoming script are both running and drawing at once. Movemaps and
// colormaps are pure functions of their input with no such state, so they
// need nothing equivalent.
let meltWaveformStateA = null;
let meltWaveformStateB = null;
let meltParticleStateA = null;
let meltParticleStateB = null;

/* Runs every category's scheduler for one frame, and handles the state
   handoff a plain meltTickScheduler() call can't: when a category's `b`
   is newly assigned (a fade just started), build fresh per-instance state
   for the incoming script; when `b` drops back to -1 (a fade just
   finished), what was building in slot B becomes slot A, so the preset
   that's now current keeps the same per-instance state it had been
   running with all through the fade rather than restarting fresh. */
/* Movemaps and colormaps on the GPU path take a few random parameters
   each, picked when they're selected (same A/B slot handoff as the
   waveform and particle states below). The CPU path ignores these. */
let meltMapParA = null, meltMapParB = null;
let meltPalInstA = null, meltPalInstB = null;

function meltTickAllSchedulers() {
  const wasMapB = meltMovemapSched.b;
  meltTickScheduler(meltMovemapSched);
  if (meltMovemapSched.b !== -1 && meltMovemapSched.b !== wasMapB) {
    meltMapParB = meltMapParams(meltMovemapSched.b);
  } else if (wasMapB !== -1 && meltMovemapSched.b === -1) {
    meltMapParA = meltMapParB;
    meltMapParB = null;
  }

  const wasPalB = meltColormapSched.b;
  meltTickScheduler(meltColormapSched);
  if (meltColormapSched.b !== -1 && meltColormapSched.b !== wasPalB) {
    meltPalInstB = meltPalInst();
  } else if (wasPalB !== -1 && meltColormapSched.b === -1) {
    meltPalInstA = meltPalInstB;
    meltPalInstB = null;
  }

  const wasWaveB = meltWaveformSched.b;
  meltTickScheduler(meltWaveformSched);
  if (meltWaveformSched.b !== -1 && meltWaveformSched.b !== wasWaveB) {
    meltWaveformStateB = MELT_WAVEFORMS[meltWaveformSched.b].init();
  } else if (wasWaveB !== -1 && meltWaveformSched.b === -1) {
    meltWaveformStateA = meltWaveformStateB;
    meltWaveformStateB = null;
  }

  const wasPartB = meltParticleSched.b;
  meltTickScheduler(meltParticleSched);
  if (meltParticleSched.b !== -1 && meltParticleSched.b !== wasPartB) {
    meltParticleStateB = MELT_PARTICLES[meltParticleSched.b].init();
  } else if (wasPartB !== -1 && meltParticleSched.b === -1) {
    meltParticleStateA = meltParticleStateB;
    meltParticleStateB = null;
  }
}

/* Each movemap takes (x, y) in aspect-corrected -1..1 space plus that same
   point's radius/theta - precomputed once per pixel by the caller, since
   every movemap here is polar-based and would otherwise recompute the
   identical Math.hypot/Math.atan2 redundantly (and, during a crossfade,
   twice over - once per active movemap on the exact same input) - and
   writes [srcX, srcY] ("read last frame's color from here instead") into
   the `out` object the caller passes in, rather than returning a freshly
   allocated array. At hundreds of thousands of buffer pixels a frame, an
   allocation per call per movemap is enough garbage-collector pressure to
   matter; a reused output object is not. The radius/theta and srcRadius/
   srcTheta naming follows the polar move-function convention documented
   for Smear's own scripting language, which this reimplements in plain JS
   rather than a separate scripting layer. */
const MELT_MOVEMAPS = [
  // Spiral zoom inward with a slow counter-rotation - the classic
  // "melt into the centre" look.
  function spiralIn(x, y, radius, theta, out) {
    const srcRadius = radius * 0.87;
    const srcTheta = theta - 0.075;
    out.x = Math.cos(srcTheta) * srcRadius;
    out.y = Math.sin(srcTheta) * srcRadius;
  },
  // Slow spiral outward with a gentle ripple layered on the radius.
  // Rotation raised 0.015 -> 0.03 (a first attempt raised this to 0.05,
  // matching/exceeding spiralIn - too aggressive: reported as choppy and
  // distorting freshly-drawn content like the cube/sphere particles too
  // quickly to read clearly). This still gives a real floor at radii
  // where the ripple term cancels toward zero, without overshooting.
  function rippleOut(x, y, radius, theta, out) {
    const srcRadius = radius + 0.04 * Math.sin(6.2831853 * radius);
    const srcTheta = theta + 0.03;
    out.x = Math.cos(srcTheta) * srcRadius;
    out.y = Math.sin(srcTheta) * srcRadius;
  },
  // A gentle two-lobed pinch: radius pulled in harder along two opposing
  // axes than the other two, so a plain circle warps into a soft square-ish
  // pulse instead of staying uniform. Base shrink brought from 0.92-0.98
  // to 0.86-0.94 (a first attempt used 0.80-0.90, matching/exceeding
  // spiralIn - same overshoot problem as rippleOut above). Meaningfully
  // stronger than the original without being as aggressive as spiralIn
  // itself.
  function pinch(x, y, radius, theta, out) {
    const srcRadius = radius * (0.86 + 0.04 * (1 + Math.sin(6 * theta)));
    out.x = Math.cos(theta) * srcRadius;
    out.y = Math.sin(theta) * srcRadius;
  },
];

/* ---------- Colormap-style palette engine (part 2) ----------
   A 256-entry palette, generated by a small preset function rather than
   authored as a fixed gradient. Two conventions carried over deliberately:
     - a palette preset is handed `value` in 0..1 (0 = darkest/background,
       1 = brightest) and returns an RGB triple - this is the palette's own
       indexing convention.
     - anything actually *drawn* with the palette (a line, a particle) is
       instead handed a `fade` in 0..1 with the opposite sense (0 =
       brightest, 1 = background), matching how a 0..1 "how much to fade
       toward the background" value reads more naturally at the call site
       than an inverted brightness would. meltPaletteFade() below is the
       one place that conversion happens, so nothing else needs to
       remember it. */
const MELT_PALETTE_SIZE = 256;

let meltPalette = null;          // Uint8ClampedArray, MELT_PALETTE_SIZE*3 (rgb triples)
                                  // meltColormapSched (declared above) now
                                  // drives which preset(s) are active and
                                  // any in-progress crossfade; meltClock
                                  // (also declared above) stands in for
                                  // each preset's own $Time.
let meltPaletteStrings = null;   // 256 precomputed "rgb(...)" CSS strings,
                                  // one per meltPalette entry - rebuilt
                                  // alongside meltPalette itself, once a
                                  // frame, rather than formatting a fresh
                                  // string on every single stroke/fill call
                                  // (previously up to several hundred a
                                  // frame between the waveform and particle
                                  // layers, doubled during a crossfade).

function _hsvToRgb(h, s, v) {
  h = ((h % 1) + 1) % 1;
  s = Math.max(0, Math.min(1, s));
  v = Math.max(0, Math.min(1, v));
  const i = Math.floor(h * 6);
  const f = h * 6 - i;
  const p = v * (1 - s);
  const q = v * (1 - f * s);
  const t = v * (1 - (1 - f) * s);
  let r, g, b;
  switch (i % 6) {
    case 0: r = v; g = t; b = p; break;
    case 1: r = q; g = v; b = p; break;
    case 2: r = p; g = v; b = t; break;
    case 3: r = p; g = q; b = v; break;
    case 4: r = t; g = p; b = v; break;
    default: r = v; g = p; b = q; break;
  }
  return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
}

/* Each preset: useTime false means the palette is generated once and left
   alone; true means meltBuildPalette() re-runs every frame with an
   advancing `time`, for a palette that itself animates (a slowly cycling
   hue, for instance) independent of anything audio-driven. */
const MELT_COLORMAPS = [
  // A static 3-stop ramp - dark teal-green through cyan to near-white at
  // the top of the range. No time dependency, so this is built once.
  {
    useTime: false,
    fn(value) {
      if (value > 0.8) {
        const t = (value - 0.8) / 0.2;
        return [Math.round(t * 255), 255, Math.round(t * 255)];
      }
      if (value > 0.5) {
        const t = (value - 0.5) / 0.6;
        return [0, Math.round((0.5 + t) * 255), Math.round((0.5 - t) * 255)];
      }
      return [0, Math.round(value * 255), Math.round(value * 255)];
    },
  },
  // A slowly hue-cycling ramp: bright and saturated at low value, fading
  // toward black at high value, with the hue itself drifting over time.
  {
    useTime: true,
    fn(value, time) {
      const h = 0.02 * time;
      const s = 1;
      const v = 1 - Math.pow(value, 1.4);
      return _hsvToRgb(h, s, v);
    },
  },
  // A warmer variant closer to this app's own red accent color: hue
  // drifts through a narrow red-orange band rather than the full wheel.
  {
    useTime: true,
    fn(value, time) {
      const h = 0.02 + 0.03 * (0.5 + 0.5 * Math.sin(time * 0.15));
      const s = 1 - 0.5 * Math.pow(value, 2.5);
      const v = Math.pow(value, 0.8);
      return _hsvToRgb(h, s, v);
    },
  },
];

function meltBuildPalette() {
  if (!meltPalette) meltPalette = new Uint8ClampedArray(MELT_PALETTE_SIZE * 3);
  if (!meltPaletteStrings) meltPaletteStrings = new Array(MELT_PALETTE_SIZE);
  const sched = meltColormapSched;
  const cmA = MELT_COLORMAPS[sched.a];
  const cmB = sched.b !== -1 ? MELT_COLORMAPS[sched.b] : null;
  for (let i = 0; i < MELT_PALETTE_SIZE; i++) {
    const value = i / (MELT_PALETTE_SIZE - 1);
    const [ra, ga, ba] = cmA.fn(value, meltClock);
    let r = ra, g = ga, b = ba;
    if (cmB) {
      const [rb, gb, bb] = cmB.fn(value, meltClock);
      r = ra + (rb - ra) * sched.blend;
      g = ga + (gb - ga) * sched.blend;
      b = ba + (bb - ba) * sched.blend;
    }
    const o = i * 3;
    meltPalette[o] = r; meltPalette[o + 1] = g; meltPalette[o + 2] = b;
    meltPaletteStrings[i] = `rgb(${meltPalette[o]},${meltPalette[o + 1]},${meltPalette[o + 2]})`;
  }
}

/* The one place fade (0=brightest, 1=background) gets turned into an
   actual color, so nothing drawing with the palette has to remember the
   inversion between a palette's own `value` and a draw call's `fade`. A
   plain array lookup now, not a template-literal string build - see
   meltPaletteStrings above. */
function meltPaletteFade(fade) {
  const value = Math.max(0, Math.min(1, 1 - fade));
  const idx = Math.round(value * (MELT_PALETTE_SIZE - 1));
  return meltPaletteStrings[idx];
}

function meltInit() {
  meltCanvas = document.createElement("canvas");
  meltCanvas.width = MELT_W;
  meltCanvas.height = MELT_H;
  meltCtx = meltCanvas.getContext("2d", { willReadFrequently: true });
  meltCtx.fillStyle = "#000";
  meltCtx.fillRect(0, 0, MELT_W, MELT_H);
  meltPixels = meltCtx.getImageData(0, 0, MELT_W, MELT_H);
  meltScratch = meltCtx.createImageData(MELT_W, MELT_H);
  meltClock = 0;
  meltLastFrameTime = performance.now();

  // The GPU path has its own, larger sets of movemaps and colormaps.
  meltMovemapSched = meltMakeScheduler(
    meltGL ? MELT_GL_MOVEMAP_COUNT : MELT_MOVEMAPS.length,
    MELT_HOLD_FADE.movemap.hold, MELT_HOLD_FADE.movemap.fade);
  // Spiral, inward spiral, vortex, twin vortices, breathing turn, zoom.
  if (meltGL) meltMovemapSched.spinny = new Set([0, 1, 2, 7, 8, 9]);
  meltColormapSched = meltMakeScheduler(
    meltGL ? MELT_GL_COLORMAPS.length : MELT_COLORMAPS.length,
    MELT_HOLD_FADE.colormap.hold, MELT_HOLD_FADE.colormap.fade);
  meltMapParA = meltMapParams(meltMovemapSched.a);
  meltMapParB = null;
  meltPalInstA = meltPalInst();
  meltPalInstB = null;
  if (meltGL) meltGLClear();
  meltWaveformSched = meltMakeScheduler(
    MELT_WAVEFORMS.length, MELT_HOLD_FADE.waveform.hold, MELT_HOLD_FADE.waveform.fade);
  meltParticleSched = meltMakeScheduler(
    MELT_PARTICLES.length, MELT_HOLD_FADE.particle.hold, MELT_HOLD_FADE.particle.fade);

  meltWaveformStateA = MELT_WAVEFORMS[meltWaveformSched.a].init();
  meltWaveformStateB = null;
  meltParticleStateA = MELT_PARTICLES[meltParticleSched.a].init();
  meltParticleStateB = null;

  // Only the CPU path uses this palette. On the GPU path the colormap
  // pick indexes the GPU's longer list, which overran this one and threw
  // here, so Melt had to retry its start; the GPU builds its own palette
  // every frame (meltGLBuildPalette).
  if (!meltGL) meltBuildPalette();
  meltInited = true;
}

/* The warp pass: for every low-res pixel, ask the active movemap where in
   last frame's buffer to read this frame's color from, then copy it.
   Nearest-neighbour sampling, not bilinear - at this resolution, scaled up
   with the browser's own image smoothing on the final drawImage, the
   difference is not visible, and nearest-neighbour is one array read
   instead of four. */
// Reused every pixel, every frame, rather than movemaps allocating a
// fresh [x,y] each call - see the comment above MELT_MOVEMAPS.
const _meltOutA = { x: 0, y: 0 };
const _meltOutB = { x: 0, y: 0 };

function meltWarpFrame() {
  const w = MELT_W, h = MELT_H;
  const src = meltPixels.data;
  const dst = meltScratch.data;
  const sched = meltMovemapSched;
  const fnA = MELT_MOVEMAPS[sched.a];
  const fnB = sched.b !== -1 ? MELT_MOVEMAPS[sched.b] : null;
  const blend = sched.blend;
  const outA = _meltOutA, outB = _meltOutB;
  for (let py = 0; py < h; py++) {
    const ny = MELT_NY[py];
    const rowOffset = py * w;
    for (let px = 0; px < w; px++) {
      const nx = MELT_NX[px];
      // Shared by both movemaps when blending: computed once here rather
      // than once inside each movemap on the same (nx,ny), which is what
      // the per-movemap version used to do redundantly during a fade.
      const radius = Math.sqrt(nx * nx + ny * ny);
      const theta = Math.atan2(ny, nx);
      fnA(nx, ny, radius, theta, outA);
      let sx = outA.x, sy = outA.y;
      // Blending two movemaps means evaluating both for every pixel during
      // a crossfade - noticeably pricier than either alone, same as the
      // original plugin's own documented warning that movemap crossfades
      // are the single biggest performance cost in the whole effect.
      if (fnB) {
        fnB(nx, ny, radius, theta, outB);
        sx += (outB.x - sx) * blend;
        sy += (outB.y - sy) * blend;
      }
      const ix = Math.round(sx * MELT_WARP_SX_SCALE + MELT_WARP_X_OFFSET);
      const iy = Math.round(sy * MELT_WARP_Y_SCALE + MELT_WARP_Y_SCALE);
      const di = (rowOffset + px) * 4;
      if (ix < 0 || ix >= w || iy < 0 || iy >= h) {
        dst[di] = 0; dst[di + 1] = 0; dst[di + 2] = 0; dst[di + 3] = 255;
        continue;
      }
      // Fade a little every frame. Without it a pixel a movemap holds in
      // place (its fixed points) kept its color forever, which is what
      // showed as colors stuck behind the movement. The small subtraction
      // makes sure dim values reach zero instead of rounding back up.
      const si = (iy * w + ix) * 4;
      dst[di] = src[si] * 0.955 - 0.6; dst[di + 1] = src[si + 1] * 0.955 - 0.6;
      dst[di + 2] = src[si + 2] * 0.955 - 0.6; dst[di + 3] = 255;
    }
  }
  // Ping-pong the two buffers rather than copying: the scratch just built
  // becomes "current" for the draw step below, and next frame's warp will
  // read from it and write into what used to be current.
  const tmp = meltPixels; meltPixels = meltScratch; meltScratch = tmp;
}

/* ---------- Waveform-script-style paths (part 3) ----------
   Mirrors the Stutter Waveform script convention: init() builds whatever
   per-instance state the script needs (random per-selection parameters,
   the way a real Movemap's init picks its own random radii/speeds once
   and keeps them for its whole run), newline() updates that state once
   per frame, and step() is called once per point along the path (t in
   0..1) returning one {x,y,fade} per simultaneous path the script draws.
   x/y are in the same -1..1 space the movemaps use; fade follows the same
   0=brightest/1=background convention meltPaletteFade() already expects.

   Implemented directly as plain JS functions/closures rather than a
   second interpreted scripting language layered on top of the one this
   app is already written in - Stutter's own scripting layer existed
   because Sonique plugins were compiled, sandboxed native code with no
   other way to be end-user-editable; that constraint does not apply
   here, so a JS object literal per script is the equivalent expressive
   surface without the extra machinery. */
function _sampleArray(arr, t) {
  if (!arr.length) return 0;
  const idx = Math.min(arr.length - 1, Math.max(0, Math.round(t * (arr.length - 1))));
  return arr[idx];
}

/* A spectrum bar as "how much above the usual level". The bars are
   dB-scaled, so ordinary music already sits around half way up; shapes
   sized straight from them were large all the time, which is how the
   middle ended up covering everything. */
function _meltE(bars, t) {
  return Math.max(0, Math.min(1, (_sampleArray(bars, t) - 0.35) / 0.65));
}

/* _meltE for shapes that go once around a circle (t 0..1 is one full
   turn). Walking the spectrum straight round put the top bars, which
   hardly move, all in the top-right quarter, so that part sat still.
   Instead the spectrum runs out and back: bass at the right, upper mids
   at the left, top and bottom halves the same, and the start and end of
   the turn meet on matching bars. The top quarter of the bars is left
   out for the same reason. */
/* _meltE for the ring shapes (the bass burst outline, the ring of dots
   and the spokes), walking the spectrum once around the circle so the
   shape stays lopsided and changes all the time. `start` (0..1, picked
   at random each time the shape comes up) is where around the circle the
   walk begins, and the top quarter of the bars, which hardly move, is
   left out so no part of the ring sits still. */
function _meltRingWalk(bars, t, start) {
  return _meltE(bars, ((t + start) % 1) * 0.75);
}

function _meltRingE(bars, t) {
  return _meltE(bars, (1 - Math.abs(2 * t - 1)) * 0.75);
}

function _meltPoints(n) {
  return Array.from({ length: n }, () => ({ x: 0, y: 0, fade: 0 }));
}

/* Each script preallocates its own points once, in init() - one object per
   (path, step) pair, reused for the life of that script's run - and step()
   below mutates those objects in place rather than returning a fresh
   array-of-objects on every one of steps*numPaths calls, every frame
   (doubled during a crossfade). Building 64 or more small objects a call,
   many times a frame, was real, previously-unaddressed GC pressure -
   exactly the class of thing the movemap functions were fixed to avoid
   earlier, just never carried over to this layer. Distinct objects per
   step are still required (not one shared/reused scratch object): the
   caller needs all of a path's points at once to draw it, unlike a
   movemap's output, which is consumed immediately after each call. */
const MELT_WAVEFORMS = [
  // A single scope trace across the middle - the direct descendant of
  // the part 1/2 placeholder, now expressed as a proper waveform script.
  {
    numPaths: 1,
    steps: 64,
    init() {
      return { points: [Array.from({ length: 64 }, () => ({ x: 0, y: 0, fade: 0 }))] };
    },
    newline() {},
    step(state, t, i, wave) {
      const w = _sampleArray(wave, t);
      const p = state.points[0][i];
      p.x = (t * 2 - 1) * meltSpan; p.y = w * 0.5; p.fade = 1 - Math.min(1, Math.abs(w));
    },
  },
  // Three concentric rings, each centre slowly orbiting, radius pulsing
  // with amplitude - a callback to the "historical rings" waveform script
  // the original plugin shipped as a nod to its own predecessor.
  {
    numPaths: 3,
    steps: 64,
    init() {
      return {
        angle: 0,
        points: [
          Array.from({ length: 64 }, () => ({ x: 0, y: 0, fade: 0 })),
          Array.from({ length: 64 }, () => ({ x: 0, y: 0, fade: 0 })),
          Array.from({ length: 64 }, () => ({ x: 0, y: 0, fade: 0 })),
        ],
      };
    },
    newline(state) { state.angle += 0.01 * meltMoveStep; },
    step(state, t, i, wave) {
      const theta = t * Math.PI * 2;
      const w = _sampleArray(wave, t);
      for (let p = 0; p < 3; p++) {
        const centerAngle = state.angle + (p * Math.PI * 2) / 3;
        const cx = Math.cos(centerAngle) * 0.25;
        const cy = Math.sin(centerAngle) * 0.25;
        const r = 0.15 + Math.abs(w) * 0.35;
        const pt = state.points[p][i];
        pt.x = cx + Math.cos(theta) * r;
        pt.y = cy + Math.sin(theta) * r;
        pt.fade = 1 - Math.abs(w);
      }
    },
  },
  // A bass-driven radial burst built from the spectrum bars instead of
  // the raw waveform: walking t around a circle while radius follows
  // each bar's energy traces the whole spectrum as one closed shape.
  {
    numPaths: 1,
    steps: 32,
    init() {
      return {
        start: Math.random(),
        points: [Array.from({ length: 32 }, () => ({ x: 0, y: 0, fade: 0 }))],
      };
    },
    newline() {},
    step(state, t, i, wave, bars) {
      const e = _meltRingWalk(bars, t, state.start);
      const theta = t * Math.PI * 2;
      const r = 0.3 + e * 0.45;
      const p = state.points[0][i];
      p.x = Math.cos(theta) * r; p.y = Math.sin(theta) * r; p.fade = 1 - e;
    },
  },
  // Two scope traces mirrored above and below the middle, leaving the
  // centre itself clear.
  {
    numPaths: 2,
    steps: 64,
    init() { return { points: [_meltPoints(64), _meltPoints(64)] }; },
    newline() {},
    step(state, t, i, wave) {
      const w = _sampleArray(wave, t);
      const x = (t * 2 - 1) * meltSpan * 0.95;
      const y = 0.3 + w * 0.25;
      const fade = 1 - Math.min(1, Math.abs(w) * 1.5);
      const a = state.points[0][i], b = state.points[1][i];
      a.x = x; a.y = y; a.fade = fade;
      b.x = x; b.y = -y; b.fade = fade;
    },
  },
  // The wave plotted against a delayed copy of itself (an XY scope), so
  // the sound draws its own looping figure, slowly turning.
  {
    numPaths: 1,
    steps: 64,
    init() { return { angle: Math.random() * 6.28, points: [_meltPoints(64)] }; },
    newline(state) { state.angle += 0.008 * meltMoveStep; },
    step(state, t, i, wave) {
      const n = wave.length || 1;
      const a = wave[i % n] || 0, b = wave[(i + 16) % n] || 0;
      const c = Math.cos(state.angle), s = Math.sin(state.angle);
      const p = state.points[0][i];
      p.x = (a * c - b * s) * 0.8; p.y = (a * s + b * c) * 0.8;
      p.fade = 0.5 - Math.min(0.5, Math.abs(a) + Math.abs(b));
    },
  },
  // A turning spiral, the wave pushing it in and out along its length.
  {
    numPaths: 1,
    steps: 96,
    init() {
      return { angle: 0, dir: Math.random() < 0.5 ? -1 : 1, points: [_meltPoints(96)] };
    },
    newline(state) { state.angle += 0.02 * state.dir * meltMoveStep; },
    step(state, t, i, wave) {
      const w = _sampleArray(wave, t);
      const theta = t * Math.PI * 4 + state.angle;
      const r = 0.25 + t * 0.6 + w * 0.12;
      const p = state.points[0][i];
      p.x = Math.cos(theta) * r; p.y = Math.sin(theta) * r;
      p.fade = 1 - Math.min(1, Math.abs(w) * 1.5);
    },
  },
  // A scope trace through the middle that slowly rotates like a clock hand.
  {
    numPaths: 1,
    steps: 64,
    init() { return { angle: Math.random() * 6.28, points: [_meltPoints(64)] }; },
    newline(state) { state.angle += 0.006 * meltMoveStep; },
    step(state, t, i, wave) {
      const w = _sampleArray(wave, t);
      const x = (t * 2 - 1) * 0.9, y = w * 0.35;
      const c = Math.cos(state.angle), s = Math.sin(state.angle);
      const p = state.points[0][i];
      p.x = x * c - y * s; p.y = x * s + y * c;
      p.fade = 1 - Math.min(1, Math.abs(w) * 1.5);
    },
  },
  // A ring the wave wobbles around.
  {
    numPaths: 1,
    steps: 64,
    init() { return { points: [_meltPoints(64)] }; },
    newline() {},
    step(state, t, i, wave) {
      const w = _sampleArray(wave, t);
      const theta = t * Math.PI * 2;
      const r = 0.45 + w * 0.22;
      const p = state.points[0][i];
      p.x = Math.cos(theta) * r; p.y = Math.sin(theta) * r;
      p.fade = 1 - Math.min(1, Math.abs(w) * 1.5);
    },
  },
];

/* Points the scripts above and below to a drawing surface. The CPU path
   draws palette colors into its own buffer; the GPU path draws plain
   brightness into the overlay, waveforms in red and particles in green,
   since those two channels become its two palettes. */
function meltSetTarget(ctx, w, h, gpu) {
  meltTgt = {
    ctx, w, h,
    // CPU: script x/y -1..1 stretch across the whole buffer. GPU: one
    // unit is half the height, so shapes keep their proportions.
    toX: gpu ? (x) => w / 2 + x * h / 2 * MELT_GL_ZOOM : (x) => (x * 0.5 + 0.5) * w,
    toY: gpu ? (y) => h / 2 + y * h / 2 * MELT_GL_ZOOM : (y) => (y * 0.5 + 0.5) * h,
    // What the old 384-wide buffer counted as its width, for line and
    // dot sizes.
    unit: gpu ? h * MELT_ASPECT * 1.25 : w,
    waveColor: gpu ? meltGLIntensity(MELT_GL_RED) : meltPaletteFade,
    partColor: gpu ? meltGLIntensity(MELT_GL_GREEN) : meltPaletteFade,
  };
  meltSpan = gpu ? w / h / MELT_GL_ZOOM : 1;
}

function meltDrawWaveformScript(script, state, wave, bars, alpha) {
  if (alpha <= 0) return;
  script.newline(state, wave, bars);

  const n = script.steps;
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    script.step(state, t, i, wave, bars);
  }

  const { ctx, toX, toY, unit, waveColor } = meltTgt;

  ctx.globalAlpha = alpha;
  ctx.lineWidth = 1.5 * unit / MELT_W;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (let p = 0; p < script.numPaths; p++) {
    const pts = state.points[p];
    // One stroke for the whole path, brightness from how loud the path is
    // overall. It used to be a stroke per segment, for brightness varying
    // along the line, but each segment's rounded ends overlapped the next
    // one's, and on the GPU overlay (which adds brightness) every joint
    // showed up as a bright dot.
    let fade = 0;
    for (let i = 0; i < pts.length; i++) fade += pts[i].fade;
    ctx.strokeStyle = waveColor(Math.min(1, (fade / pts.length) * 0.8));
    ctx.beginPath();
    ctx.moveTo(toX(pts[0].x), toY(pts[0].y));
    for (let i = 1; i < pts.length; i++) ctx.lineTo(toX(pts[i].x), toY(pts[i].y));
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

/* Runs whichever waveform script(s) are currently active - during a
   crossfade that's the outgoing script drawn at (1-blend) opacity and the
   incoming one at (blend) opacity, both onto the same buffer, rather than
   trying to blend their geometry directly: two differently-shaped scripts
   (a scope trace fading into three orbiting rings, say) have no natural
   shared geometry to interpolate between, but a plain opacity crossfade
   reads correctly regardless of how different the two look. */
function meltDrawWaveforms(wave, bars) {
  if (!wave.length && !bars.length) return;
  const sched = meltWaveformSched;
  meltDrawWaveformScript(
    MELT_WAVEFORMS[sched.a], meltWaveformStateA, wave, bars, 1 - sched.blend);
  if (sched.b !== -1) {
    meltDrawWaveformScript(
      MELT_WAVEFORMS[sched.b], meltWaveformStateB, wave, bars, sched.blend);
  }
}

/* ---------- Particle-script-style shapes (part 4) ----------
   Mirrors the Stutter Particle script convention: init() builds
   per-instance state including how many particles this script draws
   (state.count), newframe() updates whatever per-frame animation state
   the script needs, and particle() is called once per particle (i in
   0..state.count-1) returning a position, size and style (1 = filled
   circle using size; 2 = a line from (x,y) to (xEnd,yEnd), size ignored -
   the same two styles Stutter's own Particle scripts supported) plus a
   fade in the same 0=brightest/1=background convention everything else
   here already uses. */
function _melt3DProject(x, y, z, yaw, pitch) {
  const cosY = Math.cos(yaw), sinY = Math.sin(yaw);
  const x1 = x * cosY + z * sinY;
  const z1 = -x * sinY + z * cosY;
  const cosP = Math.cos(pitch), sinP = Math.sin(pitch);
  const y2 = y * cosP - z1 * sinP;
  const z2 = y * sinP + z1 * cosP;
  const focal = 2.2;
  const depth = focal + z2;
  const p = focal / Math.max(depth, 0.3);
  return { x: x1 * p, y: y2 * p, p };
}

/* ---------- Shapes for the fly-through particle script ---------- */
const MELT_FLY_LAYERS = 3;    // shapes on screen at once
const MELT_FLY_START = 0.04;  // size a new shape starts at
const MELT_FLY_END = 1.6;     // about where it leaves the screen
const MELT_FLY_BENDS = 4;     // pieces each edge is bent into

function _meltGcd(a, b) { return b ? _meltGcd(b, a % b) : a; }

/* A new random shape starting at the given size: an n-gon (k = 1) or a {n/k}
   star, flat or as a prism, with random spin and tumble. At most 12
   corners, so at most 36 edges (two rings and the struts between). */
function _meltFlyShape(scale) {
  const n = 3 + Math.floor(Math.random() * 10);          // 3..12 corners
  const ks = [1];
  for (let k = 2; k * 2 < n; k++) if (_meltGcd(n, k) === 1) ks.push(k);
  // About half the time a star, when this n has one.
  const k = ks.length > 1 && Math.random() < 0.5
    ? ks[1 + Math.floor(Math.random() * (ks.length - 1))] : 1;
  const prism = Math.random() < 0.5;
  const depth = prism ? 0.25 + Math.random() * 0.35 : 0;
  const rings = prism ? [depth, -depth] : [0];
  const verts = [], edges = [];
  const turn = Math.random() * Math.PI * 2;
  rings.forEach((zr, r) => {
    for (let i = 0; i < n; i++) {
      const a = turn + (i / n) * Math.PI * 2;
      verts.push([Math.cos(a), Math.sin(a), zr]);
      edges.push([r * n + i, r * n + (i + k) % n]);
    }
  });
  if (prism) for (let i = 0; i < n; i++) edges.push([i, n + i]);
  const dir = () => (Math.random() < 0.5 ? -1 : 1);
  // The shape rocks back and forth rather than rolling over, so it keeps
  // facing the viewer: a flat shape turned edge-on is just a line. Prisms
  // rock further, to show their depth.
  const tumble = 0.01 + Math.random() * 0.02;
  return {
    scale, n, verts, edges, proj: new Float32Array(verts.length * 2),
    push: new Float32Array(verts.length),
    bend: new Float32Array(edges.length * MELT_FLY_BENDS),
    yawPh: Math.random() * 6.28, pitchPh: Math.random() * 6.28, spin: 0,
    tilt: prism ? 0.6 + Math.random() * 0.4 : 0.3 + Math.random() * 0.3,
    yawSpeed: dir() * tumble,
    pitchSpeed: dir() * tumble * (0.6 + Math.random() * 0.8),
    spinSpeed: dir() * (0.005 + Math.random() * 0.02),
  };
}

/* Each script preallocates one reusable output object in init(), and
   particle() mutates it in place and returns it, rather than allocating a
   fresh object literal on every one of state.count calls, every frame
   (doubled during a crossfade). Safe to share a single object here, unlike
   the waveform scripts above: each particle is drawn immediately after
   being computed (see meltDrawParticleScript's loop) and never needs to
   be remembered alongside any other particle's data afterward. */
const MELT_PARTICLES = [
  // One particle per position around a ring, each tracking one point of
  // the spectrum: the ring's radius at that point pulses with that bar's
  // own energy, so the whole ring reads as the spectrum bent into a loop.
  {
    init() {
      return {
        count: 24, start: Math.random(),
        out: { x: 0, y: 0, xEnd: 0, yEnd: 0, size: 0, style: 1, fade: 0 },
      };
    },
    newframe() {},
    particle(state, i, wave, bars) {
      const t = i / state.count;
      const theta = t * Math.PI * 2;
      const e = _meltRingWalk(bars, t, state.start);
      const r = 0.4 + e * 0.35;
      const o = state.out;
      o.x = Math.cos(theta) * r; o.y = Math.sin(theta) * r;
      o.size = 0.008 + e * 0.02; o.style = 1; o.fade = 1 - e;
      return o;
    },
  },
  // A rotating wireframe cube, its edges drawn as line-style particles -
  // directly modeled on the "rotating cube that pulses with the music"
  // particle script decoded from the plugin that inspired this mode.
  // Rotation speed is randomized once per selection (init runs once when
  // this script becomes active), same as that original's own per-instance
  // random $xrchange/$yrchange; scale pulses with the mid-band average.
  {
    init() {
      const dots = 4;   // subdivisions per edge, between corners
      const corners = [
        [1, 1, 1], [-1, 1, 1], [1, -1, 1], [-1, -1, 1],
        [1, 1, -1], [-1, 1, -1], [1, -1, -1], [-1, -1, -1],
      ];
      const edges = [
        [0, 1], [0, 2], [0, 4], [1, 3], [1, 5], [2, 3],
        [2, 6], [3, 7], [4, 5], [4, 6], [5, 7], [6, 7],
      ];
      const points = [];
      for (const [a, b] of edges) {
        for (let d = 0; d < dots; d++) {
          const t = d / dots;
          points.push(corners[a].map((v, k) => v + (corners[b][k] - v) * t));
        }
      }
      return {
        count: points.length, points, yaw: 0, pitch: 0, scale: 0.3,
        yawSpeed: 0.006 + Math.random() * 0.01,
        pitchSpeed: 0.004 + Math.random() * 0.008,
        out: { x: 0, y: 0, xEnd: 0, yEnd: 0, size: 0.012, style: 1, fade: 0 },
      };
    },
    newframe(state, wave, bars) {
      const mid = _bandAvg(bars, 6, 20);
      state.yaw += state.yawSpeed * meltMoveStep;
      state.pitch += state.pitchSpeed * meltMoveStep;
      state.scale = 0.28 + mid * 0.15;
    },
    particle(state, i) {
      const [x, y, z] = state.points[i];
      const proj = _melt3DProject(x, y, z, state.yaw, state.pitch);
      const o = state.out;
      o.x = proj.x * state.scale; o.y = proj.y * state.scale;
      o.fade = Math.max(0, 1 - proj.p * 0.7);
      return o;
    },
  },
  // A rotating dotted sphere - same rotation/projection machinery as the
  // cube above (same state shape, same _melt3DProject call), just with
  // points distributed evenly across a sphere's surface instead of along
  // a cube's edges. Uses the golden-angle (a "Fibonacci sphere") method
  // to spread points with roughly equal spacing and no pole clustering,
  // rather than a naive latitude/longitude grid which bunches points
  // tightly near the top and bottom.
  {
    init() {
      const count = 60;
      const golden = Math.PI * (3 - Math.sqrt(5));
      const points = [];
      for (let i = 0; i < count; i++) {
        const yv = 1 - (i / (count - 1)) * 2;               // 1 down to -1
        const radiusAtY = Math.sqrt(Math.max(0, 1 - yv * yv));
        const theta = golden * i;
        points.push([Math.cos(theta) * radiusAtY, yv, Math.sin(theta) * radiusAtY]);
      }
      return {
        count: points.length, points, yaw: 0, pitch: 0, scale: 0.3,
        yawSpeed: 0.006 + Math.random() * 0.01,
        pitchSpeed: 0.004 + Math.random() * 0.008,
        out: { x: 0, y: 0, xEnd: 0, yEnd: 0, size: 0.012, style: 1, fade: 0 },
      };
    },
    newframe(state, wave, bars) {
      const mid = _bandAvg(bars, 6, 20);
      state.yaw += state.yawSpeed * meltMoveStep;
      state.pitch += state.pitchSpeed * meltMoveStep;
      state.scale = 0.28 + mid * 0.15;
    },
    particle(state, i) {
      const [x, y, z] = state.points[i];
      const proj = _melt3DProject(x, y, z, state.yaw, state.pitch);
      const o = state.out;
      o.x = proj.x * state.scale; o.y = proj.y * state.scale;
      o.fade = Math.max(0, 1 - proj.p * 0.7);
      return o;
    },
  },
  // Spokes radiating out from a ring around the centre, one per bar, each a
  // line-style particle whose length is that bar's energy - the whole
  // spectrum drawn as a burst rather than a bar chart or a ring. They start
  // a little way out so the very middle stays clear.
  {
    init() {
      return {
        count: 32, start: Math.random(),
        out: { x: 0, y: 0, xEnd: 0, yEnd: 0, size: 0.008, style: 2, fade: 0 },
      };
    },
    newframe() {},
    particle(state, i, wave, bars) {
      const t = i / state.count;
      const theta = t * Math.PI * 2;
      const e = _meltRingWalk(bars, t, state.start);
      const rInner = 0.2, rOuter = 0.2 + e * 0.4;
      const o = state.out;
      o.x = Math.cos(theta) * rInner; o.y = Math.sin(theta) * rInner;
      o.xEnd = Math.cos(theta) * rOuter; o.yEnd = Math.sin(theta) * rOuter;
      o.fade = 1 - e;
      return o;
    },
  },
  // Fireflies: small dots on slow looping orbits all over the picture,
  // swelling a little with the bass.
  {
    init() {
      const orbits = [];
      for (let i = 0; i < 20; i++) {
        orbits.push({
          ax: 0.3 + Math.random() * 0.9, ay: 0.25 + Math.random() * 0.6,
          fx: 0.2 + Math.random() * 0.8, fy: 0.2 + Math.random() * 0.8,
          ph: Math.random() * 6.28,
        });
      }
      return {
        count: orbits.length, orbits, time: 0, glow: 0,
        out: { x: 0, y: 0, xEnd: 0, yEnd: 0, size: 0.01, style: 1, fade: 0.15 },
      };
    },
    newframe(state, wave, bars) {
      state.time += 0.033 * meltMoveStep;
      state.glow = _meltE(bars, 0.05);
    },
    particle(state, i) {
      const q = state.orbits[i];
      const o = state.out;
      o.x = Math.sin(state.time * q.fx + q.ph) * q.ax * meltSpan * 0.8;
      o.y = Math.cos(state.time * q.fy + q.ph * 1.3) * q.ay;
      o.size = 0.006 + state.glow * 0.012;
      return o;
    },
  },
  // Shapes flying out of the middle: a few at a time, each born small in
  // the centre and growing until it passes the edges of the screen, when a
  // new one starts small again. Each new shape is picked at random - a
  // plain polygon (triangle up to dodecagon) or a star - and is either
  // flat or a 3D prism, with its own spin and tumble.
  //
  // The growth is a steady rate of zoom (the size multiplies by the same
  // amount each moment), so it glides rather than crawling and then
  // rushing at the end. The music drives that rate, eased so the speed
  // swells and settles rather than jumping. Each corner is pushed out by
  // its own part of the spectrum and every edge bends with the waveform,
  // so the outline itself moves with the sound; a bass hit makes the
  // shapes swell for a moment.
  //
  // Stars only use {n/k} with n and k sharing no factor, so each is one
  // continuous line. That rules out the compound stars, the six-point
  // {6/2} (the Star of David) among them; a plain hexagon is still fine.
  {
    init() {
      const layers = [];
      for (let l = 0; l < MELT_FLY_LAYERS; l++) {
        // Spread evenly over the trip, measured in zoom.
        const along = (l + 0.5) / MELT_FLY_LAYERS;
        layers.push(_meltFlyShape(MELT_FLY_START * Math.pow(MELT_FLY_END / MELT_FLY_START, along)));
      }
      const segs = [];
      for (let i = 0; i < MELT_FLY_LAYERS * 36 * MELT_FLY_BENDS; i++) {
        segs.push({ x: 0, y: 0, xEnd: 0, yEnd: 0, size: 0.006, style: 2, fade: 0 });
      }
      return { count: 0, layers, segs, avg: 0, rate: 0.012, turn: 1, beats: 2, since: 1 };
    },
    newframe(state, wave, bars) {
      const step = meltStepNow;
      const bass = _bandAvg(bars, 0, 4);
      const mid = Math.max(0, Math.min(1, (_bandAvg(bars, 6, 20) - 0.35) / 0.65));

      // Movement follows the pace of the song, not its peaks: bass hits
      // are counted (no closer than 0.2 s apart) into a tally that
      // forgets over about four seconds, which gives hits per second.
      // Fast music flies and turns faster, slow music floats, and the
      // speed eases over a couple of seconds, so no single hit shows.
      state.since += step / 30;
      if (bass > state.avg + 0.05 && state.since > 0.2) {
        state.beats += 1;
        state.since = 0;
      }
      state.avg = state.avg * 0.85 + bass * 0.15;
      state.beats *= Math.exp(-step / (4 * 30));
      const pace = Math.min(1, state.beats / 4 / 3.5);   // 0..3.5 hits a second
      const paceEase = 1 - Math.exp(-step / (2 * 30));
      state.rate += ((0.006 + pace * 0.03) - state.rate) * paceEase;
      state.turn += ((0.4 + pace * 1.6) - state.turn) * paceEase;
      const grow = Math.exp(state.rate * step);
      const edge = Math.max(meltSpan, 0.6) * 1.5 + 0.3;

      const wn = wave.length;
      const bend = 0.05 + mid * 0.05;
      // How far the bends and corners move toward their new value each
      // step: the raw wave changes completely every frame, so following
      // it directly flickers.
      const ease = Math.min(1, 0.25 * step);
      let n = 0;
      for (let l = 0; l < state.layers.length; l++) {
        let sh = state.layers[l];
        sh.scale *= grow;
        if (sh.scale > edge) sh = state.layers[l] = _meltFlyShape(MELT_FLY_START);
        sh.yawPh += sh.yawSpeed * state.turn * step;
        sh.pitchPh += sh.pitchSpeed * state.turn * step;
        sh.spin += sh.spinSpeed * state.turn * step;
        const yaw = Math.sin(sh.yawPh) * sh.tilt, pitch = Math.sin(sh.pitchPh) * sh.tilt;

        const scale = sh.scale;
        // Fade in from the centre, full brightness about half way out.
        const along = Math.log(sh.scale / MELT_FLY_START) / Math.log(MELT_FLY_END / MELT_FLY_START);
        const fade = Math.max(0.05, Math.min(0.95, 1 - along * 1.8));
        const size = Math.min(0.007, 0.003 + scale * 0.003);
        const c = Math.cos(sh.spin), sn = Math.sin(sh.spin);
        const nc = sh.n, pts = sh.proj;
        for (let v = 0; v < sh.verts.length; v++) {
          const [x0, y0, z0] = sh.verts[v];
          // Each corner reaches out with its own slice of the spectrum.
          sh.push[v] += (_meltRingE(bars, (v % nc) / nc) - sh.push[v]) * ease;
          const push = 1 + sh.push[v] * 0.35;
          const x1 = x0 * push, y1 = y0 * push;
          const pr = _melt3DProject(x1 * c - y1 * sn, x1 * sn + y1 * c, z0, yaw, pitch);
          pts[v * 2] = pr.x * scale; pts[v * 2 + 1] = pr.y * scale;
        }
        for (let e = 0; e < sh.edges.length; e++) {
          const [va, vb] = sh.edges[e];
          const ax = pts[va * 2], ay = pts[va * 2 + 1];
          const bx = pts[vb * 2], by = pts[vb * 2 + 1];
          const dx = bx - ax, dy = by - ay;
          const len = Math.hypot(dx, dy) || 1;
          const nx = -dy / len, ny = dx / len;
          // Bend the edge sideways by the waveform, zero at both corners
          // so neighbouring edges still meet.
          let px = ax, py = ay;
          for (let k = 1; k <= MELT_FLY_BENDS; k++) {
            const t = k / MELT_FLY_BENDS;
            const w = wn ? wave[Math.floor(((e * 7 + k * 5) % 64) / 64 * wn)] : 0;
            const bi = e * MELT_FLY_BENDS + k - 1;
            sh.bend[bi] += (w - sh.bend[bi]) * ease;
            const off = Math.sin(t * Math.PI) * sh.bend[bi] * bend * scale;
            const qx = ax + dx * t + nx * off, qy = ay + dy * t + ny * off;
            const o = state.segs[n++];
            o.x = px; o.y = py; o.xEnd = qx; o.yEnd = qy;
            o.size = size; o.fade = fade;
            px = qx; py = qy;
          }
        }
      }
      state.count = n;
    },
    particle(state, i) {
      return state.segs[i];
    },
  },
  // A ring of sparks fired outward on each bass hit, fading as it goes.
  {
    init() {
      return {
        count: 18, r: 2, spin: Math.random() * 6.28, avg: 0,
        out: { x: 0, y: 0, xEnd: 0, yEnd: 0, size: 0.008, style: 1, fade: 1 },
      };
    },
    newframe(state, wave, bars) {
      const bass = _bandAvg(bars, 0, 4);
      if (bass > state.avg + 0.06 && state.r > 0.6) {
        state.r = 0.2;
        state.spin += 0.7;
      }
      state.avg = state.avg * 0.8 + bass * 0.2;
      state.r += 0.025 * meltMoveStep;
    },
    particle(state, i) {
      const a = state.spin + (i / state.count) * Math.PI * 2;
      const o = state.out;
      o.x = Math.cos(a) * state.r; o.y = Math.sin(a) * state.r;
      o.fade = Math.min(1, state.r * 0.9);
      return o;
    },
  },
];

function meltDrawParticleScript(script, state, wave, bars, alpha) {
  if (alpha <= 0) return;
  script.newframe(state, wave, bars);

  const { ctx, toX, toY, unit, partColor } = meltTgt;

  ctx.globalAlpha = alpha;
  ctx.lineCap = "round";
  for (let i = 0; i < state.count; i++) {
    const p = script.particle(state, i, wave, bars);
    const color = partColor(p.fade);
    if (p.style === 2) {
      ctx.strokeStyle = color;
      ctx.lineWidth = Math.max(1, (p.size || 0.01) * unit);
      ctx.beginPath();
      ctx.moveTo(toX(p.x), toY(p.y));
      ctx.lineTo(toX(p.xEnd), toY(p.yEnd));
      ctx.stroke();
    } else {
      ctx.fillStyle = color;
      const r = Math.max(0.6, (p.size || 0.02) * unit);
      ctx.beginPath();
      ctx.arc(toX(p.x), toY(p.y), r, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.globalAlpha = 1;
}

/* Same opacity-crossfade approach as the waveform layer, and for the same
   reason: two particle scripts (a ring burst fading into a rotating cube,
   say) have no shared geometry worth interpolating, but drawing both at
   complementary opacities reads as a clean crossfade regardless. */
function meltDrawParticles(wave, bars) {
  const sched = meltParticleSched;
  meltDrawParticleScript(
    MELT_PARTICLES[sched.a], meltParticleStateA, wave, bars, 1 - sched.blend);
  if (sched.b !== -1) {
    meltDrawParticleScript(
      MELT_PARTICLES[sched.b], meltParticleStateB, wave, bars, sched.blend);
  }
}

/* ==========================================================================
   GPU path (WebGL2)
   ==========================================================================
   Two brightness buffers ping-pong on the GPU: each frame the warp shader
   reads last frame's buffer through the active movemap (or a blend of
   two), fades it a little, and keeps the brighter of that and the newly
   drawn overlay. The show shader then turns the buffer's two channels
   into color through the two palette rows and draws it at the canvas's
   full size.

   The waveform and particle scripts still draw with ordinary 2D canvas
   calls, into an overlay canvas the size of the buffer, which is uploaded
   as a texture each frame. Drawing runs every display frame through
   requestAnimationFrame; the audio itself still arrives at the poll's
   ~30fps, and the newest frame is reused in between, which the trails
   smooth over.

   The buffer is capped at about 1920x1080 worth of pixels however large
   the window, so a 4K screen doesn't quadruple the work for detail the
   trails blur anyway. Half-float buffers are used when the GPU can render
   to them, so the fade is smooth all the way to black; otherwise 8-bit,
   with a slightly larger per-frame subtraction so dim values still reach
   zero instead of getting stuck one step above it. */
const MELT_GL_MOVEMAP_COUNT = 10;
const MELT_GL_MAX_PIXELS = 1920 * 1080;
/* How big the shapes are drawn: 1 would make one script unit half the
   height, which left everything bunched in the middle of a wide window. */
const MELT_GL_ZOOM = 1.7;
/* How much brightness survives each 30fps-sized step. High enough that
   trails reach the edges and fill the picture, low enough that they still
   clear rather than piling up. */
const MELT_GL_DECAY = 0.975;
let meltGL = null;          // set up on first use; null means the CPU path
let meltGLTried = false;    // only tried once: a failure or lost context
                             // stays on the CPU path for the session
let meltRaf = 0;
let meltLatestBars = [];
let meltLatestWave = [];

const MELT_GL_RED = Array.from({ length: 256 }, (_, i) => `rgb(${i},0,0)`);
const MELT_GL_GREEN = Array.from({ length: 256 }, (_, i) => `rgb(0,${i},0)`);
function meltGLIntensity(table) {
  return (fade) => table[Math.round(255 * (0.3 + 0.7 * Math.max(0, Math.min(1, 1 - fade))))];
}

/* Random parameters for one run of a GPU movemap (k.x..k.w in the
   shader's movemap()). Ranges keep every one of them gentle enough that
   freshly drawn shapes stay readable for a moment before melting. */
function meltMapParams(m) {
  const R = (a, b) => a + Math.random() * (b - a);
  const sg = () => (Math.random() < 0.5 ? -1 : 1);
  switch (m) {
    case 0: return [R(0.975, 0.99), sg() * R(0.005, 0.025), 0, 0];
    case 1: return [R(1.008, 1.025), sg() * R(0.01, 0.03), 0, 0];
    case 2: return [R(2, 6), sg() * R(0.01, 0.03), 0, 0];
    case 3: return [R(10, 25), R(1, 3), sg() * R(0.5, 1.5), 0];
    case 4: return [Math.floor(R(3, 8)), R(0.5, 2), sg(), 0];
    case 5: return [R(2, 6), R(2, 6), 0, 0];
    case 6: return [R(2, 5), R(2, 5), R(0.5, 1.5), 0];
    case 7: return [R(0.45, 0.8), sg() * R(0.04, 0.09), 0, 0];
    case 8: return [R(0.5, 1.5), sg() * R(0.01, 0.03), 0, 0];
    default: return [0, sg() * R(0.003, 0.012), 0, 0];
  }
}

// Per-run randomness for a GPU colormap: a starting hue, and how far the
// second (particle) palette is turned round the color wheel from the first.
function meltPalInst() {
  return { h0: Math.random(), shift: 0.25 + Math.random() * 0.3 };
}

function _meltHsv(h, s, v) {
  const [r, g, b] = _hsvToRgb(h, s, v);
  return [r / 255, g / 255, b / 255];
}

// Piecewise-linear gradient through [position, r, g, b] stops, all 0..1.
function _meltRamp(stops, v) {
  for (let i = 1; i < stops.length; i++) {
    if (v <= stops[i][0]) {
      const a = stops[i - 1], b = stops[i];
      const t = (v - a[0]) / ((b[0] - a[0]) || 1);
      return [a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, a[3] + (b[3] - a[3]) * t];
    }
  }
  const l = stops[stops.length - 1];
  return [l[1], l[2], l[3]];
}

/* GPU colormaps: value 0..1 brightness to an [r, g, b] in 0..1. Every one
   of them is black at 0, so faded trails really disappear. */
const MELT_GL_COLORMAPS = [
  // Drifting rainbow.
  (v, time, k) => _meltHsv(k.h0 + v * 0.45 + time * 0.03, 0.85 - 0.5 * v * v * v, Math.pow(v, 0.8)),
  // Fire.
  (v) => _meltRamp([[0, 0, 0, 0], [0.35, 0.55, 0.05, 0.02], [0.65, 1, 0.45, 0.05],
    [0.88, 1, 0.9, 0.35], [1, 1, 1, 0.9]], v),
  // Ice.
  (v) => _meltRamp([[0, 0, 0, 0], [0.4, 0.02, 0.12, 0.5], [0.7, 0.1, 0.6, 1], [1, 0.85, 1, 1]], v),
  // The app's own accent color, up to white.
  (v) => {
    const c = typeof animHiRgb === "object" && animHiRgb
      ? [animHiRgb.r / 255, animHiRgb.g / 255, animHiRgb.b / 255] : [0.9, 0.25, 0.2];
    return _meltRamp([[0, 0, 0, 0], [0.6, c[0], c[1], c[2]], [1, 1, 1, 1]], v);
  },
  // Sunset: purple through magenta to orange.
  (v, time) => _meltHsv(0.78 + v * 0.3 + 0.03 * Math.sin(time * 0.2),
    0.9 - 0.6 * Math.pow(v, 3), Math.pow(v, 0.75)),
  // Acid green.
  (v) => _meltRamp([[0, 0, 0, 0], [0.45, 0, 0.4, 0.1], [0.75, 0.5, 1, 0.1], [1, 1, 1, 0.6]], v),
  // Banded neon: hue steps in bands, so the trails show contour lines.
  (v, time, k) => _meltHsv(k.h0 + 0.5 * Math.round(v * 3) / 3 + time * 0.02, 0.8, Math.pow(v, 0.8)),
];

// Turns an rgb (0..1) round the color wheel by `turns`, keeping brightness.
function _meltHueTurn(c, turns) {
  const a = turns * Math.PI * 2, co = Math.cos(a), si = Math.sin(a);
  const [r, g, b] = c;
  return [
    r * (0.299 + 0.701 * co + 0.168 * si) + g * (0.587 - 0.587 * co + 0.330 * si) + b * (0.114 - 0.114 * co - 0.497 * si),
    r * (0.299 - 0.299 * co - 0.328 * si) + g * (0.587 + 0.413 * co + 0.035 * si) + b * (0.114 - 0.114 * co + 0.292 * si),
    r * (0.299 - 0.300 * co + 1.250 * si) + g * (0.587 - 0.588 * co - 1.050 * si) + b * (0.114 + 0.886 * co - 0.203 * si),
  ];
}

const meltGLPalBytes = new Uint8Array(256 * 2 * 4);
function meltGLBuildPalette() {
  const s = meltColormapSched;
  const fa = MELT_GL_COLORMAPS[s.a];
  const fb = s.b !== -1 ? MELT_GL_COLORMAPS[s.b] : null;
  const ka = meltPalInstA, kb = meltPalInstB || ka;
  const blend = fb ? s.blend : 0;
  const shift = ka.shift + (kb.shift - ka.shift) * blend + meltClock * 0.01;
  const out = meltGLPalBytes;
  for (let i = 0; i < 256; i++) {
    const v = i / 255;
    let c = fa(v, meltClock, ka);
    if (fb) {
      const d = fb(v, meltClock, kb);
      c = [c[0] + (d[0] - c[0]) * blend, c[1] + (d[1] - c[1]) * blend, c[2] + (d[2] - c[2]) * blend];
    }
    const c2 = _meltHueTurn(c, shift);
    const o1 = i * 4, o2 = (256 + i) * 4;
    for (let k = 0; k < 3; k++) {
      out[o1 + k] = Math.max(0, Math.min(255, c[k] * 255));
      out[o2 + k] = Math.max(0, Math.min(255, c2[k] * 255));
    }
    out[o1 + 3] = 255; out[o2 + 3] = 255;
  }
}

const MELT_GL_VS = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

/* Each movemap gives, for a point p (aspect-corrected, -1..1 vertically,
   y up), where to read last frame's buffer from. uStep scales every move
   to the real time the frame covers, so 60fps and 30fps move at the same
   speed. Reading from nearer the middle makes things flow outward, from
   further out makes them flow inward. */
const MELT_GL_WARP_FS = `#version 300 es
precision highp float;
uniform sampler2D uPrev;
uniform sampler2D uOver;
uniform vec2 uRes;
uniform float uAspect;
uniform int uMapA;
uniform int uMapB;
uniform float uBlend;
uniform vec4 uParA;
uniform vec4 uParB;
uniform float uStep;
uniform float uTime;
uniform float uBass;
uniform float uDecay;
uniform float uFloor;
in vec2 vUv;
out vec4 outColor;

vec2 rot(vec2 p, float a) {
  float c = cos(a), s = sin(a);
  return vec2(c * p.x - s * p.y, s * p.x + c * p.y);
}

vec2 movemap(int m, vec2 p, vec4 k) {
  float S = uStep;
  float r = length(p);
  if (m == 0) {           // slow outward spiral
    return rot(p, -k.y * S) * pow(k.x, S);
  } else if (m == 1) {    // drawn inward into the middle, turning
    return rot(p, k.y * S) * pow(k.x, S);
  } else if (m == 2) {    // vortex, spinning fastest near the middle
    return rot(p, S * k.y / (r * r * k.x + 0.25)) * pow(0.996, S);
  } else if (m == 3) {    // ripples running through the rings
    float nr = r + S * 0.012 * sin(r * k.x - uTime * k.y);
    return rot(p * (nr / max(r, 1e-4)), 0.006 * S * k.z);
  } else if (m == 4) {    // petals
    float th = atan(p.y, p.x);
    float f = pow(1.0 - 0.02 * (0.5 + 0.5 * sin(k.x * th + uTime * k.y)), S);
    return rot(p * f, S * 0.004 * k.z);
  } else if (m == 5) {    // dripping down, swaying
    return p + S * vec2(0.004 * sin(p.y * k.x + uTime),
                        0.011 * (0.6 + 0.4 * sin(p.x * k.y + uTime * 0.7)));
  } else if (m == 6) {    // flowing water
    return p + S * 0.009 * vec2(sin(p.y * k.x + uTime * k.z), cos(p.x * k.y - uTime * 0.8));
  } else if (m == 7) {    // two vortices turning opposite ways
    // Each vortex's pull is added as an offset that fades with distance,
    // so the two blend into each other. Picking one vortex per half
    // instead left a hard seam down the middle.
    vec2 c1 = vec2(k.x, 0.0), c2 = vec2(-k.x, 0.0);
    vec2 q1 = p - c1, q2 = p - c2;
    vec2 off = rot(q1, S * k.y * exp(-dot(q1, q1) * 3.0)) - q1
             + rot(q2, -S * k.y * exp(-dot(q2, q2) * 3.0)) - q2;
    return (p + off) * pow(0.995, S);
  } else if (m == 8) {    // breathing: rings swell and shrink, turning
    float f = pow(1.0 - 0.012 * sin(uTime * k.x + r * 4.0), S);
    return rot(p, S * k.y * sin(uTime * 0.5)) * f;
  }
  // 9: zoom whose speed follows the song's tempo (see meltUpdateTempo)
  return rot(p, S * k.y) * pow(0.993 - 0.03 * uBass, S);
}

void main() {
  vec2 p = vUv * 2.0 - 1.0;
  p.x *= uAspect;
  vec2 s = movemap(uMapA, p, uParA);
  if (uMapB >= 0) s = mix(s, movemap(uMapB, p, uParB), uBlend);
  vec2 uv = vec2(s.x / uAspect, s.y) * 0.5 + 0.5;
  // Four slightly offset reads instead of one: a little softening every
  // frame, which is what turns trails into smooth smears instead of
  // jagged copies.
  vec2 d = 0.35 / uRes;
  vec2 c = (texture(uPrev, uv + vec2(d.x, d.y)).rg + texture(uPrev, uv + vec2(-d.x, d.y)).rg
          + texture(uPrev, uv + vec2(d.x, -d.y)).rg + texture(uPrev, uv - d).rg) * 0.25;
  c = max(c * uDecay - uFloor, 0.0);
  c = max(c, texture(uOver, vUv).rg);
  outColor = vec4(c, 0.0, 1.0);
}`;

const MELT_GL_SHOW_FS = `#version 300 es
precision highp float;
uniform sampler2D uBuf;
uniform sampler2D uPal;
in vec2 vUv;
out vec4 outColor;
void main() {
  vec2 v = clamp(texture(uBuf, vUv).rg, 0.0, 1.0);
  vec3 a = texture(uPal, vec2(v.r * (255.0 / 256.0) + 0.5 / 256.0, 0.25)).rgb;
  vec3 b = texture(uPal, vec2(v.g * (255.0 / 256.0) + 0.5 / 256.0, 0.75)).rgb;
  outColor = vec4(min(a + b, 1.0), 1.0);
}`;

function meltGLProgram(gl, fsSource) {
  const make = (type, src) => {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      console.warn("melt shader:", gl.getShaderInfoLog(sh));
      return null;
    }
    return sh;
  };
  const vs = make(gl.VERTEX_SHADER, MELT_GL_VS);
  const fs = make(gl.FRAGMENT_SHADER, fsSource);
  if (!vs || !fs) return null;
  const p = gl.createProgram();
  gl.attachShader(p, vs);
  gl.attachShader(p, fs);
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    console.warn("melt program:", gl.getProgramInfoLog(p));
    return null;
  }
  const locs = new Map();
  return { p, u: (name) => {
    if (!locs.has(name)) locs.set(name, gl.getUniformLocation(p, name));
    return locs.get(name);
  } };
}

function meltGLTexture(gl) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return t;
}

function meltGLSetup() {
  meltGLTried = true;
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2", {
      alpha: false, antialias: false, depth: false, stencil: false,
      premultipliedAlpha: false, preserveDrawingBuffer: false,
    });
    if (!gl) return;
    const warp = meltGLProgram(gl, MELT_GL_WARP_FS);
    const show = meltGLProgram(gl, MELT_GL_SHOW_FS);
    if (!warp || !show) return;
    const over = meltGLTexture(gl);
    const pal = meltGLTexture(gl);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const ocanvas = document.createElement("canvas");
    const octx = ocanvas.getContext("2d");
    if (!octx) return;
    canvas.addEventListener("webglcontextlost", (e) => {
      // Lost (driver reset, GPU switched): carry on with the CPU path
      // from the next frame rather than showing nothing.
      e.preventDefault();
      meltGL = null;
      meltInited = false;
    });
    meltGL = {
      gl, canvas, warp, show, over, pal, ocanvas, octx,
      float: !!gl.getExtension("EXT_color_buffer_float"),
      vao: gl.createVertexArray(),
      tex: [null, null], fb: [null, null], cur: 0, fw: 0, fh: 0,
    };
  } catch (e) {
    meltGL = null;
  }
}

function meltGLClear() {
  const g = meltGL;
  if (!g || !g.fb[0]) return;
  const gl = g.gl;
  for (const fb of g.fb) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.viewport(0, 0, g.fw, g.fh);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
}

function meltGLResize(w, h) {
  const g = meltGL, gl = g.gl;
  if (g.canvas.width !== w || g.canvas.height !== h) {
    g.canvas.width = w;
    g.canvas.height = h;
  }
  const scale = Math.min(1, Math.sqrt(MELT_GL_MAX_PIXELS / (w * h)));
  const fw = Math.max(64, Math.round(w * scale));
  const fh = Math.max(36, Math.round(h * scale));
  if (fw === g.fw && fh === g.fh) return;
  for (let i = 0; i < 2; i++) {
    if (g.tex[i]) gl.deleteTexture(g.tex[i]);
    if (g.fb[i]) gl.deleteFramebuffer(g.fb[i]);
    const t = meltGLTexture(gl);
    // Reads past the edge reflect back in rather than reading black, so
    // a movemap pulling inward fills the edges from what is already
    // there instead of drawing a black border.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.MIRRORED_REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.MIRRORED_REPEAT);
    if (g.float) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, fw, fh, 0, gl.RGBA, gl.HALF_FLOAT, null);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, fw, fh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    g.tex[i] = t;
    g.fb[i] = fb;
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE && g.float) {
      // Advertised but not actually renderable here: drop to 8-bit.
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      g.float = false;
      g.fw = 0;
      meltGLResize(w, h);
      return;
    }
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  g.fw = fw;
  g.fh = fh;
  g.ocanvas.width = fw;
  g.ocanvas.height = fh;
  meltGLClear();
}

function meltGLFrame(ctx, w, h) {
  const g = meltGL, gl = g.gl;
  const now = performance.now();
  const dt = Math.min(0.1, Math.max(0, (now - meltLastFrameTime) / 1000));
  meltLastFrameTime = now;
  meltClock += dt;
  meltStepNow = dt * 30;
  meltTickAllSchedulers();
  meltGLResize(w, h);

  const bars = meltLatestBars, wave = meltLatestWave;
  meltUpdateTempo(bars);

  // New content, as brightness: waveforms in red, particles in green.
  // "lighter" adds them, so a particle crossing a line doesn't erase it.
  const o = g.octx;
  o.globalCompositeOperation = "source-over";
  o.clearRect(0, 0, g.fw, g.fh);
  o.globalCompositeOperation = "lighter";
  meltSetTarget(o, g.fw, g.fh, true);
  meltDrawWaveforms(wave, bars);
  meltDrawParticles(wave, bars);
  o.globalCompositeOperation = "source-over";
  o.globalAlpha = 1;

  gl.bindTexture(gl.TEXTURE_2D, g.over);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, g.ocanvas);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);

  // Warp last frame into the other buffer, with the new content in.
  const ms = meltMovemapSched;
  const src = g.cur, dst = 1 - src;
  gl.bindVertexArray(g.vao);
  gl.useProgram(g.warp.p);
  gl.bindFramebuffer(gl.FRAMEBUFFER, g.fb[dst]);
  gl.viewport(0, 0, g.fw, g.fh);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, g.tex[src]);
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, g.over);
  const u = g.warp.u;
  gl.uniform1i(u("uPrev"), 0);
  gl.uniform1i(u("uOver"), 1);
  gl.uniform2f(u("uRes"), g.fw, g.fh);
  gl.uniform1f(u("uAspect"), g.fw / g.fh);
  gl.uniform1i(u("uMapA"), ms.a);
  gl.uniform1i(u("uMapB"), ms.b);
  gl.uniform1f(u("uBlend"), ms.blend);
  gl.uniform4fv(u("uParA"), meltMapParA);
  gl.uniform4fv(u("uParB"), meltMapParB || meltMapParA);
  gl.uniform1f(u("uStep"), meltMoveStep);
  gl.uniform1f(u("uTime"), meltMoveClock);
  gl.uniform1f(u("uBass"), meltTempo);
  gl.uniform1f(u("uDecay"), Math.pow(MELT_GL_DECAY, meltStepNow));
  gl.uniform1f(u("uFloor"), (g.float ? 0.0015 : 0.004) * meltStepNow);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  g.cur = dst;

  // Palette, then color the buffer onto the full-size canvas.
  meltGLBuildPalette();
  gl.activeTexture(gl.TEXTURE2);
  gl.bindTexture(gl.TEXTURE_2D, g.pal);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 2, gl.RGBA, gl.UNSIGNED_BYTE, meltGLPalBytes);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, w, h);
  gl.useProgram(g.show.p);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, g.tex[dst]);
  gl.uniform1i(g.show.u("uBuf"), 0);
  gl.uniform1i(g.show.u("uPal"), 2);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  gl.activeTexture(gl.TEXTURE0);

  ctx.drawImage(g.canvas, 0, 0, w, h);
}

/* Runs the GPU path once per display frame while Melt is showing and
   playing. Pausing, leaving Now Playing or switching mode just lets it
   stop; the last frame stays on the canvas, as it does for the other
   modes, and the next frame from vizPoll starts it again. */
function meltGLLoop() {
  meltRaf = 0;
  if (!meltGL || !meltInited || vizMode !== 5 || view !== "now" || !state.playing) return;
  const c = $("visualizer");
  if (c.classList.contains("hidden") || !vizW || !vizH) return;
  meltGLFrame(c.getContext("2d"), vizW, vizH);
  meltRaf = requestAnimationFrame(meltGLLoop);
}

function drawMelt(ctx, w, h, bars, wave) {
  if (!meltGLTried) meltGLSetup();
  if (!meltInited) meltInit();

  if (meltGL) {
    // Just hand over the newest audio; the display-rate loop draws.
    meltLatestBars = bars;
    meltLatestWave = wave;
    if (!meltRaf) {
      meltGLFrame(ctx, w, h);
      meltRaf = requestAnimationFrame(meltGLLoop);
    }
    return;
  }

  // CPU fallback from here on.
  //
  // Advance the shared frame clock and let every category's independent
  // hold/fade scheduler catch up to it - this is the part 5 rotation that
  // replaces parts 1-4's fixed preset picks with the real vis.ini-style
  // behavior: each category holding, then crossfading to a new random
  // pick, entirely on its own randomized timer.
  //
  // Advances by actual measured elapsed time, not a fixed 1/30s
  // assumption - the fixed assumption was the real bug behind
  // transitions seeming much slower after returning from another view
  // than after cycling through modes without ever leaving "now": if
  // real frame delivery is ever irregular (a view switch doing DOM/
  // layout work is an obvious candidate), meltClock drifted from real
  // time regardless, since it had no way to know frames weren't landing
  // on schedule - a fixed assumption always claims "1/30s passed" even
  // when the actual gap was much larger. Clamped to 0.1s so a genuinely
  // long gap (the tab backgrounded, a very slow frame) doesn't cause
  // meltClock to leap forward and skip past transitions instead of just
  // running them at the normal pace once frames resume.
  const _meltNow = performance.now();
  const _meltDt = Math.min(0.1, Math.max(0, (_meltNow - meltLastFrameTime) / 1000));
  meltLastFrameTime = _meltNow;
  meltClock += _meltDt;
  meltStepNow = _meltDt * 30;
  meltTickAllSchedulers();
  meltUpdateTempo(bars);

  // 1. Warp: resample the buffer we ended last frame with through the
  //    active movemap (or a blend of two, mid-crossfade), producing this
  //    frame's starting point.
  meltWarpFrame();

  // 2. Get that warped buffer onto the actual canvas element so normal
  //    canvas draw calls (the waveform paths and particle shapes) can be
  //    layered on top of it with real strokes/fills rather than manual
  //    pixel writes.
  meltCtx.putImageData(meltPixels, 0, 0);

  // 3. Rebuild the palette every frame: cheap (256 entries) regardless of
  //    whether the active colormap animates over time or two are being
  //    crossfaded, so there is no reason to special-case either.
  meltBuildPalette();

  // 4. New content for this frame, drawn with ordinary canvas calls.
  meltSetTarget(meltCtx, MELT_W, MELT_H, false);
  meltDrawWaveforms(wave, bars);
  meltDrawParticles(wave, bars);

  // 5. Re-capture the buffer, now including what was just drawn, so next
  //    frame's warp pass carries it forward too - this is what makes a
  //    stroke drawn once keep spiraling/rippling on every subsequent
  //    frame instead of only appearing for one.
  meltPixels = meltCtx.getImageData(0, 0, MELT_W, MELT_H);

  // 6. Blit the low-res buffer up to the full visible canvas. The browser's
  //    own image smoothing does the upscale interpolation for free.
  ctx.imageSmoothingEnabled = true;
  ctx.clearRect(0, 0, w, h);
  ctx.drawImage(meltCanvas, 0, 0, MELT_W, MELT_H, 0, 0, w, h);
}

$("nowplaying").addEventListener("dblclick", cycleVisualizer);

