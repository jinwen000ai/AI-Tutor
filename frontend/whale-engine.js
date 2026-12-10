/**
 * Zero-dependency WebGL2 deformable-mesh renderer for the whale-maid companion.
 *
 * Adapted from "Nano Banana 3 × WebGL2 Live2D Rig Viewer" (viewer/engine.js,
 * https://github.com/fanhhh1103/nano-banana-3-live2d-rig, commit 19dd886).
 * Copyright (c) 2026 Evan (@evanpunk2077). MIT License; the full notice is in
 * models/companion/ATTRIBUTION.md and ships with the character files.
 *
 * AI Tutor changes: removed the studio-only wireframe and exploded-layer views,
 * added framing, explicit GPU resource disposal and context-loss handling.
 */

const VS_SRC = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec2 a_uv;
uniform mat4 u_mvp;
out vec2 v_uv;
void main() {
  v_uv = a_uv;
  gl_Position = u_mvp * vec4(a_pos, 0.0, 1.0);
}
`;

const FS_SRC = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_tex;
uniform float u_alpha;
uniform float u_blush;
uniform vec2 u_blushLeft;
uniform vec2 u_blushRight;
uniform vec2 u_blushRadius;
out vec4 outColor;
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
  outColor = vec4(rgb * a, a);
}
`;

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(log || 'Shader compilation failed');
  }
  return shader;
}

function createProgram(gl, vsSource, fsSource) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSource);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSource);
  const program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(log || 'Program link failed');
  }
  return program;
}

function multiply(a, b) {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

function perspective(fov, aspect, near, far) {
  const f = 1 / Math.tan(fov / 2);
  const nf = 1 / (near - far);
  const m = new Float32Array(16);
  m[0] = f / aspect;
  m[5] = f;
  m[10] = (far + near) * nf;
  m[11] = -1;
  m[14] = 2 * far * near * nf;
  return m;
}

function translate(x, y, z) {
  const m = new Float32Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  m[12] = x; m[13] = y; m[14] = z;
  return m;
}

/** Vertical field of view shared by the renderer and the framing helper. */
export const FOV = 34 * Math.PI / 180;
const BASE_DISTANCE = 3.28;
/** Model-space height visible at zoom 1 (the whole 2-unit tall canvas). */
export const VISIBLE_HEIGHT = 2 * BASE_DISTANCE * Math.tan(FOV / 2);

/** Second-order spring-damper used for hair, ears, tail and bounce physics. */
export class Spring1D {
  constructor(stiffness = 120, damping = 12) {
    this.k = stiffness;
    this.c = damping;
    this.x = 0;
    this.v = 0;
  }
  step(target, dt, impulse = 0) {
    const h = Math.min(dt, 0.033);
    const a = -this.k * (this.x - target) - this.c * this.v + impulse;
    this.v += a * h;
    this.x += this.v * h;
    return this.x;
  }
  reset() {
    this.x = 0;
    this.v = 0;
  }
}

/** One textured, subdivided grid whose vertices the rig deforms every frame. */
export class MeshLayer {
  constructor(gl, def, image, canvasW, canvasH) {
    this.gl = gl;
    this.id = def.id;
    this.cols = def.cols || 24;
    this.rows = def.rows || 24;
    this.bbox = def.bbox;
    this.visible = def.visible !== false;

    this.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    gl.generateMipmap(gl.TEXTURE_2D);

    // Model space: X spans -aspect..+aspect, Y spans +1 (top) .. -1 (bottom).
    const aspect = canvasW / canvasH;
    const count = (this.cols + 1) * (this.rows + 1);
    this.basePos = new Float32Array(count * 2);
    this.uvNorm = new Float32Array(count * 2);
    this.vertexData = new Float32Array(count * 4);
    const [bx0, by0, bx1, by1] = this.bbox;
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
        this.vertexData.set([mx, my, lu, lv], i * 4);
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
    this.indexCount = indices.length;

    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    this.vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.vertexData, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
    this.ebo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ebo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(indices), gl.STATIC_DRAW);
    gl.bindVertexArray(null);
  }

  /** Calls deformFn(baseX, baseY, u, v, out) for every vertex and uploads the result. */
  deform(deformFn) {
    const count = (this.cols + 1) * (this.rows + 1);
    const out = [0, 0];
    for (let i = 0; i < count; i++) {
      deformFn(this.basePos[i * 2], this.basePos[i * 2 + 1], this.uvNorm[i * 2], this.uvNorm[i * 2 + 1], out);
      this.vertexData[i * 4] = out[0];
      this.vertexData[i * 4 + 1] = out[1];
    }
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.vertexData);
  }

  dispose() {
    const gl = this.gl;
    gl.deleteTexture(this.tex);
    gl.deleteBuffer(this.vbo);
    gl.deleteBuffer(this.ebo);
    gl.deleteVertexArray(this.vao);
    this.gl = null;
  }
}

export class WhaleEngine {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', {
      alpha: true, antialias: true, stencil: true, premultipliedAlpha: true,
      preserveDrawingBuffer: false, powerPreference: 'low-power',
    });
    if (!gl) throw new Error('WebGL2 unavailable');
    this.gl = gl;
    this.program = createProgram(gl, VS_SRC, FS_SRC);
    this.loc = Object.fromEntries(['u_mvp', 'u_tex', 'u_alpha', 'u_blush', 'u_blushLeft', 'u_blushRight', 'u_blushRadius']
      .map(name => [name, gl.getUniformLocation(this.program, name)]));
    this.layers = [];
    this.layerMap = new Map();
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;
    this.maxPixelRatio = 2;
  }

  addLayer(def, image, canvasW, canvasH) {
    const layer = new MeshLayer(this.gl, def, image, canvasW, canvasH);
    this.layers.push(layer);
    this.layerMap.set(layer.id, layer);
    return layer;
  }

  resize() {
    const ratio = Math.min(window.devicePixelRatio || 1, this.maxPixelRatio);
    const width = Math.max(1, Math.round(this.canvas.clientWidth * ratio));
    const height = Math.max(1, Math.round(this.canvas.clientHeight * ratio));
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
  }

  mvp() {
    const aspect = this.canvas.width / Math.max(1, this.canvas.height);
    const projection = perspective(FOV, aspect, 0.1, 40);
    return multiply(projection, translate(this.panX, this.panY, -BASE_DISTANCE / this.zoom));
  }

  render(drawList, blush) {
    const gl = this.gl;
    this.resize();
    gl.clearColor(0, 0, 0, 0);
    gl.clearStencil(0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(this.program);
    gl.uniformMatrix4fv(this.loc.u_mvp, false, this.mvp());
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(this.loc.u_tex, 0);
    for (const item of drawList) {
      const layer = this.layerMap.get(item.id);
      if (!layer || !layer.visible || item.alpha <= 0.004) continue;
      if (item.writeStencil) {
        // Eye whites write the mask that clips the moving irises.
        gl.enable(gl.STENCIL_TEST);
        gl.stencilMask(0xff);
        gl.clear(gl.STENCIL_BUFFER_BIT);
        gl.stencilFunc(gl.ALWAYS, 1, 0xff);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
      } else if (item.useStencil) {
        gl.enable(gl.STENCIL_TEST);
        gl.stencilMask(0x00);
        gl.stencilFunc(gl.EQUAL, 1, 0xff);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
      } else {
        gl.disable(gl.STENCIL_TEST);
      }
      gl.uniform1f(this.loc.u_alpha, item.alpha);
      if (item.blush && blush) {
        gl.uniform1f(this.loc.u_blush, item.blush);
        gl.uniform2f(this.loc.u_blushLeft, blush.left[0], blush.left[1]);
        gl.uniform2f(this.loc.u_blushRight, blush.right[0], blush.right[1]);
        gl.uniform2f(this.loc.u_blushRadius, blush.radius[0], blush.radius[1]);
      } else {
        gl.uniform1f(this.loc.u_blush, 0);
      }
      gl.bindTexture(gl.TEXTURE_2D, layer.tex);
      gl.bindVertexArray(layer.vao);
      gl.drawElements(gl.TRIANGLES, layer.indexCount, gl.UNSIGNED_SHORT, 0);
    }
    gl.disable(gl.STENCIL_TEST);
    gl.bindVertexArray(null);
  }

  dispose({ loseContext = true } = {}) {
    if (!this.gl) return;
    if (!this.gl.isContextLost()) {
      for (const layer of this.layers) layer.dispose();
      this.gl.deleteProgram(this.program);
      if (loseContext) this.gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
    this.layers = [];
    this.layerMap.clear();
    this.gl = null;
    this.canvas = null;
  }
}

/**
 * Zoom and pan that fit a model-space box ([x0, y0, x1, y1], y up) into a
 * canvas of the given aspect. When the box is width-limited the head stays
 * near the top and more of the body shows below instead of empty space.
 */
export function frameBox(box, aspect, padding = 0.06) {
  const [x0, y0, x1, y1] = box;
  const width = (x1 - x0) * (1 + padding);
  const height = (y1 - y0) * (1 + padding);
  const safeAspect = Math.max(0.2, Number.isFinite(aspect) ? aspect : 1);
  const zoom = Math.min(VISIBLE_HEIGHT / height, (VISIBLE_HEIGHT * safeAspect) / width);
  const visible = VISIBLE_HEIGHT / zoom;
  const top = y1 + (y1 - y0) * padding * 0.5;
  return { zoom, panX: -(x0 + x1) / 2, panY: visible / 2 - top };
}
