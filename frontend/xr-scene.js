/**
 * The immersive room: renderer, scene and input for one WebXR session.
 *
 * The page stays the brain. Every frame the room reads the app's state
 * snapshot and the reply text the page has displayed, and it reports
 * intents (talk-start, talk-end, send, stop, …) back through onAction; it
 * never calls the backend or starts the microphone by itself.
 *
 * Input: hold the trigger (or pinch) anywhere to talk, point at a button on
 * the card and press to use it, squeeze while pointing at Xiao Lan to say
 * hello. While the child and Xiao Lan look at a web page together, it hangs
 * in front of the child: pressing on it clicks the page, the thumbstick
 * scrolls it, and its toolbar asks the app for back, forward, reload and
 * close (see xr-web.js). onAfterFrame runs after each drawn frame, so paint
 * callbacks the page queued fire only once the mirrored text is on screen.
 */
import * as THREE from './vendor/three/three.module.min.js';
import { XrCompanion } from './xr-whale.js';
import { XrPanel, panelModel } from './xr-panel.js';
import { XrWebScreen } from './xr-web.js';
import { createEnvironment } from './xr-environment.js';

const RAY_VERTEX = `
out float v_t;
void main() {
  v_t = uv.y;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;
const RAY_FRAGMENT = `
precision highp float;
out vec4 fragColor;
in float v_t;
uniform vec3 u_color;
uniform float u_opacity;
void main() {
  float a = smoothstep(0.0, 0.12, v_t) * (1.0 - smoothstep(0.55, 1.0, v_t)) * u_opacity;
  fragColor = vec4(u_color * a, a);
}
`;

const RAY_IDLE = new THREE.Color(0xffffff);
const RAY_TALK = new THREE.Color(0x7fa2ee);
const RAY_LENGTH = 1.2;
/** Assumed eye height when the device offers no floor-level space. */
const FALLBACK_EYE_HEIGHT = 1.45;
/** Xiao Lan walks to her place beside the web page in this many seconds. */
const GLIDE_SECONDS = 0.9;
/** A hover move is sent once the ray has moved this far across the page. */
const HOVER_STEP = 0.0015;
/** Her voice starts a little below her eyes; scratch vectors for placing it each frame. */
const MOUTH_BELOW_EYES = 0.08;
const VOICE_TURN = new THREE.Quaternion();
const VOICE_FORWARD = new THREE.Vector3();
const VOICE_UP = new THREE.Vector3();
const VOICE_MOUTH = new THREE.Vector3();
const easeInOut = t => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);

function makeRay() {
  // A thin tapered beam reads better than a 1 px line on high-density displays.
  const geometry = new THREE.CylinderGeometry(0.0011, 0.0024, 1, 10, 1, true);
  geometry.rotateX(-Math.PI / 2);
  geometry.translate(0, 0, -0.5);
  const material = new THREE.ShaderMaterial({
    name: 'xr-ray', glslVersion: THREE.GLSL3, vertexShader: RAY_VERTEX, fragmentShader: RAY_FRAGMENT,
    uniforms: { u_color: { value: RAY_IDLE.clone() }, u_opacity: { value: 0.75 } },
    transparent: true, depthWrite: false,
    blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
  });
  const ray = new THREE.Mesh(geometry, material);
  ray.name = 'xr-ray';
  ray.renderOrder = 60;
  ray.visible = false;
  return ray;
}

/**
 * Where the ray meets the card: a pearl dot with a navy rim, readable on the
 * light card and on navy buttons alike. The wider ring helps find the point
 * on the card and hides over a button, which shows its own hover ring, so
 * the cursor never covers the label.
 */
function makeCursor() {
  const group = new THREE.Group();
  const flat = (color, opacity) => new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false, toneMapped: false });
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.0068, 0.0088, 40), flat(0x24376f, 0.6));
  const rim = new THREE.Mesh(new THREE.RingGeometry(0.0026, 0.0037, 32), flat(0x1a2b5c, 0.9));
  const dot = new THREE.Mesh(new THREE.CircleGeometry(0.0026, 24), flat(0xffffff, 0.96));
  rim.position.z = 0.0002;
  dot.position.z = 0.0004;
  group.add(ring, rim, dot);
  group.userData.ring = ring;
  group.renderOrder = 61;
  ring.renderOrder = 61;
  rim.renderOrder = 62;
  dot.renderOrder = 63;
  group.visible = false;
  return group;
}

/** Small pearl dots on tracked finger joints, so hands are visible in the lagoon. */
class HandDots {
  constructor(hand) {
    this.hand = hand;
    this.mesh = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 12, 8),
      new THREE.MeshStandardMaterial({ color: 0xf6f1e8, roughness: 0.4, metalness: 0.05 }), 25);
    this.mesh.frustumCulled = false;
    this.mesh.count = 0;
    this.matrix = new THREE.Matrix4();
    this.scale = new THREE.Vector3();
  }

  update() {
    const joints = this.hand.joints ? Object.values(this.hand.joints) : [];
    let count = 0;
    for (const joint of joints) {
      if (!joint.visible || count >= 25) continue;
      const radius = Math.max(0.004, (joint.jointRadius || 0.008) * 0.85);
      this.matrix.compose(joint.position, joint.quaternion, this.scale.setScalar(radius));
      this.mesh.setMatrixAt(count++, this.matrix);
    }
    this.mesh.count = count;
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  dispose() {
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}

/** Visibility of the XR session as the page should understand it. */
export function presenceFor(visibilityState) {
  if (visibilityState === 'visible') return 'visible';
  if (visibilityState === 'visible-blurred') return 'blurred';
  return 'hidden';
}

export class XrScene {
  /**
   * @param {object} options
   * @param {'vr'|'ar'} options.mode
   * @param {() => object} options.getState  latest app state snapshot
   * @param {() => {reply: string, heard: string}} options.getMirror  text the page displays
   * @param {(action: string) => void} options.onAction
   * @param {(presence: string) => void} options.onPresence
   * @param {() => void} [options.onAfterFrame]  runs after every drawn frame
   * @param {{manifest: object, images: ImageBitmap[]}} options.character
   */
  constructor({ mode, lang, getState, getMirror, onAction, onPresence, onAfterFrame = () => {}, character, reducedMotion = false, host = document.body }) {
    this.mode = mode === 'ar' ? 'ar' : 'vr';
    this.lang = lang === 'en' ? 'en' : 'zh';
    this.getState = getState;
    this.getMirror = getMirror;
    this.onAction = onAction;
    this.onPresence = onPresence;
    this.onAfterFrame = onAfterFrame;
    this.character = character;
    this.reducedMotion = reducedMotion;
    this.host = host;
    this.session = null;
    this.placed = false;
    this.inputKind = 'controller';
    this.talker = null;
    this.lastTime = 0;
    this.ended = false;
    this.viewer = new THREE.Vector3(0, FALLBACK_EYE_HEIGHT, 0);
    this.floorY = 0;
    this.room = null;
    this.browsing = false;
    this.glide = null;
    this.webHoverUv = null;
  }

  async start(session) {
    this.session = session;
    const canvas = document.createElement('canvas');
    canvas.className = 'xr-room-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    this.canvas = canvas;
    this.host.append(canvas);
    const renderer = new THREE.WebGLRenderer({
      canvas, antialias: true, alpha: this.mode === 'ar', stencil: true, powerPreference: 'high-performance',
    });
    this.renderer = renderer;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.setPixelRatio(1);
    renderer.setClearColor(0x000000, this.mode === 'ar' ? 0 : 1);
    renderer.xr.enabled = true;
    renderer.xr.setReferenceSpaceType('local');
    renderer.xr.setFoveation(0.6);
    await renderer.xr.setSession(session);
    // Prefer a floor-level space so Xiao Lan stands on the real floor.
    try {
      const floor = await session.requestReferenceSpace('local-floor');
      renderer.xr.setReferenceSpace(floor);
      this.floorY = 0;
    } catch {
      this.floorY = null;
    }
    const space = renderer.xr.getReferenceSpace();
    space?.addEventListener?.('reset', () => { this.placed = false; });

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(70, 1, 0.05, 1000);
    const anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    this.environment = createEnvironment({ mode: this.mode, reducedMotion: this.reducedMotion });
    this.scene.add(this.environment.group);
    this.companion = new XrCompanion({ anisotropy, reducedMotion: this.reducedMotion });
    this.companion.install(this.character);
    this.scene.add(this.companion.root);
    this.panel = new XrPanel({ anisotropy });
    this.scene.add(this.panel.mesh);
    this.web = new XrWebScreen({ anisotropy, lang: this.lang });
    this.scene.add(this.web.group);
    this.raycaster = new THREE.Raycaster();
    this._setupInput();

    session.addEventListener('visibilitychange', this._onVisibility = () => {
      const presence = presenceFor(session.visibilityState);
      if (presence !== 'visible') this._releaseTalk();
      this.onPresence(presence);
    });
    this.onPresence(presenceFor(session.visibilityState ?? 'visible'));
    renderer.setAnimationLoop((time, frame) => this._frame(time, frame));
    this.greetPending = true;
  }

  end() {
    return this.session?.end().catch(() => {});
  }

  _setupInput() {
    const xr = this.renderer.xr;
    this.pointers = [0, 1].map(index => {
      const controller = xr.getController(index);
      const pointer = {
        index, controller, source: null, ray: makeRay(), cursor: makeCursor(), region: null, onPanel: false,
        target: null, uv: null, lastUv: null, webDown: false, pressed: null, talking: false,
      };
      controller.add(pointer.ray);
      this.scene.add(controller, pointer.cursor);
      controller.addEventListener('connected', event => {
        pointer.source = event.data;
        pointer.ray.visible = event.data.targetRayMode === 'tracked-pointer';
        this.inputKind = event.data.hand ? 'hand' : 'controller';
      });
      controller.addEventListener('disconnected', () => {
        if (pointer.talking) this._talkEnd(pointer);
        if (pointer.webDown) {
          pointer.webDown = false;
          this.web.pointer('up', pointer.lastUv);
        }
        pointer.source = null;
        pointer.pressed = null;
        pointer.ray.visible = false;
        pointer.cursor.visible = false;
      });
      controller.addEventListener('selectstart', () => this._selectStart(pointer));
      controller.addEventListener('selectend', () => this._selectEnd(pointer));
      controller.addEventListener('squeezestart', () => this._squeeze(pointer));
      return pointer;
    });
    // In the lagoon the child's hands are drawn as pearl dots; in passthrough they see their own.
    this.hands = this.mode === 'vr' ? [0, 1].map(index => {
      const hand = xr.getHand(index);
      this.scene.add(hand);
      const dots = new HandDots(hand);
      this.scene.add(dots.mesh);
      return dots;
    }) : [];
  }

  _aim(pointer) {
    pointer.region = null;
    pointer.onPanel = false;
    pointer.target = null;
    pointer.uv = null;
    if (!pointer.source) return;
    // three sets controller poses before this frame's callback; bring world matrices up to date.
    pointer.controller.updateMatrixWorld(true);
    this.raycaster.setFromXRController(pointer.controller);
    const targets = this.web.group.visible ? [this.panel.mesh, this.web.screen, this.web.toolbar] : [this.panel.mesh];
    const hit = this.raycaster.intersectObjects(targets, false)[0];
    const length = hit ? hit.distance : RAY_LENGTH;
    pointer.ray.scale.set(1, 1, Math.max(0.05, length));
    if (hit?.uv) {
      pointer.onPanel = true;
      let region = null;
      let surface = this.panel.mesh;
      if (hit.object === this.panel.mesh) {
        pointer.target = 'card';
        region = this.panel.regionAt(hit.uv);
      } else if (hit.object === this.web.toolbar) {
        pointer.target = 'toolbar';
        region = this.web.regionAt(hit.uv);
        surface = this.web.group;
      } else {
        pointer.target = 'screen';
        pointer.uv = hit.uv.clone();
        pointer.lastUv = pointer.uv;
        surface = this.web.group;
      }
      pointer.region = region?.enabled ? region : null;
      pointer.cursor.visible = true;
      pointer.cursor.userData.ring.visible = !pointer.region;
      pointer.cursor.position.copy(hit.point);
      pointer.cursor.quaternion.copy(surface.quaternion);
      pointer.cursor.translateZ(0.002);
    } else {
      pointer.cursor.visible = false;
    }
    pointer.ray.material.uniforms.u_color.value.copy(pointer.talking ? RAY_TALK : RAY_IDLE);
  }

  _selectStart(pointer) {
    this._aim(pointer);
    const region = pointer.region;
    if (region) {
      pointer.pressed = region.id;
      this._pulse(pointer, 0.25, 18);
      if (region.hold) this._talkStart(pointer);
      return;
    }
    // Pressing on the web page clicks it; on the card's background nothing
    // happens; anywhere else talks.
    if (pointer.target === 'screen') {
      if (this.web.ready && !this.pointers.some(other => other.webDown)) {
        pointer.webDown = true;
        this.web.pointer('down', pointer.uv);
        this._pulse(pointer, 0.18, 12);
      }
      return;
    }
    if (!pointer.onPanel) this._talkStart(pointer);
  }

  _selectEnd(pointer) {
    if (pointer.talking) this._talkEnd(pointer);
    if (pointer.webDown) {
      pointer.webDown = false;
      this._aim(pointer);
      // Released off the page: the press ends where the ray last was on it.
      this.web.pointer('up', pointer.uv ?? pointer.lastUv);
    }
    const pressed = pointer.pressed;
    pointer.pressed = null;
    if (!pressed || pressed === 'talk') return;
    this._aim(pointer);
    if (pointer.region?.id !== pressed) return;
    if (pressed === 'exit') this.end();
    else if (pressed === 'web-page-up') this.web.page(-1);
    else if (pressed === 'web-page-down') this.web.page(1);
    else this.onAction(pressed);
  }

  _squeeze(pointer) {
    if (!pointer.source) return;
    pointer.controller.updateMatrixWorld(true);
    this.companion.root.updateMatrixWorld(true);
    this.raycaster.setFromXRController(pointer.controller);
    if (this.raycaster.intersectObject(this.companion.hitbox, false).length) {
      this.companion.greet();
      this._pulse(pointer, 0.4, 40);
    }
  }

  _talkStart(pointer) {
    const state = this.getState();
    if (this.talker || state.canTalk !== true) {
      if (!this.talker) this._pulse(pointer, 0.08, 10);
      return;
    }
    this.talker = pointer;
    pointer.talking = true;
    this._pulse(pointer, 0.35, 28);
    this.onAction('talk-start');
  }

  _talkEnd(pointer) {
    if (this.talker !== pointer) return;
    this.talker = null;
    pointer.talking = false;
    this._pulse(pointer, 0.2, 18);
    this.onAction('talk-end');
  }

  /** Ends a hold-to-talk when input or visibility is lost, like releasing the 2D button. */
  _releaseTalk() {
    if (this.talker) this._talkEnd(this.talker);
  }

  _pulse(pointer, intensity, duration) {
    try { pointer.source?.gamepad?.hapticActuators?.[0]?.pulse?.(intensity, duration); } catch { /* optional */ }
  }

  _place(pose) {
    const { position: p, orientation: o } = pose.transform;
    const head = new THREE.Vector3(p.x, p.y, p.z);
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(new THREE.Quaternion(o.x, o.y, o.z, o.w));
    forward.y = 0;
    if (forward.lengthSq() < 1e-4) forward.set(0, 0, -1);
    forward.normalize();
    const right = new THREE.Vector3(-forward.z, 0, forward.x);
    const floor = this.floorY ?? p.y - FALLBACK_EYE_HEIGHT;
    const feet = new THREE.Vector3(p.x, floor, p.z);
    this.room = { head, forward, right, floor, feet };
    this.environment.group.position.copy(feet);
    this.environment.group.rotation.y = Math.atan2(-forward.x, -forward.z);
    this.browsing = this.web.open;
    this._layout(true);
    this.placed = true;
  }

  /**
   * Places Xiao Lan, the card and the web page around where the child stood
   * when the room opened. While a page is open it hangs straight ahead,
   * Xiao Lan stands to its left and the card moves right to clear it.
   */
  _layout(snap) {
    const { head, forward, right, floor, feet } = this.room;
    const browsing = this.browsing;
    const companion = browsing
      ? feet.clone().addScaledVector(forward, 1.25).addScaledVector(right, -1.02)
      : feet.clone().addScaledVector(forward, 1.45);
    if (snap || this.reducedMotion) {
      this.companion.placeAt(companion, head);
      this.glide = null;
    } else {
      this.glide = { from: this.companion.root.position.clone(), to: companion, t: 0 };
    }
    // The card sits front-right, below eye level and turned toward the child.
    const card = head.clone()
      .addScaledVector(forward, browsing ? 0.62 : 0.78)
      .addScaledVector(right, browsing ? 0.7 : 0.44);
    card.y = THREE.MathUtils.clamp(head.y - (browsing ? 0.34 : 0.3), floor + 0.7, floor + 1.55);
    this.panel.mesh.position.copy(card);
    this.panel.mesh.lookAt(head);
    const screen = head.clone().addScaledVector(forward, 1.3);
    screen.y = THREE.MathUtils.clamp(head.y - 0.06, floor + 0.95, floor + 1.75);
    this.web.group.position.copy(screen);
    this.web.group.lookAt(head);
  }

  /** Web input that is not a button: hover moves and thumbstick scrolling. */
  _webInput(dt) {
    if (!this.web.group.visible) {
      this.webHoverUv = null;
      return;
    }
    const active = this.pointers.find(pointer => pointer.webDown) ?? this.pointers.find(pointer => pointer.target === 'screen');
    if (active?.uv) {
      const last = this.webHoverUv;
      if (!last || Math.abs(last.x - active.uv.x) + Math.abs(last.y - active.uv.y) > HOVER_STEP) {
        this.web.pointer('move', active.uv);
        this.webHoverUv = active.uv.clone();
      }
    }
    for (const pointer of this.pointers) {
      const axes = pointer.source?.gamepad?.axes;
      if (pointer.target !== 'screen' || !axes || axes.length < 4) continue;
      this.web.scroll(pointer.uv, axes[2], axes[3], dt);
    }
  }

  _frame(time, frame) {
    if (this.ended) return;
    const dt = this.lastTime ? Math.min(Math.max((time - this.lastTime) / 1000, 0), 0.1) : 1 / 72;
    this.lastTime = time;
    const pose = frame?.getViewerPose(this.renderer.xr.getReferenceSpace());
    if (pose) {
      const p = pose.transform.position;
      this.viewer.set(p.x, p.y, p.z);
      if (!this.placed) this._place(pose);
    }
    const browsing = this.web.open;
    if (this.placed && browsing !== this.browsing) {
      this.browsing = browsing;
      this._layout(false);
    }
    if (this.glide) {
      this.glide.t = Math.min(1, this.glide.t + dt / GLIDE_SECONDS);
      this.companion.root.position.lerpVectors(this.glide.from, this.glide.to, easeInOut(this.glide.t));
      if (this.glide.t >= 1) this.glide = null;
    }
    const state = this.getState() ?? {};
    if (this.talker && state.canTalk !== true && state.recording !== true && state.recordStartPending !== true) {
      // The app refused or finished the recording; let go of the trigger state.
      this.talker.talking = false;
      this.talker = null;
    }
    this.companion.setMood(state.mood);
    if (this.greetPending && this.placed) {
      this.greetPending = false;
      this.companion.greet();
    }
    this.companion.update(dt, this.viewer);
    if (pose) this._placeVoice(pose);
    this.panel.mesh.updateMatrixWorld();
    this.web.update(this._hover, this._pressed);
    this.web.group.updateMatrixWorld(true);
    let hover = null;
    let pressed = null;
    for (const pointer of this.pointers) {
      this._aim(pointer);
      if (pointer.pressed) pressed = pointer.pressed;
      if (!hover && pointer.region) hover = pointer.region.id;
    }
    this._hover = hover;
    this._pressed = pressed;
    this._webInput(dt);
    const mirror = this.getMirror() ?? {};
    this.panel.update(panelModel(state, mirror, { lang: this.lang, input: this.inputKind, mode: this.mode, browsing: this.browsing }), hover, pressed);
    for (const dots of this.hands) dots.update();
    this.environment.update(time / 1000);
    this.renderer.render(this.scene, this.camera);
    this.onAfterFrame();
  }

  /**
   * With headset sound on (headset-audio.js), Xiao Lan's voice comes from
   * where she stands and follows the head as it turns.
   */
  _placeVoice(pose) {
    const audio = globalThis.aiTutorHeadsetAudio;
    if (!audio?.placing?.()) return;
    const { position: p, orientation: o } = pose.transform;
    const turn = VOICE_TURN.set(o.x, o.y, o.z, o.w);
    const forward = VOICE_FORWARD.set(0, 0, -1).applyQuaternion(turn);
    const up = VOICE_UP.set(0, 1, 0).applyQuaternion(turn);
    const mouth = this.companion.eyeWorld(VOICE_MOUTH);
    mouth.y -= MOUTH_BELOW_EYES;
    audio.place({
      listener: { position: [p.x, p.y, p.z], forward: [forward.x, forward.y, forward.z], up: [up.x, up.y, up.z] },
      voice: [mouth.x, mouth.y, mouth.z],
    });
  }

  /** Releases every GPU resource and the canvas. */
  dispose() {
    if (this.ended) return;
    this.ended = true;
    this._releaseTalk();
    // Back on the flat page the voice comes from straight ahead.
    globalThis.aiTutorHeadsetAudio?.center?.();
    this.session?.removeEventListener('visibilitychange', this._onVisibility);
    this.renderer?.setAnimationLoop(null);
    for (const pointer of this.pointers ?? []) {
      pointer.ray.geometry.dispose();
      pointer.ray.material.dispose();
      for (const child of pointer.cursor.children) {
        child.geometry.dispose();
        child.material.dispose();
      }
    }
    for (const pointer of this.pointers ?? []) {
      if (pointer.webDown) this.web?.pointer('up', pointer.lastUv);
    }
    for (const dots of this.hands ?? []) dots.dispose();
    this.companion?.dispose();
    this.panel?.dispose();
    this.web?.dispose();
    this.environment?.dispose();
    this.renderer?.dispose();
    this.canvas?.remove();
    this.session = null;
  }
}
