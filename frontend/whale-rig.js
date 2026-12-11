/**
 * Face, head and spring-physics rig for the whale-maid companion.
 *
 * Kinematics, expressions and part deformation adapted from "Nano Banana 3 ×
 * WebGL2 Live2D Rig Viewer" (viewer/rig.js,
 * https://github.com/fanhhh1103/nano-banana-3-live2d-rig, commit 19dd886).
 * Copyright (c) 2026 Evan (@evanpunk2077). MIT License; the full notice is in
 * models/companion/ATTRIBUTION.md.
 *
 * AI Tutor changes: the studio UI, sliders and camera controls are removed.
 * On the page, head yaw/pitch come only from the accepted hardware pose; in the
 * XR room a viewer look turns her toward the child instead. Companion moods,
 * greetings and pointer gaze add local expression on top. A still mode renders
 * the settled pose for prefers-reduced-motion.
 */
import { Spring1D } from './whale-engine.js';

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const lerp = (a, b, t) => a + (b - a) * t;
const smoothstep = (e0, e1, x) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};
const softLimit = (value, limit) => limit * Math.tanh(value / limit);

function rotateAround(x, y, px, py, rad) {
  const dx = x - px;
  const dy = y - py;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [px + dx * c - dy * s, py + dx * s + dy * c];
}

const NEUTRAL = Object.freeze({
  eyeL: 1, eyeR: 1, brow: 0, browAng: 0, browArch: 0, browAsym: 0, mouth: 0, blush: 0.18,
  headX: 0, headY: 0, headZ: 0, gazeX: 0, gazeY: 0, earDrop: 0, mouthPout: 0, mouthSurp: 0, pupilScale: 1,
});

/** Expression targets per companion mood. Head offsets stay small so hardware alignment reads clearly. */
export const MOOD_EXPRESSIONS = Object.freeze({
  idle: { ...NEUTRAL, brow: 0.06, browArch: 0.12, blush: 0.2, earDrop: 0.06 },
  listening: { ...NEUTRAL, eyeL: 1.05, eyeR: 1.05, brow: 0.42, browAng: 0.16, browArch: 0.46, blush: 0.3,
    headY: -2.5, headZ: 6.5, gazeY: -0.04, earDrop: 0.58, pupilScale: 1.04 },
  thinking: { ...NEUTRAL, eyeL: 0.88, eyeR: 0.95, brow: -0.18, browAng: -0.32, browArch: -0.1, browAsym: 0.45,
    blush: 0.14, headX: 4, headY: 4, headZ: -7.5, gazeX: 0.34, gazeY: 0.16, earDrop: -0.22, mouthPout: 1, pupilScale: 0.97 },
  speaking: { ...NEUTRAL, eyeL: 0.92, eyeR: 0.92, brow: 0.24, browAng: 0.2, browArch: 0.34, blush: 0.34,
    headY: 1, headZ: 2.5, earDrop: 0.3, pupilScale: 1.02 },
});
const WINK = Object.freeze({ ...NEUTRAL, eyeR: 0, brow: 0.35, browArch: 0.35, mouth: 0.95, blush: 0.38,
  headX: 3, headY: 2, headZ: 8.5, gazeX: -0.06, gazeY: 0.02, earDrop: 0.3, pupilScale: 1.02 });

export const GREETING_SECONDS = 2.6;

export class WhaleRig {
  constructor(engine, manifest) {
    this.engine = engine;
    this.manifest = manifest;
    const aspect = manifest.canvasW / manifest.canvasH;
    const at = ([u, v]) => [(u * 2 - 1) * aspect, 1 - v * 2];
    const A = manifest.anchors;
    this.anchors = {
      neck: at(A.neck), head: at(A.headCenter), eyeL: at(A.eyeL), eyeR: at(A.eyeR),
      mouth: at(A.mouth), earL: at(A.earL), earR: at(A.earR), ahoge: at(A.ahoge),
      tail: at(A.tailRoot), waist: at(A.waist),
      faceW: A.faceRadius[0] * 2 * aspect, faceH: A.faceRadius[1] * 2,
      lashL: A.eyeLLashDrop || 0.014, lashR: A.eyeRLashDrop || 0.016,
    };
    this.anchors.browL = A.browL ? at(A.browL) : [this.anchors.eyeL[0], this.anchors.eyeL[1] + 0.055];
    this.anchors.browR = A.browR ? at(A.browR) : [this.anchors.eyeR[0], this.anchors.eyeR[1] + 0.055];

    this.state = { ...MOOD_EXPRESSIONS.idle, bodyX: 0, bodyZ: 0, breath: 0.5 };
    this.target = { ...MOOD_EXPRESSIONS.idle };
    this.mood = 'idle';
    this.hardware = { yaw: 0, pitch: 0 };
    this.viewerLook = null;
    this.pointer = null;
    this.gesture = null;
    this.motion = null;
    this.time = 0;
    this.blink = { countdown: 2.4, phase: 0, value: 1 };
    this.previous = { headX: 0, headY: 0, headZ: 0, bodyX: 0 };
    this.springs = {
      bangsX: new Spring1D(135, 11.5), bangsY: new Spring1D(160, 13),
      sideHairL: new Spring1D(92, 8.2), sideHairR: new Spring1D(88, 8),
      backHair: new Spring1D(52, 5.8), backHairTip: new Spring1D(34, 4.4),
      ahoge: new Spring1D(115, 5.2), earL: new Spring1D(105, 8.5), earR: new Spring1D(105, 8.5),
      tailBase: new Spring1D(44, 4.8), tailTip: new Spring1D(28, 3.6),
      chestY: new Spring1D(140, 10), hopY: new Spring1D(180, 12.5),
    };
  }

  /** Accepted hardware head angles in degrees (positive yaw: screen right, positive pitch: up). */
  setHardwareHead(yaw, pitch) {
    this.hardware = { yaw: Number.isFinite(yaw) ? yaw : 0, pitch: Number.isFinite(pitch) ? pitch : 0 };
  }

  /** Rig head angles for the hardware pose: a soft limit keeps large PTZ angles readable on a 2D face. */
  hardwareHead() {
    return { x: softLimit(this.hardware.yaw * 0.9, 24), y: softLimit(this.hardware.pitch * 0.9, 18) };
  }

  /**
   * Direction of a virtual viewer in degrees (positive yaw: screen right,
   * positive pitch: up), or null. Only the XR room sets this, where the child
   * wearing the headset is the viewer: the head turns part of the way and the
   * eyes cover the rest. It never reads, invents or sends PTZ samples.
   */
  setViewerLook(yaw, pitch) {
    this.viewerLook = Number.isFinite(yaw) && Number.isFinite(pitch) ? { yaw, pitch } : null;
  }

  /** Head and eye offsets for the viewer look; zero without a viewer. */
  viewerHead() {
    const look = this.viewerLook;
    if (!look) return { x: 0, y: 0, gazeX: 0, gazeY: 0 };
    const x = softLimit(look.yaw * 0.7, 22);
    const y = softLimit(look.pitch * 0.7, 14);
    return { x, y, gazeX: clamp((look.yaw - x) / 28, -0.75, 0.75), gazeY: clamp((look.pitch - y) / 24, -0.6, 0.6) };
  }

  setMood(mood) {
    const next = MOOD_EXPRESSIONS[mood] ? mood : 'idle';
    if (next === this.mood) return;
    this.mood = next;
    if (!this.gesture) Object.assign(this.target, MOOD_EXPRESSIONS[next]);
    const s = this.springs;
    s.ahoge.v += next === 'listening' ? 10 : next === 'thinking' ? -7 : 4;
    s.earL.v += next === 'listening' ? 7 : -2;
    s.earR.v += next === 'listening' ? 7 : -2;
    this.motion = next === 'listening' ? { name: 'nod', time: 0 } : null;
  }

  /** Normalized pointer position over the canvas (-1..1, y up), or null to look back at the child. */
  setPointerGaze(nx, ny) {
    this.pointer = nx === null || ny === null ? null
      : { gazeX: clamp(nx * 0.8, -0.8, 0.8), gazeY: clamp(ny * 0.72, -0.72, 0.72) };
  }

  greet() {
    this.gesture = { name: 'hello', time: 0 };
    Object.assign(this.target, WINK);
    const s = this.springs;
    s.hopY.v = 1.95;
    s.chestY.v = -1.1;
    s.ahoge.v += 16;
    s.tailBase.v += 8;
  }

  resetGaze() {
    this.pointer = null;
  }

  /** Snap expression, springs and blink to rest so a single still frame is drawn. */
  settle() {
    this.gesture = null;
    this.motion = null;
    Object.assign(this.target, MOOD_EXPRESSIONS[this.mood]);
    for (const spring of Object.values(this.springs)) spring.reset();
    this.blink = { countdown: 2.4, phase: 0, value: 1 };
  }

  /**
   * Advances the rig by dt seconds and renders one frame. With `still` the
   * settled expression is drawn without idle drift, physics or talking.
   */
  step(dt, { still = false } = {}) {
    const st = this.state;
    const tg = this.target;
    const s = this.springs;
    if (still) dt = 1;
    else this.time += dt;
    const time = still ? 0 : this.time;

    if (this.gesture) {
      this.gesture.time += dt;
      if (this.gesture.time > 1.7 && tg.eyeR === 0) Object.assign(tg, MOOD_EXPRESSIONS[this.mood]);
      if (still || this.gesture.time > GREETING_SECONDS) {
        this.gesture = null;
        Object.assign(tg, MOOD_EXPRESSIONS[this.mood]);
      }
    }

    // Idle life, talking and nodding are local expression on top of the hardware head.
    const idleX = still ? 0 : Math.sin(time * 0.72) * 1.4 + Math.sin(time * 0.31) * 0.8;
    const idleY = still ? 0 : Math.sin(time * 0.53 + 1.1) * 1;
    const idleZ = still ? 0 : Math.sin(time * 0.61 + 0.5) * 1.1;
    st.breath = still ? 0.5 : 0.5 + 0.5 * Math.sin(time * 2.15);
    let mHeadX = 0, mHeadY = 0, mHeadZ = 0, mMouth = 0, mBodyZ = 0, tailBoost = 0;
    if (this.mood === 'speaking') {
      if (still) {
        mMouth = 0.32;
      } else {
        const syllable = Math.max(0, Math.sin(time * 11.5) * 0.55 + Math.sin(time * 19.3) * 0.32 + 0.28);
        mMouth = clamp(syllable * 0.92, 0, 1);
        mHeadY = Math.sin(time * 4.8) * 3.2;
        mHeadZ = Math.sin(time * 2.7) * 2.8;
        mHeadX = Math.sin(time * 1.9) * 2.6;
      }
    }
    if (this.motion?.name === 'nod' && !still) {
      const t = (this.motion.time += dt);
      const envelope = smoothstep(0, 0.12, t) * (1 - smoothstep(0.9, 1.3, t));
      mHeadY -= Math.sin(t * 9.5) * 9 * envelope;
      if (t > 1.35) this.motion = null;
    }
    if (this.gesture && !still) {
      tailBoost = 1;
      mBodyZ = Math.sin(this.gesture.time * 5.2) * 2.4;
      mHeadZ -= Math.sin(this.gesture.time * 5.2) * 2;
    }
    let thinkGazeX = 0, thinkGazeY = 0, thinkAhoge = 0;
    if (this.mood === 'thinking' && !still) {
      thinkGazeX = Math.sin(time * 1.4) * 0.22;
      thinkGazeY = Math.cos(time * 0.9) * 0.14;
      thinkAhoge = Math.sin(time * 9) * 0.22;
    }

    // Crisp anime blink: brisk shut, gentle open. Paused during a wink and in still mode.
    const b = this.blink;
    if (!still && tg.eyeR > 0 && tg.eyeL > 0) {
      b.countdown -= dt;
      if (b.countdown <= 0 && b.phase === 0) b.phase = 0.001;
      if (b.phase > 0) {
        b.phase += dt;
        const duration = 0.165;
        if (b.phase < duration * 0.36) b.value = 1 - smoothstep(0, duration * 0.36, b.phase);
        else if (b.phase < duration) b.value = smoothstep(duration * 0.36, duration, b.phase);
        else { b.phase = 0; b.value = 1; b.countdown = 2.6 + Math.random() * 2.4; }
      } else b.value = 1;
    } else {
      b.value = 1;
      b.phase = 0;
    }

    const hw = this.hardwareHead();
    const view = this.viewerHead();
    const rate = still ? 1 : 1 - Math.exp(-dt * 9);
    const fast = still ? 1 : 1 - Math.exp(-dt * 14);
    const gazeX = (this.pointer ? this.pointer.gazeX : tg.gazeX + view.gazeX) + thinkGazeX;
    const gazeY = (this.pointer ? this.pointer.gazeY : tg.gazeY + view.gazeY) + thinkGazeY;
    const headX = clamp(hw.x + view.x + tg.headX + idleX + mHeadX, -30, 30);
    const headY = clamp(hw.y + view.y + tg.headY + idleY + mHeadY, -30, 30);
    const headZ = clamp(tg.headZ + idleZ + mHeadZ, -25, 25);
    st.headX = lerp(st.headX, headX, rate);
    st.headY = lerp(st.headY, headY, rate);
    st.headZ = lerp(st.headZ, headZ, rate);
    st.gazeX = lerp(st.gazeX, clamp(gazeX, -1, 1), fast);
    st.gazeY = lerp(st.gazeY, clamp(gazeY, -1, 1), fast);
    const bodyRate = still ? 1 : rate * 0.7;
    st.bodyX = lerp(st.bodyX, clamp(headX * 0.16, -15, 15), bodyRate);
    st.bodyZ = lerp(st.bodyZ, clamp(mBodyZ + headZ * 0.22, -12, 12), bodyRate);
    for (const key of ['brow', 'blush', 'earDrop', 'browAng', 'browArch', 'browAsym', 'pupilScale']) {
      st[key] = lerp(st[key], tg[key], rate);
    }
    st.mouthPout = lerp(st.mouthPout, tg.mouthPout, still ? 1 : rate * 1.4);
    st.mouthSurp = lerp(st.mouthSurp, tg.mouthSurp, still ? 1 : rate * 1.4);
    st.mouth = lerp(st.mouth, Math.max(tg.mouth, mMouth), still ? 1 : 1 - Math.exp(-dt * 18));
    const eyeTrack = still ? 1 : 1 - Math.exp(-dt * (b.phase > 0 ? 44 : 18));
    st.eyeL = lerp(st.eyeL, tg.eyeL * b.value, eyeTrack);
    st.eyeR = lerp(st.eyeR, tg.eyeR * b.value, eyeTrack);

    // Head and body velocities excite the spring chains.
    const inv = 1 / Math.max(dt, 0.004);
    const p = this.previous;
    const dHX = still ? 0 : (st.headX - p.headX) * inv;
    const dHY = still ? 0 : (st.headY - p.headY) * inv;
    const dHZ = still ? 0 : (st.headZ - p.headZ) * inv;
    const dBX = still ? 0 : (st.bodyX - p.bodyX) * inv;
    p.headX = st.headX; p.headY = st.headY; p.headZ = st.headZ; p.bodyX = st.bodyX;

    const hold = spring => spring.x;
    const sway = 0.7;
    const wag = 0.55;
    // A slow sea breeze keeps the long hair floating even at rest.
    const wind = still ? 0 : 0.14 * Math.sin(time * 0.37) + 0.06 * Math.sin(time * 0.91 + 1.3);
    const gust = wind * (0.85 + 0.25 * Math.sin(time * 5.2));
    const idleSway = still ? 0 : Math.sin(time * 1.9) * 0.012;
    const hop = still ? hold(s.hopY) : s.hopY.step(0, dt);
    const chest = still ? hold(s.chestY) : s.chestY.step(0, dt, -hop * 6.5);
    const bangsX = still ? hold(s.bangsX) : s.bangsX.step(gust * 0.055 + idleSway, dt, (-dHX * 0.015 - dHZ * 0.022) * sway);
    const bangsY = still ? hold(s.bangsY) : s.bangsY.step(0, dt, (-dHY * 0.012 - hop * 2.2) * sway);
    const sideL = still ? hold(s.sideHairL) : s.sideHairL.step(gust * 0.095 + idleSway * 1.5, dt, (-dHX * 0.022 - dHZ * 0.032 - dBX * 0.02) * sway);
    const sideR = still ? hold(s.sideHairR) : s.sideHairR.step(gust * 0.095 - idleSway * 1.3, dt, (-dHX * 0.02 - dHZ * 0.03 - dBX * 0.02) * sway);
    const backS = still ? hold(s.backHair) : s.backHair.step(gust * 0.13 + Math.sin(time * 1.45) * 0.018, dt, (-dHX * 0.025 - dHZ * 0.038 - dBX * 0.03) * sway);
    const backTip = still ? hold(s.backHairTip) : s.backHairTip.step(backS * 1.45 + Math.sin(time * 2.3 + 0.8) * 0.016, dt, 0);
    const ahogeAngle = still ? hold(s.ahoge) : s.ahoge.step(gust * 0.35 + thinkAhoge + Math.sin(time * 2.5) * 0.04, dt, -dHZ * 0.06 - dHX * 0.035 - hop * 9);
    const earLA = still ? st.earDrop * 0.22 : s.earL.step(st.earDrop * 0.22 + Math.sin(time * 1.8) * 0.015, dt, -dHY * 0.012 - hop * 4);
    const earRA = still ? st.earDrop * 0.22 : s.earR.step(st.earDrop * 0.22 + Math.sin(time * 1.8 + 0.4) * 0.015, dt, -dHY * 0.012 - hop * 4);
    const wagFreq = tailBoost > 0.5 ? 6.2 : 2.1;
    const wagAmp = (tailBoost > 0.5 ? 0.28 : 0.085) * wag;
    const tailBaseA = still ? hold(s.tailBase) : s.tailBase.step(Math.sin(time * wagFreq) * wagAmp + gust * 0.08, dt, (-dBX * 0.025 - dHZ * 0.015) * wag);
    const tailTipA = still ? hold(s.tailTip) : s.tailTip.step(tailBaseA * 1.55 + Math.sin(time * wagFreq - 1.15) * wagAmp * 0.9, dt, 0);

    this._deform({ hop, chest, bangsX, bangsY, sideL, sideR, backS, backTip, ahogeAngle, earLA, earRA,
      tailBaseA, tailTipA, wind, time });
    this.engine.render(this._drawList(), this.manifest.blushUV);
  }

  _deform(m) {
    const st = this.state;
    const a = this.anchors;
    const layer = id => this.engine.layerMap.get(id);
    const sinX = Math.sin(st.headX * Math.PI / 180);
    const sinY = Math.sin(st.headY * Math.PI / 180);
    const az = st.headZ * Math.PI / 180;
    const bxRad = st.bodyX * Math.PI / 180;
    const bzRad = st.bodyZ * Math.PI / 180;
    const breathShift = (st.breath - 0.5) * 0.018;
    const bodyShiftX = sinX * 0.028 + Math.sin(bxRad) * 0.09;
    const bodyShiftY = breathShift * 0.65 + m.hop * 0.1;
    const cosZ = Math.cos(az);
    const sinZ = Math.sin(az);

    const transformBody = (x, y) => {
      const [rx, ry] = rotateAround(x, y, a.waist[0], a.waist[1], bzRad * 0.72);
      return [rx + bodyShiftX, ry + bodyShiftY];
    };
    const neck = transformBody(a.neck[0], a.neck[1]);
    const transformHead = (x, y, depth = 0) => {
      const lx = x - a.neck[0] + sinX * 0.068 * depth;
      const ly = y - a.neck[1] + sinY * 0.052 * depth + breathShift * 0.45;
      return [neck[0] + lx * cosZ - ly * sinZ, neck[1] + lx * sinZ + ly * cosZ];
    };
    // Cylindrical 2.5D face turn: the centre of the face shifts more than the cheeks.
    const faceSurface = (x, y) => {
      const nu = clamp((x - a.head[0]) / (a.faceW * 0.52), -1.2, 1.2);
      const nv = clamp((y - a.head[1]) / (a.faceH * 0.52), -1.2, 1.2);
      const cosU = Math.cos(clamp(nu, -1, 1) * Math.PI * 0.5);
      const cosV = Math.cos(clamp(nv, -1, 1) * Math.PI * 0.5);
      const depth = cosU * cosV;
      const dx = sinX * (0.048 * depth + 0.012);
      const dy = sinY * (0.038 * depth + 0.008) - Math.abs(sinX) * 0.005 * (1 - cosU);
      return [a.head[0] + (x - a.head[0]) * (1 - 0.06 * sinX * nu) + dx, y + dy];
    };
    const onFace = (depth) => (x, y, out) => {
      const [fx, fy] = faceSurface(x, y);
      const [hx, hy] = transformHead(fx, fy, depth);
      out[0] = hx; out[1] = hy;
    };

    layer('whale_tail')?.deform((x, y, u, v, out) => {
      const dist = clamp(Math.hypot(x - a.tail[0], y - a.tail[1]) / 0.58, 0, 1.3);
      let [tx, ty] = rotateAround(x, y, a.tail[0], a.tail[1], m.tailBaseA * dist + m.tailTipA * dist * dist * 0.65);
      [tx, ty] = transformBody(tx - sinX * 0.022, ty);
      out[0] = tx; out[1] = ty;
    });

    layer('back_hair')?.deform((x, y, u, v, out) => {
      const w1 = v * v;
      const w2 = w1 * v;
      const wave = Math.sin(v * 4.2 - m.time * 2.6) * 0.008 * Math.abs(m.wind) * v;
      const px = x + (m.backS * w1 + (m.backTip - m.backS) * w2 + wave) * 0.42;
      const py = y + Math.abs(m.backS) * w1 * 0.04;
      const follow = clamp(1 - v * 0.72, 0.15, 1);
      const [hx, hy] = transformHead(px, py, -1.25 * follow);
      const [bx, by] = transformBody(px - sinX * 0.045, py);
      out[0] = lerp(bx, hx, follow);
      out[1] = lerp(by, hy, follow);
    });

    layer('body')?.deform((x, y, u, v, out) => {
      const chestBand = Math.exp(-Math.pow((v - 0.34) / 0.22, 2));
      const skirt = smoothstep(0.45, 1, v);
      let px = x + (u - 0.5) * chestBand * breathShift * 0.6 + sinX * 0.015 * (1 - skirt);
      const py = y + chestBand * (breathShift * 1.25 + m.chest * 0.022);
      px += skirt * skirt * (m.backS * 0.14 + m.wind * 0.025);
      px += (1 - smoothstep(0, 0.16, v)) * sinX * 0.016;
      const [tx, ty] = transformBody(px, py);
      out[0] = tx; out[1] = ty;
    });

    for (const [id, pivot, angle, sign] of [['ear_left', a.earL, -m.earLA, 1], ['ear_right', a.earR, m.earRA, -1]]) {
      layer(id)?.deform((x, y, u, v, out) => {
        const dist = clamp(Math.hypot(x - pivot[0], y - pivot[1]) / 0.22, 0, 1.2);
        let [ex, ey] = rotateAround(x, y, pivot[0], pivot[1], angle * (0.7 + 0.5 * dist));
        ex = pivot[0] + (ex - pivot[0]) * (1 + sign * sinX * 0.22);
        const [hx, hy] = transformHead(ex, ey, -0.3);
        out[0] = hx; out[1] = hy;
      });
    }

    layer('maid_headdress')?.deform((x, y, u, v, out) => {
      const [hx, hy] = transformHead(x + m.bangsX * 0.08 * (1 - v), y + m.bangsY * 0.04, 0.22);
      out[0] = hx; out[1] = hy;
    });

    layer('face_base')?.deform((x, y, u, v, out) => {
      let px = x;
      if (st.mouthPout > 0.01) {
        px += (u - 0.5) * 2 * Math.exp(-Math.pow((v - 0.74) / 0.15, 2)) * st.mouthPout * 0.007;
      }
      onFace(0.12)(px, y, out);
    });

    const eyeGroup = (side, center, open, lashDrop) => {
      const sign = side === 'left' ? -1 : 1;
      const scaleX = 1 - clamp(sign * sinX, -0.5, 0.5) * 0.16;
      const squash = clamp(open, 0.06, 1.12);
      const lowerY = center[1] - 0.017;
      const lidShift = clamp(st.gazeY, -1, 1) * 0.0022 * smoothstep(0.25, 0.9, squash);
      const closeFrac = clamp((1 - squash) / 0.84, 0, 1.08);
      const upperDrop = closeFrac * (lashDrop + 0.0055) - Math.max(0, squash - 1) * 0.024 - lidShift;
      const scleraY = squash <= 1 ? lerp(0.08, 1, clamp((squash - 0.12) / 0.88, 0, 1)) : squash;
      layer(`eye_${side}_sclera`)?.deform((x, y, u, v, out) => onFace(0.18)(
        center[0] + (x - center[0]) * scaleX, lowerY + (y - lowerY) * scleraY + lidShift * (1 - v) * 0.6, out));
      const gx = st.gazeX * 0.0105;
      const gy = st.gazeY * 0.0072;
      layer(`eye_${side}_iris`)?.deform((x, y, u, v, out) => {
        let ey = center[1] + (y - center[1]) * st.pupilScale + gy;
        if (squash < 0.95) ey -= (0.95 - squash) * 0.004;
        onFace(0.19)(center[0] + (x - center[0]) * scaleX * st.pupilScale + gx, ey, out);
      });
      layer(`eye_${side}_lid`)?.deform((x, y, u, v, out) => onFace(0.2)(center[0] + (x - center[0]) * scaleX, y - upperDrop, out));
      layer(`eye_${side}_lash`)?.deform((x, y, u, v, out) => {
        const flatten = clamp(1 - squash, 0, 0.45) * Math.sin(u * Math.PI) * 0.0035;
        onFace(0.21)(center[0] + (x - center[0]) * scaleX, y - upperDrop - flatten, out);
      });
      const settle = (1 - clamp(open / 0.16, 0, 1)) * 0.0016;
      layer(`eye_${side}_closed`)?.deform((x, y, u, v, out) => onFace(0.21)(center[0] + (x - center[0]) * scaleX, y - settle, out));
    };
    eyeGroup('left', a.eyeL, st.eyeL, a.lashL);
    eyeGroup('right', a.eyeR, st.eyeR, a.lashR);

    for (const [id, sign] of [['brow_left', -1], ['brow_right', 1]]) {
      const center = sign < 0 ? a.browL : a.browR;
      const eye = sign < 0 ? st.eyeL : st.eyeR;
      const scaleX = 1 - clamp(sign * sinX, -0.5, 0.5) * 0.14;
      const asymShift = st.browAsym * (sign < 0 ? -0.0045 : 0.0065);
      const asymTilt = st.browAsym * (sign < 0 ? -0.065 : 0.055);
      const blinkFollow = -(1 - clamp(eye, 0, 1)) * 0.0034;
      const winkRelax = sign > 0 && st.eyeR < 0.3 && st.eyeL > 0.7 ? -0.003 : 0;
      const yOff = st.brow * 0.0115 + asymShift + blinkFollow + winkRelax;
      const angle = -sign * st.browAng * 0.155 + asymTilt;
      const arch = st.browArch * 0.0065 + st.browAsym * (sign < 0 ? -0.0018 : 0.0024);
      layer(id)?.deform((x, y, u, v, out) => {
        const [px, py] = rotateAround(center[0] + (x - center[0]) * scaleX, y + yOff + Math.sin(u * Math.PI) * arch,
          center[0], center[1] + yOff, angle);
        onFace(0.22)(px, py, out);
      });
    }

    layer('mouth_closed')?.deform((x, y, u, v, out) => onFace(0.22)(x, y, out));
    layer('mouth_pout')?.deform((x, y, u, v, out) => onFace(0.22)(x, y, out));
    const openY = 0.28 + st.mouth * 0.78;
    const openX = 0.86 + st.mouth * 0.18;
    layer('mouth_open')?.deform((x, y, u, v, out) => onFace(0.23)(
      a.mouth[0] + (x - a.mouth[0]) * openX, a.mouth[1] + (y - a.mouth[1]) * openY, out));
    const surprised = 0.72 + st.mouth * 0.32;
    layer('mouth_surprised')?.deform((x, y, u, v, out) => onFace(0.23)(
      a.mouth[0] + (x - a.mouth[0]) * surprised, a.mouth[1] + (y - a.mouth[1]) * surprised, out));

    layer('front_hair')?.deform((x, y, u, v, out) => {
      const left = smoothstep(0.42, 0.12, u);
      const right = smoothstep(0.58, 0.88, u);
      const middle = clamp(1 - left - right, 0, 1);
      const weight = v * v;
      const flutter = Math.sin(v * 6.5 - m.time * 4.2 + u * 5) * 0.005 * Math.abs(m.wind) * v;
      const dx = middle * m.bangsX * 0.34 * weight + left * m.sideL * 0.44 * weight + right * m.sideR * 0.44 * weight + flutter;
      const [hx, hy] = transformHead(x + dx, y + m.bangsY * 0.16 * weight, 0.56 * middle + 0.34 * (1 - middle));
      out[0] = hx; out[1] = hy;
    });

    layer('ahoge')?.deform((x, y, u, v, out) => {
      const dist = clamp(Math.hypot(x - a.ahoge[0], y - a.ahoge[1]) / 0.22, 0, 1.3);
      const [px, py] = rotateAround(x, y, a.ahoge[0], a.ahoge[1], m.ahogeAngle * (0.55 + 0.65 * dist));
      const [hx, hy] = transformHead(px, py, 0.3);
      out[0] = hx; out[1] = hy;
    });
  }

  _drawList() {
    const st = this.state;
    const eyeLOpen = smoothstep(0.1, 0.22, st.eyeL);
    const eyeLClosed = 1 - smoothstep(0.08, 0.19, st.eyeL);
    const eyeROpen = smoothstep(0.1, 0.22, st.eyeR);
    const eyeRClosed = 1 - smoothstep(0.08, 0.19, st.eyeR);
    const lidL = eyeLOpen * smoothstep(0.97, 0.86, st.eyeL);
    const lidR = eyeROpen * smoothstep(0.97, 0.86, st.eyeR);
    const open = smoothstep(0.1, 0.24, st.mouth);
    const pout = smoothstep(0.15, 0.75, st.mouthPout);
    const surprised = smoothstep(0.15, 0.75, st.mouthSurp);
    return [
      { id: 'whale_tail', alpha: 1 },
      { id: 'back_hair', alpha: 1 },
      { id: 'body', alpha: 1 },
      { id: 'ear_left', alpha: 1 },
      { id: 'ear_right', alpha: 1 },
      { id: 'maid_headdress', alpha: 1 },
      { id: 'face_base', alpha: 1, blush: st.blush },
      { id: 'eye_left_sclera', alpha: eyeLOpen, writeStencil: true },
      { id: 'eye_left_iris', alpha: eyeLOpen, useStencil: true },
      { id: 'eye_left_lid', alpha: lidL },
      { id: 'eye_left_lash', alpha: eyeLOpen },
      { id: 'eye_left_closed', alpha: eyeLClosed },
      { id: 'eye_right_sclera', alpha: eyeROpen, writeStencil: true },
      { id: 'eye_right_iris', alpha: eyeROpen, useStencil: true },
      { id: 'eye_right_lid', alpha: lidR },
      { id: 'eye_right_lash', alpha: eyeROpen },
      { id: 'eye_right_closed', alpha: eyeRClosed },
      { id: 'mouth_closed', alpha: (1 - open) * (1 - pout) },
      { id: 'mouth_pout', alpha: (1 - open) * pout },
      { id: 'mouth_open', alpha: open * (1 - surprised) },
      { id: 'mouth_surprised', alpha: open * surprised },
      { id: 'front_hair', alpha: 1 },
      // Soft brows drawn over the bangs keep expressions readable.
      { id: 'brow_left', alpha: 0.68 },
      { id: 'brow_right', alpha: 0.68 },
      { id: 'ahoge', alpha: 1 },
    ];
  }
}
