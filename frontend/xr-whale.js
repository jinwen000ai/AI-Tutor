/**
 * Xiao Lan as a real object in the WebXR room.
 *
 * The WhaleRig that animates the 2D companion drives the same 25 layer meshes
 * here, but three.js draws them, so each eye sees her at the headset's full
 * resolution instead of a flat video texture. Layers sit a few millimetres
 * apart, which gives the gentle depth of a paper-theatre cut-out.
 *
 * Her body turns to face the child, while her head and eyes lead the turn
 * (WhaleRig.setViewerLook). Nothing here reads, invents or sends camera PTZ
 * samples. A floor disc carries her contact shadow and sonar-like ripples
 * that show listening, thinking and speaking.
 */
import * as THREE from './vendor/three/three.module.min.js';
import { WhaleRig } from './whale-rig.js';

const LAYER_VERTEX = `
out vec2 v_uv;
void main() {
  v_uv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

// Same colour math as whale-engine.js: straight-alpha textures, premultiplied output.
const LAYER_FRAGMENT = `
precision highp float;
out vec4 fragColor;
in vec2 v_uv;
uniform sampler2D u_tex;
uniform float u_alpha;
uniform float u_blush;
uniform vec2 u_blushLeft;
uniform vec2 u_blushRight;
uniform vec2 u_blushRadius;
void main() {
  vec4 c = texture(u_tex, v_uv);
  if (c.a < 0.004) discard;
  vec3 rgb = c.rgb;
  if (u_blush > 0.001) {
    vec2 dL = (v_uv - u_blushLeft) / u_blushRadius;
    vec2 dR = (v_uv - u_blushRight) / u_blushRadius;
    float gL = exp(-2.3 * dot(dL, dL));
    float gR = exp(-2.3 * dot(dR, dR));
    float amount = clamp((gL + gR) * u_blush * 0.52, 0.0, 0.58);
    float stripes = smoothstep(0.65, 0.92, sin((v_uv.x * 165.0 + v_uv.y * 55.0) * 3.14159));
    float hatch = (smoothstep(0.45, 0.75, gL) + smoothstep(0.45, 0.75, gR)) * stripes * u_blush * 0.22;
    rgb = mix(rgb, vec3(0.98, 0.44, 0.50), amount);
    rgb = mix(rgb, vec3(0.92, 0.30, 0.40), hatch);
  }
  float a = c.a * u_alpha;
  fragColor = vec4(rgb * a, a);
}
`;

const GROUND_FRAGMENT = `
precision highp float;
out vec4 fragColor;
in vec2 v_uv;
uniform float u_phase;
uniform float u_level;
uniform float u_shadow;
uniform vec3 u_color;
void main() {
  vec2 p = v_uv * 2.0 - 1.0;
  float r = length(p);
  if (r > 1.0) discard;
  float shadow = u_shadow * pow(1.0 - smoothstep(0.0, 0.44, r), 1.6) * 0.4;
  float rings = 0.0;
  for (int i = 0; i < 3; i++) {
    float phase = fract(u_phase + float(i) / 3.0);
    float radius = mix(0.24, 1.0, phase);
    float band = 1.0 - smoothstep(0.0, 0.022 + 0.03 * phase, abs(r - radius));
    rings += band * (1.0 - phase) * (1.0 - phase);
  }
  rings *= u_level * 0.6;
  float a = clamp(shadow + rings, 0.0, 0.85);
  vec3 c = (vec3(0.04, 0.07, 0.17) * shadow + u_color * rings) / max(a, 1e-4);
  fragColor = vec4(c * a, a);
}
`;

/** Model-space depth per layer (one model unit is half the canvas height). */
export const LAYER_DEPTH = Object.freeze({
  whale_tail: -0.034, back_hair: -0.022, body: 0, ear_left: 0.006, ear_right: 0.006,
  maid_headdress: 0.008, face_base: 0.01,
  eye_left_sclera: 0.011, eye_left_iris: 0.011, eye_left_lid: 0.0115, eye_left_lash: 0.0118, eye_left_closed: 0.0118,
  eye_right_sclera: 0.011, eye_right_iris: 0.011, eye_right_lid: 0.0115, eye_right_lash: 0.0118, eye_right_closed: 0.0118,
  mouth_closed: 0.011, mouth_pout: 0.011, mouth_open: 0.011, mouth_surprised: 0.011,
  front_hair: 0.014, brow_left: 0.0145, brow_right: 0.0145, ahoge: 0.012,
});

/** Ripple tint and speed for each mood; idle shows only the contact shadow. */
export const MOOD_RIPPLES = Object.freeze({
  idle: { level: 0, speed: 0.2, color: [0.3, 0.5, 0.88] },
  listening: { level: 1, speed: 0.55, color: [0.3, 0.5, 0.88] },
  thinking: { level: 0.45, speed: 0.22, color: [0.58, 0.56, 0.86] },
  speaking: { level: 0.75, speed: 0.38, color: [0.88, 0.74, 0.47] },
});

const PREMULTIPLIED = Object.freeze({
  transparent: true, depthWrite: false, depthTest: true,
  blending: THREE.CustomBlending, blendEquation: THREE.AddEquation,
  blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
  blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
});

/** Shortest signed angle in radians. */
export const wrapAngle = angle => Math.atan2(Math.sin(angle), Math.cos(angle));

/**
 * Model-space extent of the character from the manifest: feet, crown, the
 * neck axis she turns around and her eye line.
 */
export function characterBounds(manifest) {
  const aspect = manifest.canvasW / manifest.canvasH;
  let top = -Infinity;
  let bottom = Infinity;
  for (const layer of manifest.layers) {
    const [, v0, , v1] = layer.bbox;
    top = Math.max(top, 1 - v0 * 2);
    bottom = Math.min(bottom, 1 - v1 * 2);
  }
  const { neck, eyeL, eyeR } = manifest.anchors;
  return {
    top, bottom,
    axisX: (neck[0] * 2 - 1) * aspect,
    eyeY: 1 - ((eyeL[1] + eyeR[1]) / 2) * 2,
  };
}

/** One rig layer as a three.js mesh; deform() keeps the 2D engine's contract. */
class MeshLayer {
  constructor(def, image, canvasW, canvasH, depth, anisotropy) {
    this.id = def.id;
    this.cols = def.cols || 24;
    this.rows = def.rows || 24;
    this.visible = def.visible !== false;
    const aspect = canvasW / canvasH;
    const count = (this.cols + 1) * (this.rows + 1);
    this.count = count;
    this.basePos = new Float32Array(count * 2);
    this.uvNorm = new Float32Array(count * 2);
    const positions = new Float32Array(count * 3);
    const [bx0, by0, bx1, by1] = def.bbox;
    let i = 0;
    for (let r = 0; r <= this.rows; r++) {
      const lv = r / this.rows;
      const my = 1 - (by0 + lv * (by1 - by0)) * 2;
      for (let c = 0; c <= this.cols; c++) {
        const lu = c / this.cols;
        const mx = ((bx0 + lu * (bx1 - bx0)) * 2 - 1) * aspect;
        this.basePos[i * 2] = mx;
        this.basePos[i * 2 + 1] = my;
        this.uvNorm[i * 2] = lu;
        this.uvNorm[i * 2 + 1] = lv;
        positions.set([mx, my, depth], i * 3);
        i++;
      }
    }
    const indices = [];
    const stride = this.cols + 1;
    for (let r = 0; r < this.rows; r++) {
      for (let c = 0; c < this.cols; c++) {
        const i0 = r * stride + c;
        const i2 = i0 + stride;
        indices.push(i0, i2, i0 + 1, i0 + 1, i2, i2 + 1);
      }
    }
    this.geometry = new THREE.BufferGeometry();
    this.position = new THREE.BufferAttribute(positions, 3).setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('position', this.position);
    this.geometry.setAttribute('uv', new THREE.BufferAttribute(this.uvNorm, 2));
    this.geometry.setIndex(indices);

    // Rows are uploaded top first, so v = 0 samples the top of the part, as in the 2D engine.
    this.texture = new THREE.Texture(image);
    this.texture.flipY = false;
    this.texture.premultiplyAlpha = false;
    this.texture.colorSpace = THREE.NoColorSpace;
    this.texture.minFilter = THREE.LinearMipmapLinearFilter;
    this.texture.magFilter = THREE.LinearFilter;
    this.texture.anisotropy = anisotropy;
    this.texture.needsUpdate = true;

    this.material = new THREE.ShaderMaterial({
      ...PREMULTIPLIED,
      name: `whale-layer:${this.id}`,
      glslVersion: THREE.GLSL3,
      vertexShader: LAYER_VERTEX,
      fragmentShader: LAYER_FRAGMENT,
      side: THREE.DoubleSide,
      uniforms: {
        u_tex: { value: this.texture },
        u_alpha: { value: 1 },
        u_blush: { value: 0 },
        u_blushLeft: { value: new THREE.Vector2() },
        u_blushRight: { value: new THREE.Vector2() },
        u_blushRadius: { value: new THREE.Vector2(1, 1) },
      },
    });
    this.stencil = '';
    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = `whale:${this.id}`;
    // Deformed every frame, so bounds are not kept current; the figure is always near the viewer.
    this.mesh.frustumCulled = false;
  }

  /** Calls deformFn(baseX, baseY, u, v, out) for every vertex, like the 2D MeshLayer. */
  deform(deformFn) {
    const positions = this.position.array;
    const out = [0, 0];
    for (let i = 0; i < this.count; i++) {
      deformFn(this.basePos[i * 2], this.basePos[i * 2 + 1], this.uvNorm[i * 2], this.uvNorm[i * 2 + 1], out);
      positions[i * 3] = out[0];
      positions[i * 3 + 1] = out[1];
    }
    this.position.needsUpdate = true;
  }

  /** Eye whites write a per-eye stencil value; irises draw only inside it. */
  setStencil(mode, ref) {
    const key = `${mode}:${ref}`;
    if (key === this.stencil) return;
    this.stencil = key;
    const m = this.material;
    m.stencilWrite = mode === 'write' || mode === 'test';
    m.stencilRef = ref;
    m.stencilFuncMask = 0xff;
    m.stencilFail = THREE.KeepStencilOp;
    m.stencilZFail = THREE.KeepStencilOp;
    if (mode === 'write') {
      m.stencilFunc = THREE.AlwaysStencilFunc;
      m.stencilZPass = THREE.ReplaceStencilOp;
      m.stencilWriteMask = 0xff;
    } else {
      m.stencilFunc = THREE.EqualStencilFunc;
      m.stencilZPass = THREE.KeepStencilOp;
      m.stencilWriteMask = 0x00;
    }
    m.needsUpdate = true;
  }

  dispose() {
    this.geometry.dispose();
    this.material.dispose();
    this.texture.dispose();
  }
}

/**
 * The small engine surface WhaleRig uses (layerMap, deform, render), backed
 * by meshes in a three.js group. render() only updates draw state; the XR
 * renderer draws the group for both eyes.
 */
export class ThreeWhaleEngine {
  constructor(parent, { renderOrder = 20, anisotropy = 1, depth = LAYER_DEPTH } = {}) {
    this.parent = parent;
    this.renderOrder = renderOrder;
    this.anisotropy = anisotropy;
    this.depth = depth;
    this.layers = [];
    this.layerMap = new Map();
  }

  addLayer(def, image, canvasW, canvasH) {
    const layer = new MeshLayer(def, image, canvasW, canvasH, this.depth[def.id] ?? 0, this.anisotropy);
    this.layers.push(layer);
    this.layerMap.set(layer.id, layer);
    this.parent.add(layer.mesh);
    return layer;
  }

  render(drawList, blush) {
    drawList.forEach((item, index) => {
      const layer = this.layerMap.get(item.id);
      if (!layer) return;
      const visible = layer.visible && item.alpha > 0.004;
      layer.mesh.visible = visible;
      if (!visible) return;
      layer.mesh.renderOrder = this.renderOrder + index;
      const uniforms = layer.material.uniforms;
      uniforms.u_alpha.value = item.alpha;
      if (item.blush && blush) {
        uniforms.u_blush.value = item.blush;
        uniforms.u_blushLeft.value.fromArray(blush.left);
        uniforms.u_blushRight.value.fromArray(blush.right);
        uniforms.u_blushRadius.value.fromArray(blush.radius);
      } else {
        uniforms.u_blush.value = 0;
      }
      const ref = item.id.includes('right') ? 2 : 1;
      layer.setStencil(item.writeStencil ? 'write' : item.useStencil ? 'test' : 'off', ref);
    });
  }

  dispose() {
    for (const layer of this.layers) {
      this.parent.remove(layer.mesh);
      layer.dispose();
    }
    this.layers = [];
    this.layerMap.clear();
  }
}

/** Floor disc under her feet: a soft contact shadow and mood ripples. */
class GroundRipple {
  constructor(radius = 0.85) {
    this.level = 0;
    this.speed = MOOD_RIPPLES.idle.speed;
    this.phase = 0;
    this.material = new THREE.ShaderMaterial({
      ...PREMULTIPLIED,
      name: 'whale-ground',
      glslVersion: THREE.GLSL3,
      vertexShader: LAYER_VERTEX,
      fragmentShader: GROUND_FRAGMENT,
      uniforms: {
        u_phase: { value: 0 },
        u_level: { value: 0 },
        u_shadow: { value: 1 },
        u_color: { value: new THREE.Color().fromArray(MOOD_RIPPLES.listening.color) },
      },
    });
    this.mesh = new THREE.Mesh(new THREE.CircleGeometry(radius, 72), this.material);
    this.mesh.name = 'whale-ground';
    this.mesh.rotation.x = -Math.PI / 2;
    this.mesh.position.y = 0.003;
    this.mesh.renderOrder = 5;
  }

  update(dt, mood, still) {
    const target = MOOD_RIPPLES[mood] ?? MOOD_RIPPLES.idle;
    const u = this.material.uniforms;
    this.level += (target.level - this.level) * (1 - Math.exp(-dt * 4));
    this.speed += (target.speed - this.speed) * (1 - Math.exp(-dt * 3));
    if (target.level > 0) u.u_color.value.lerp(new THREE.Color().fromArray(target.color), 1 - Math.exp(-dt * 5));
    // Reduced motion keeps one still ring instead of travelling waves.
    if (!still) this.phase = (this.phase + dt * this.speed) % 1;
    u.u_phase.value = still ? 0.35 : this.phase;
    u.u_level.value = this.level;
  }

  dispose() {
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}

/** Body turn starts past this angle and settles inside the smaller one. */
const TURN_START = 16 * Math.PI / 180;
const TURN_STOP = 3 * Math.PI / 180;

/**
 * Xiao Lan standing on the floor of the room. `root` sits at her feet and
 * turns to face the viewer; update() advances the rig once per XR frame.
 */
export class XrCompanion {
  constructor({ height = 1.45, anisotropy = 1, reducedMotion = false } = {}) {
    this.height = height;
    this.anisotropy = anisotropy;
    this.reducedMotion = reducedMotion;
    this.root = new THREE.Group();
    this.root.name = 'xiao-lan';
    this.figure = new THREE.Group();
    this.root.add(this.figure);
    this.ground = new GroundRipple();
    this.root.add(this.ground.mesh);
    // Invisible body volume for pointing at her (raycasts ignore material visibility).
    this.hitbox = new THREE.Mesh(new THREE.BoxGeometry(0.62, height, 0.36), new THREE.MeshBasicMaterial({ visible: false }));
    this.hitbox.position.y = height / 2;
    this.hitbox.name = 'xiao-lan-hitbox';
    this.root.add(this.hitbox);
    this.mood = 'idle';
    this.bodyYaw = 0;
    this.yawVelocity = 0;
    this.turning = false;
    this.eyeHeight = height * 0.86;
    this.rig = null;
    this.engine = null;
    this._sinceStep = 1;
    this._look = { yaw: NaN, pitch: NaN };
  }

  get ready() { return Boolean(this.rig); }

  /** Builds the meshes from the shared, already decoded character files. */
  install({ manifest, images }) {
    this.engine?.dispose();
    this.engine = new ThreeWhaleEngine(this.figure, { anisotropy: this.anisotropy });
    manifest.layers.forEach((layer, index) => this.engine.addLayer(layer, images[index], manifest.canvasW, manifest.canvasH));
    const bounds = characterBounds(manifest);
    const scale = this.height / (bounds.top - bounds.bottom);
    this.figure.scale.setScalar(scale);
    this.figure.position.set(-bounds.axisX * scale, -bounds.bottom * scale, 0);
    this.eyeHeight = (bounds.eyeY - bounds.bottom) * scale;
    this.rig = new WhaleRig(this.engine, manifest);
    this.rig.setMood(this.mood);
    this.rig.settle();
    this.rig.step(0, { still: true });
  }

  setMood(mood) {
    this.mood = MOOD_RIPPLES[mood] ? mood : 'idle';
    this.rig?.setMood(this.mood);
  }

  greet() {
    if (!this.reducedMotion) this.rig?.greet();
  }

  /** Stands her at a floor point, already facing the viewer. */
  placeAt(position, viewer) {
    this.root.position.copy(position);
    this.bodyYaw = Math.atan2(viewer.x - position.x, viewer.z - position.z);
    this.yawVelocity = 0;
    this.turning = false;
    this.root.rotation.y = this.bodyYaw;
  }

  /** World position of her eyes, for placing things at her eye line. */
  eyeWorld(target = new THREE.Vector3()) {
    return target.set(this.root.position.x, this.root.position.y + this.eyeHeight, this.root.position.z);
  }

  update(dt, viewer) {
    if (!this.rig) return;
    const root = this.root;
    const dx = viewer.x - root.position.x;
    const dz = viewer.z - root.position.z;
    const targetYaw = Math.atan2(dx, dz);
    const offset = Math.abs(wrapAngle(targetYaw - this.bodyYaw));
    if (offset > TURN_START) this.turning = true;
    else if (offset < TURN_STOP && Math.abs(this.yawVelocity) < 0.05) this.turning = false;
    if (this.turning) {
      // Critically damped turn: the head arrives first, the body follows.
      const omega = this.reducedMotion ? 6 : 2.6;
      const error = wrapAngle(this.bodyYaw - targetYaw);
      this.yawVelocity += (-omega * omega * error - 2 * omega * this.yawVelocity) * dt;
      this.bodyYaw = wrapAngle(this.bodyYaw + this.yawVelocity * dt);
    }
    root.rotation.y = this.bodyYaw;
    const yaw = THREE.MathUtils.radToDeg(wrapAngle(targetYaw - this.bodyYaw));
    const eyeY = root.position.y + this.eyeHeight;
    const pitch = THREE.MathUtils.radToDeg(Math.atan2(viewer.y - eyeY, Math.max(Math.hypot(dx, dz), 0.35)));
    this.rig.setViewerLook(yaw, pitch);
    this.ground.update(dt, this.mood, this.reducedMotion);

    this._sinceStep += dt;
    if (this.reducedMotion) {
      // One settled frame when her look or mood changes; no idle drift, blinking or talking.
      const moved = Math.abs(yaw - this._look.yaw) > 0.5 || Math.abs(pitch - this._look.pitch) > 0.5;
      if (moved || this._sinceStep > 0.5) {
        this._look = { yaw, pitch };
        this._sinceStep = 0;
        this.rig.step(0, { still: true });
      }
      return;
    }
    // Calm idle breathing steps at most 50 times a second (every other frame at 90 Hz):
    // it still reads smoothly and saves headset power.
    const calm = this.mood === 'idle' && !this.rig.gesture && !this.turning;
    if (calm && this._sinceStep < 1 / 50) return;
    this.rig.step(Math.min(this._sinceStep, 0.05));
    this._sinceStep = 0;
  }

  dispose() {
    this.engine?.dispose();
    this.engine = null;
    this.rig = null;
    this.ground.dispose();
    this.hitbox.geometry.dispose();
    this.hitbox.material.dispose();
  }
}
