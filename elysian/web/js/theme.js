/* theme.js - The accent color: theme application, color animation and the picker.
   Part of the frontend, split from one app.js; index.html loads
   these in order as plain scripts sharing one global scope. */

/* ---------- theme color ---------- */

// hexToHsl, hslToHex, hexToRgbTriplet, deriveNeutrals and deriveTheme now
// live in index.html's own early inline script, not here: that script
// runs before first paint specifically so it can apply the saved theme
// before anything renders with style.css's plain default, and applyTheme
// below needs the exact same derivation, not a second copy of it that
// could drift out of sync. A classic <script> shares one scope with
// everything loaded after it, so they are already in scope here.

// Canvas fillStyle/strokeStyle cannot read CSS custom properties, so the
// waveform/spectrum/oscilloscope/tunnel/belt drawing code below reads
// these plain JS variables instead - kept in sync with the CSS variables
// by applyTheme(). Melt (vizMode 5) uses its own independent palette
// system entirely and never reads these.
//
// Seeded from the same color index.html already applied before paint,
// when available, rather than hardcoded to the original red: without
// this, the first real tick's applyTheme() call (still needed - see
// prev.themeColor below) would find these sitting at the red default
// and animate the waveform/visualizer from red to the actual saved
// color over the next 220ms, a small but real leftover of the exact
// flash the rest of this fix removes everywhere else.
const ELYSIAN_INITIAL_SHADES =
  /^#[0-9a-fA-F]{6}$/.test(window.ELYSIAN_INITIAL_THEME_COLOR || "")
    ? deriveTheme(window.ELYSIAN_INITIAL_THEME_COLOR) : null;
let themeHi = ELYSIAN_INITIAL_SHADES ? ELYSIAN_INITIAL_SHADES.hi : "#e04b3c";
let themeDim = ELYSIAN_INITIAL_SHADES ? ELYSIAN_INITIAL_SHADES.dim : "#8e2b24";
let themeHiRgb = ELYSIAN_INITIAL_SHADES
  ? hexToRgbTriplet(ELYSIAN_INITIAL_SHADES.hi) : "224,75,60";

// The canvas-drawn colors animate smoothly toward these targets instead
// of jumping instantly - see startColorAnimation below. themeHi/themeDim/
// themeHiRgb above stay as the immediate target (read by the picker's
// own logic); animHiRgb/animDimRgb below are what the drawing code
// actually paints with, each frame, while catching up to that target.
let animHiRgb = ELYSIAN_INITIAL_SHADES
  ? hexToRgb(ELYSIAN_INITIAL_SHADES.hi) : { r: 224, g: 75, b: 60 };
let animDimRgb = ELYSIAN_INITIAL_SHADES
  ? hexToRgb(ELYSIAN_INITIAL_SHADES.dim) : { r: 142, g: 43, b: 36 };
let colorAnimFromHi = null, colorAnimFromDim = null;
let colorAnimTargetHi = null, colorAnimTargetDim = null;
let colorAnimStart = 0, colorAnimHandle = null;
const COLOR_ANIM_MS = 220;

function lerp(a, b, t) { return a + (b - a) * t; }

function startColorAnimation(targetHi, targetDim) {
  colorAnimFromHi = { ...animHiRgb };
  colorAnimFromDim = { ...animDimRgb };
  colorAnimTargetHi = targetHi;
  colorAnimTargetDim = targetDim;
  colorAnimStart = performance.now();
  if (colorAnimHandle) return; // already animating; the new target above
                                // is picked up by the in-flight loop
  const step = () => {
    const t = Math.min(1, (performance.now() - colorAnimStart) / COLOR_ANIM_MS);
    animHiRgb = {
      r: lerp(colorAnimFromHi.r, colorAnimTargetHi.r, t),
      g: lerp(colorAnimFromHi.g, colorAnimTargetHi.g, t),
      b: lerp(colorAnimFromHi.b, colorAnimTargetHi.b, t),
    };
    animDimRgb = {
      r: lerp(colorAnimFromDim.r, colorAnimTargetDim.r, t),
      g: lerp(colorAnimFromDim.g, colorAnimTargetDim.g, t),
      b: lerp(colorAnimFromDim.b, colorAnimTargetDim.b, t),
    };
    // Only the waveform needs an explicit nudge to redraw - it skips
    // redrawing when nothing about position/size/peaks changed since
    // the last paint. The other canvas visualizers already redraw every
    // frame on their own as part of reacting to the music, so they pick
    // up the animated color on their next frame regardless.
    prev.waveSig = null;
    if (t < 1) {
      colorAnimHandle = requestAnimationFrame(step);
    } else {
      colorAnimHandle = null;
    }
  };
  colorAnimHandle = requestAnimationFrame(step);
}

function animHiCss() {
  return `rgb(${Math.round(animHiRgb.r)},${Math.round(animHiRgb.g)},${Math.round(animHiRgb.b)})`;
}
function animDimCss() {
  return `rgb(${Math.round(animDimRgb.r)},${Math.round(animDimRgb.g)},${Math.round(animDimRgb.b)})`;
}
function animHiTriplet() {
  return `${Math.round(animHiRgb.r)},${Math.round(animHiRgb.g)},${Math.round(animHiRgb.b)}`;
}

function applyTheme(baseHex) {
  if (!/^#[0-9a-fA-F]{6}$/.test(baseHex || "")) return;
  const shades = deriveTheme(baseHex);
  const neutrals = deriveNeutrals(baseHex);
  const root = document.documentElement.style;
  root.setProperty("--accent-hi", shades.hi);
  root.setProperty("--accent", shades.accent);
  root.setProperty("--accent-rgb", hexToRgbTriplet(shades.accent).replace(/,/g, " "));
  root.setProperty("--accent-dim", shades.dim);
  root.setProperty("--accent-wash", shades.wash);
  root.setProperty("--panel", neutrals.panel);
  root.setProperty("--panel-rgb", hexToRgbTriplet(neutrals.panel).replace(/,/g, " "));
  root.setProperty("--panel-2", neutrals.panel2);
  root.setProperty("--line", neutrals.line);
  root.setProperty("--slider-track", neutrals.sliderTrack);
  root.setProperty("--tctl-hover", neutrals.tctlHover);
  root.setProperty("--scrollbar-thumb", neutrals.scrollbarThumb);
  root.setProperty("--tctl-active", neutrals.tctlActive);
  root.setProperty("--scrollbar-thumb-hover", neutrals.scrollbarThumbHover);
  themeHi = shades.hi;
  themeDim = shades.dim;
  themeHiRgb = hexToRgbTriplet(shades.hi);
  startColorAnimation(hexToRgb(shades.hi), hexToRgb(shades.dim));
}

// ---- custom HSV picker: RGB<->HSV, independent from the HSL helpers
// above (those serve deriveTheme/deriveNeutrals specifically) ----
function hexToRgb(hex) {
  hex = hex.replace("#", "");
  return {
    r: parseInt(hex.slice(0, 2), 16),
    g: parseInt(hex.slice(2, 4), 16),
    b: parseInt(hex.slice(4, 6), 16),
  };
}
function rgbToHex(r, g, b) {
  const toHex = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}
function rgbToHsv(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h;
  if (d === 0) h = 0;
  else if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return { h, s: max === 0 ? 0 : (d / max) * 100, v: max * 100 };
}
function hsvToRgb(h, s, v) {
  s /= 100; v /= 100;
  const c = v * s;
  const x = c * (1 - Math.abs((h / 60) % 2 - 1));
  const m = v - c;
  let r, g, b;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return { r: (r + m) * 255, g: (g + m) * 255, b: (b + m) * 255 };
}

const SV_W = 200, SV_H = 160, HUE_W = 20, HUE_H = 160;
let pickerH = 5.5, pickerS = 72.6, pickerV = 87.8;

function drawSVSquare(hue) {
  const ctx = $("themecolor-sv").getContext("2d");
  const hueRgb = hsvToRgb(hue, 100, 100);
  ctx.fillStyle = `rgb(${Math.round(hueRgb.r)},${Math.round(hueRgb.g)},${Math.round(hueRgb.b)})`;
  ctx.fillRect(0, 0, SV_W, SV_H);
  // White -> transparent left to right adds the saturation falloff;
  // transparent -> black top to bottom adds the value falloff - the
  // standard two-gradient technique for rendering an HSV square over a
  // solid hue fill.
  const satGrad = ctx.createLinearGradient(0, 0, SV_W, 0);
  satGrad.addColorStop(0, "rgba(255,255,255,1)");
  satGrad.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = satGrad;
  ctx.fillRect(0, 0, SV_W, SV_H);
  const valGrad = ctx.createLinearGradient(0, 0, 0, SV_H);
  valGrad.addColorStop(0, "rgba(0,0,0,0)");
  valGrad.addColorStop(1, "rgba(0,0,0,1)");
  ctx.fillStyle = valGrad;
  ctx.fillRect(0, 0, SV_W, SV_H);
}

function drawHueStrip() {
  const ctx = $("themecolor-hue").getContext("2d");
  const grad = ctx.createLinearGradient(0, 0, 0, HUE_H);
  for (const deg of [0, 60, 120, 180, 240, 300, 360]) {
    const rgb = hsvToRgb(deg, 100, 100);
    grad.addColorStop(deg / 360, `rgb(${Math.round(rgb.r)},${Math.round(rgb.g)},${Math.round(rgb.b)})`);
  }
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, HUE_W, HUE_H);
}

function initThemeColorCanvases() {
  const dpr = window.devicePixelRatio || 1;
  for (const [id, w, h] of [["themecolor-sv", SV_W, SV_H], ["themecolor-hue", HUE_W, HUE_H]]) {
    const c = $(id);
    c.width = w * dpr; c.height = h * dpr;
    c.style.width = w + "px"; c.style.height = h + "px";
    c.getContext("2d").scale(dpr, dpr);
  }
  drawHueStrip(); // static - never depends on picker state
}

function pickerHexNow() {
  const rgb = hsvToRgb(pickerH, pickerS, pickerV);
  return rgbToHex(rgb.r, rgb.g, rgb.b);
}

function renderPickerUI() {
  const hex = pickerHexNow();
  $("themecolor-sv-cursor").style.left = (pickerS / 100 * SV_W) + "px";
  $("themecolor-sv-cursor").style.top = ((1 - pickerV / 100) * SV_H) + "px";
  $("themecolor-hue-cursor").style.top = (pickerH / 360 * HUE_H) + "px";
  $("themecolor-preview").style.background = hex;
  $("themecolor-hex").value = hex;
  const rgb = hsvToRgb(pickerH, pickerS, pickerV);
  $("themecolor-r").value = Math.round(rgb.r);
  $("themecolor-g").value = Math.round(rgb.g);
  $("themecolor-b").value = Math.round(rgb.b);
  // Live preview across the whole app as the picker is adjusted, but not
  // persisted yet - only OK actually commits this.
  applyTheme(hex);
}

function setPickerFromHex(hex) {
  const rgb = hexToRgb(hex);
  const hsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
  pickerH = hsv.h; pickerS = hsv.s; pickerV = hsv.v;
  drawSVSquare(pickerH);
  renderPickerUI();
}

initThemeColorCanvases();

const svWrap = $("themecolor-sv-wrap");
let svDragging = false;
function svFromPointer(e) {
  const rect = $("themecolor-sv").getBoundingClientRect();
  const s = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) * 100;
  const v = (1 - Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height))) * 100;
  pickerS = s; pickerV = v;
  renderPickerUI();
}
svWrap.addEventListener("pointerdown", (e) => {
  svDragging = true;
  svWrap.setPointerCapture(e.pointerId);
  svFromPointer(e);
});
svWrap.addEventListener("pointermove", (e) => { if (svDragging) svFromPointer(e); });
function svEndDrag() { svDragging = false; }
svWrap.addEventListener("pointerup", svEndDrag);
svWrap.addEventListener("pointercancel", svEndDrag);

const hueWrap = $("themecolor-hue-wrap");
let hueDragging = false;
function hueFromPointer(e) {
  const rect = $("themecolor-hue").getBoundingClientRect();
  pickerH = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)) * 360;
  drawSVSquare(pickerH);
  renderPickerUI();
}
hueWrap.addEventListener("pointerdown", (e) => {
  hueDragging = true;
  hueWrap.setPointerCapture(e.pointerId);
  hueFromPointer(e);
});
hueWrap.addEventListener("pointermove", (e) => { if (hueDragging) hueFromPointer(e); });
function hueEndDrag() { hueDragging = false; }
hueWrap.addEventListener("pointerup", hueEndDrag);
hueWrap.addEventListener("pointercancel", hueEndDrag);

$("themecolor-hex").addEventListener("input", () => {
  let v = $("themecolor-hex").value.trim();
  if (v && !v.startsWith("#")) v = "#" + v;
  if (/^#[0-9a-fA-F]{6}$/.test(v)) setPickerFromHex(v);
});
function onRgbFieldChange() {
  const clamp = (v) => Math.max(0, Math.min(255, parseInt(v, 10) || 0));
  const r = clamp($("themecolor-r").value);
  const g = clamp($("themecolor-g").value);
  const b = clamp($("themecolor-b").value);
  const hsv = rgbToHsv(r, g, b);
  pickerH = hsv.h; pickerS = hsv.s; pickerV = hsv.v;
  drawSVSquare(pickerH);
  renderPickerUI();
}
$("themecolor-r").addEventListener("input", onRgbFieldChange);
$("themecolor-g").addEventListener("input", onRgbFieldChange);
$("themecolor-b").addEventListener("input", onRgbFieldChange);

// The color last actually committed (persisted), captured the moment the
// modal opens so Cancel can revert to it - applyTheme() above overwrites
// themeHi with whatever is being live-previewed, so this has to be
// captured separately, before any preview interaction happens.
let themeModalPrevColor = "#e04b3c";

function openThemeColorModal() {
  themeModalPrevColor = themeHi;
  setPickerFromHex(themeHi);
  $("themecolormodal").classList.add("show");
}
function closeThemeColorModal() {
  $("themecolormodal").classList.remove("show");
}

wire("theme-color-btn", openThemeColorModal);

wire("themecolor-default", () => setPickerFromHex("#e04b3c"));

wire("themecolor-cancel", () => {
  applyTheme(themeModalPrevColor);
  closeThemeColorModal();
});

wire("themecolor-ok", () => {
  const hex = pickerHexNow();
  applyTheme(hex);
  const a = api();
  if (a) a.set_theme_color(hex);
  closeThemeColorModal();
});

