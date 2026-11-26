import * as THREE from 'three';
import { BG, INK, SIGNAL, place, type Range } from './ink';
import { Run, type RunData } from './run';

interface Manifest {
  meshes: { position: Range; index: Range; lines: Range }[];
  links: { name: string; group: string; mesh: number | null; instances: { mesh: number; matrix: number[] }[] }[];
}

interface Clip {
  fps: number;
  frames: number;
  speed: number;
  links: string[];
  motion: Range;
}

export interface Shot {
  model: string;
  target: [number, number, number];
  distance: number;
  azimuth: number;
  elevation: number;
  fov: number;
  shift: number;
  /** How far the target drops on a narrow screen, in metres, so the model clears the text under it. */
  drop: number;
  /** How many times farther back the camera sits on a narrow screen, so a wide model still fits. */
  back: number;
  /** Radius of the shadow under the model, in metres. */
  shadow: number;
  /** Degrees the camera swings to either side of its azimuth, slowly. */
  swing: number;
  /** Whether the recorded run plays: the robot crosses the floor and what it saw builds up around it. */
  run: boolean;
}

export interface Callout {
  link: string;
  el: HTMLElement;
}

/** Groups drawn fainter than the rest of their model. */
const FAINT: Record<string, number> = { wearer: 0.3 };

const still = { fov: 30, shift: 0.2, back: 1.35, swing: 0, run: false };
const tk1 = { ...still, model: 'tk1', drop: 0.16, shadow: 0.42 };

export const SHOTS: Record<string, Shot> = {
  hero: { ...tk1, target: [0, 0.54, 0], distance: 3.1, azimuth: 38, elevation: 7, shift: 0.17 },
  legs: { ...tk1, target: [0, 0.36, -0.02], distance: 2.0, azimuth: 70, elevation: 5 },
  arms: { ...tk1, target: [0, 0.74, -0.06], distance: 1.6, azimuth: 30, elevation: 14 },
  head: { ...tk1, target: [0, 0.96, 0], distance: 0.95, azimuth: 30, elevation: 6 },
  torso: { ...tk1, target: [0, 0.72, 0], distance: 1.75, azimuth: 148, elevation: 12 },
  run: { ...tk1, target: [0, 0.35, 0], distance: 6, azimuth: 52, elevation: 30, shift: 0.22, swing: 14, run: true, drop: 0.6 },
  hand1: { ...still, model: 'hand1', target: [0, 0.27, 0], distance: 1.5, azimuth: 28, elevation: 10, drop: 0.07, shadow: 0.14 },
  glove1: { ...still, model: 'glove1', target: [0, 0.1, 0], distance: 0.72, azimuth: 50, elevation: 16, drop: 0.05, shadow: 0.1 },
  dog1: { ...still, model: 'dog1', target: [0, 0.2, 0], distance: 1.9, azimuth: 50, elevation: 12, drop: 0.2, back: 2.2, shadow: 0.34 },
};

const faceVertex = /* glsl */ `
  varying vec3 vNormal;
  varying vec3 vView;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vView = -mv.xyz;
    vNormal = normalize(normalMatrix * normal);
    gl_Position = projectionMatrix * mv;
  }
`;

const faceFragment = /* glsl */ `
  uniform vec3 uBg;
  uniform vec3 uInk;
  uniform vec3 uSignal;
  uniform float uLit;
  varying vec3 vNormal;
  varying vec3 vView;
  void main() {
    vec3 n = normalize(vNormal);
    vec3 v = normalize(vView);
    float facing = abs(dot(n, v));
    float rim = pow(1.0 - facing, 3.0);
    float key = max(dot(n, normalize(vec3(0.3, 0.8, 0.5))), 0.0);
    vec3 tint = mix(uInk, uSignal, uLit);
    vec3 color = uBg + tint * (0.004 + key * 0.008 + rim * (0.03 + uLit * 0.06));
    gl_FragColor = vec4(color, 1.0);
    #include <colorspace_fragment>
  }
`;

const floorVertex = /* glsl */ `
  varying vec3 vWorld;
  void main() {
    vec4 w = modelMatrix * vec4(position, 1.0);
    vWorld = w.xyz;
    gl_Position = projectionMatrix * viewMatrix * w;
  }
`;

const floorFragment = /* glsl */ `
  uniform float uOffset;
  uniform float uShadow;
  uniform float uReach;
  uniform vec2 uCentre;
  uniform vec2 uUnder;
  uniform vec3 uInk;
  uniform vec3 uBg;
  varying vec3 vWorld;
  float grid(vec2 p, float step, float width) {
    vec2 g = abs(fract(p / step - 0.5) - 0.5) / fwidth(p / step);
    return 1.0 - min(min(g.x, g.y) / width, 1.0);
  }
  void main() {
    vec2 p = vec2(vWorld.x + uOffset, vWorld.z);
    float r = length(vWorld.xz - uCentre);
    float fade = smoothstep(uReach, 0.3, r);
    float minor = grid(p, 0.1, 1.0) * 0.012;
    float major = grid(p, 0.5, 1.2) * 0.03;
    float shadow = smoothstep(uShadow, 0.0, length((vWorld.xz - uUnder) * vec2(1.0, 1.35))) * 0.5;
    vec3 color = uBg + uInk * (minor + major) * fade;
    color = mix(color, uBg * 0.5, shadow);
    gl_FragColor = vec4(color, 1.0);
    #include <colorspace_fragment>
  }
`;

interface Link {
  node: THREE.Object3D;
  group: string;
  base: number;
  lines: THREE.LineBasicMaterial;
  faces: THREE.ShaderMaterial;
  lit: number;
}

async function fetchBuffer(url: string, onProgress: (share: number) => void): Promise<ArrayBuffer> {
  const response = await fetch(url);
  if (!response.ok || !response.body) throw new Error(`${url}: ${response.status}`);
  const total = Number(response.headers.get('content-length')) || 0;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    if (total) onProgress(Math.min(received / total, 1));
  }
  const out = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  onProgress(1);
  const gzipped = out[0] === 0x1f && out[1] === 0x8b;
  if (!gzipped) return out.buffer;
  return new Response(new Blob([out]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
}

const ORIGIN = new THREE.Vector2();

const damp = (current: number, target: number, lambda: number, dt: number) =>
  THREE.MathUtils.lerp(current, target, 1 - Math.exp(-lambda * dt));

/** One model on the stage: its links, the lines that get drawn in, and the loop it plays. */
class Model {
  readonly root = new THREE.Group();
  readonly links = new Map<string, Link>();
  private plotted: THREE.BufferGeometry[] = [];
  private plot = 1;
  private order: THREE.Object3D[] = [];
  private motion: Float32Array;
  private time = 0;

  constructor(
    manifest: Manifest,
    geometry: ArrayBuffer,
    private clip: Clip,
    motion: ArrayBuffer,
  ) {
    this.root.rotation.x = -Math.PI / 2;
    this.root.visible = false;
    this.build(manifest, geometry);
    this.motion = new Float32Array(motion, clip.motion[0], clip.motion[1]);
    this.order = clip.links.map((name) => this.links.get(name)!.node);
    this.pose(0);
  }

  get speed() {
    return this.clip.speed;
  }

  nodes(names: string[]) {
    return names.map((name) => this.links.get(name)?.node);
  }

  private build(manifest: Manifest, buffer: ArrayBuffer) {
    const shared = manifest.meshes.map((m) => {
      const faces = new THREE.BufferGeometry();
      faces.setAttribute('position', new THREE.BufferAttribute(new Float32Array(buffer, m.position[0], m.position[1]), 3));
      faces.setIndex(new THREE.BufferAttribute(new Uint32Array(buffer, m.index[0], m.index[1]), 1));
      faces.computeVertexNormals();
      const lines = new THREE.BufferGeometry();
      lines.setAttribute('position', new THREE.BufferAttribute(new Float32Array(buffer, m.lines[0], m.lines[1]), 3));
      return { faces, lines };
    });
    this.plotted = shared.map((m) => m.lines);
    for (const link of manifest.links) {
      const node = new THREE.Group();
      node.name = link.name;
      const base = 0.82 * (FAINT[link.group] ?? 1);
      const faces = new THREE.ShaderMaterial({
        vertexShader: faceVertex,
        fragmentShader: faceFragment,
        uniforms: { uBg: { value: BG }, uInk: { value: INK }, uSignal: { value: SIGNAL }, uLit: { value: 0 } },
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
      });
      const lines = new THREE.LineBasicMaterial({ color: INK.clone(), transparent: true, opacity: base });
      const parts = [
        ...(link.mesh === null ? [] : [{ mesh: link.mesh, matrix: null as number[] | null }]),
        ...link.instances,
      ];
      for (const part of parts) {
        const { faces: fg, lines: lg } = shared[part.mesh];
        const holder = new THREE.Group();
        if (part.matrix) {
          holder.matrixAutoUpdate = false;
          holder.matrix.fromArray(part.matrix);
        }
        holder.add(new THREE.Mesh(fg, faces), new THREE.LineSegments(lg, lines));
        node.add(holder);
      }
      this.root.add(node);
      this.links.set(link.name, { node, group: link.group, base, lines, faces, lit: 0 });
    }
  }

  /** Start drawing the lines in again, from none. */
  replot() {
    this.plot = 0;
  }

  private pose(frameFloat: number) {
    place(this.order, this.motion, this.clip.frames, frameFloat, true);
  }

  /** `posed` says something else has posed the links this frame, so the model's own loop stays out of it. */
  tick(dt: number, still: boolean, highlight: string | null, posed = false) {
    if (this.plot < 1) {
      this.plot = still ? 1 : Math.min(this.plot + dt / 2.8, 1);
      const eased = 1 - Math.pow(1 - this.plot, 3);
      for (const geometry of this.plotted) {
        const total = geometry.getAttribute('position').count;
        geometry.setDrawRange(0, this.plot >= 1 ? total : Math.floor((total * eased) / 2) * 2);
      }
    }
    if (!still) this.time += dt;
    if (!posed) this.pose((this.time * this.clip.fps) % this.clip.frames);
    for (const link of this.links.values()) {
      const lit = highlight === null ? 0 : link.group === highlight ? 1 : -1;
      link.lit = damp(link.lit, lit, 5, dt);
      const on = Math.max(link.lit, 0);
      const off = Math.max(-link.lit, 0);
      link.lines.color.copy(INK).lerp(SIGNAL, on);
      link.lines.opacity = link.base * (1 + on * 0.22 - off * 0.76);
      link.faces.uniforms.uLit.value = on;
    }
    return this.time;
  }
}

export class Stage {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(30, 1, 0.02, 50);
  private models = new Map<string, Model>();
  private loading = new Map<string, Promise<void>>();
  private current: Model | null = null;
  private run: Run | null = null;
  private swung = 0;
  /** Called every frame the run plays, with its time in seconds and whether it has just started over. */
  onRun: (time: number, restarted: boolean) => void = () => {};
  private floor!: THREE.ShaderMaterial;
  private last = 0;
  private running = false;
  private visible = true;
  private shot: Shot = { ...SHOTS.hero };
  private view: Shot = { ...SHOTS.hero, target: [...SHOTS.hero.target] };
  private pointer = new THREE.Vector2();
  private pointerDamped = new THREE.Vector2();
  private drag = { active: false, x: 0, azimuth: 0, held: 0 };
  private highlight: string | null = null;
  private callouts: Callout[] = [];
  private width = 1;
  private height = 1;
  private tmpV = new THREE.Vector3();
  reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  constructor(private canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance' });
    this.renderer.setClearColor(BG, 1);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.addFloor();
    this.resize();
    window.addEventListener('resize', () => this.resize());
    window.addEventListener('pointermove', (e) => {
      this.pointer.set((e.clientX / window.innerWidth) * 2 - 1, (e.clientY / window.innerHeight) * 2 - 1);
      if (this.drag.active) this.drag.azimuth = this.drag.held + (e.clientX - this.drag.x) * 0.25;
    });
    window.addEventListener('pointerup', () => {
      this.drag.active = false;
      document.documentElement.classList.remove('dragging');
    });
  }

  enableDrag(surface: HTMLElement) {
    surface.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'mouse') return;
      this.drag.active = true;
      this.drag.x = e.clientX;
      this.drag.held = this.drag.azimuth;
      document.documentElement.classList.add('dragging');
    });
  }

  /** Fetch a model from /<name>/ once. It appears when a shot of it is set. */
  load(name: string, onProgress: (share: number) => void = () => {}): Promise<void> {
    let pending = this.loading.get(name);
    if (!pending) {
      pending = this.fetchModel(name, onProgress);
      this.loading.set(name, pending);
      pending.catch(() => this.loading.delete(name));
    }
    return pending;
  }

  private async fetchModel(name: string, onProgress: (share: number) => void) {
    const base = `/${name}`;
    const [manifest, clip] = await Promise.all([
      fetch(`${base}/model.json`).then((r) => r.json() as Promise<Manifest>),
      fetch(`${base}/motion.json`).then((r) => r.json() as Promise<Clip>),
    ]);
    let geometryShare = 0;
    let motionShare = 0;
    const report = () => onProgress(geometryShare * 0.93 + motionShare * 0.07);
    const [geometry, motion] = await Promise.all([
      fetchBuffer(`${base}/model.bin.gz`, (s) => ((geometryShare = s), report())),
      fetchBuffer(`${base}/motion.bin`, (s) => ((motionShare = s), report())),
    ]);
    const model = new Model(manifest, geometry, clip, motion);
    this.models.set(name, model);
    this.scene.add(model.root);
    if (this.shot.model === name) this.show(model);
  }

  /** Fetch the recorded run from /scene/ and tie it to the TK1, which must be loaded. */
  async loadRun() {
    const data = (await fetch('/scene/scene.json').then((r) => r.json())) as RunData;
    const buffer = await fetchBuffer('/scene/scene.bin.gz', () => {});
    const run = new Run(data, buffer, this.models.get('tk1')!.nodes(data.links));
    SHOTS.run.target = run.target;
    SHOTS.run.distance = run.distance;
    this.scene.add(run.root);
    this.run = run;
    this.sizePoints();
    if (this.shot.run) this.setShot('run');
  }

  /** Jump the recorded run to a time, in seconds. The screenshot script uses it. */
  seekRun(time: number) {
    if (this.run) this.run.time = time;
  }

  /** How long the recorded run is, in seconds, once it has loaded. */
  get runDuration() {
    return this.run?.duration ?? null;
  }

  private sizePoints() {
    const pixels = this.height * this.renderer.getPixelRatio();
    this.run?.setScale(pixels / (2 * Math.tan(THREE.MathUtils.degToRad(this.view.fov) / 2)));
  }

  private show(model: Model) {
    if (this.current === model) return;
    if (this.current) this.current.root.visible = false;
    this.current = model;
    model.root.visible = true;
    model.replot();
  }

  private addFloor() {
    this.floor = new THREE.ShaderMaterial({
      vertexShader: floorVertex,
      fragmentShader: floorFragment,
      uniforms: {
        uOffset: { value: 0 },
        uShadow: { value: SHOTS.hero.shadow },
        uReach: { value: 3 },
        uCentre: { value: new THREE.Vector2() },
        uUnder: { value: new THREE.Vector2() },
        uInk: { value: INK },
        uBg: { value: BG },
      },
      depthWrite: false,
    });
    const plane = new THREE.Mesh(new THREE.PlaneGeometry(24, 24), this.floor);
    plane.rotation.x = -Math.PI / 2;
    plane.renderOrder = -1;
    this.scene.add(plane);
  }

  /** Aim the camera. A shot of another model swaps the model and jumps there; the same model's shots glide. */
  setShot(name: string) {
    const shot = SHOTS[name];
    if (!shot) return;
    const swap = shot.model !== this.shot.model;
    this.shot = { ...shot, target: [...shot.target] };
    this.swung = 0;
    if (this.run) {
      this.run.root.visible = shot.run;
      if (shot.run) this.run.seek((this.run.time = 0));
    }
    if (!swap) return;
    this.view = { ...shot, target: [...shot.target] };
    this.view.target[1] -= this.narrow ? shot.drop : 0;
    this.view.distance *= this.narrow ? shot.back : 1;
    this.drag.azimuth = 0;
    const model = this.models.get(shot.model);
    if (model) this.show(model);
    else if (this.current) {
      this.current.root.visible = false;
      this.current = null;
    }
  }

  setHighlight(group: string | null) {
    this.highlight = group;
  }

  setCallouts(callouts: Callout[]) {
    this.callouts = callouts;
  }

  setVisible(visible: boolean) {
    this.visible = visible;
    if (visible && !this.running) this.start();
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.last = performance.now();
    const loop = (now: number) => {
      if (!this.visible) {
        this.running = false;
        return;
      }
      const dt = Math.min((now - this.last) / 1000, 0.1);
      this.last = now;
      this.tick(dt);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  private get narrow() {
    return this.width < 900;
  }

  private resize() {
    this.width = this.canvas.clientWidth || window.innerWidth;
    this.height = this.canvas.clientHeight || window.innerHeight;
    this.renderer.setSize(this.width, this.height, false);
    this.camera.aspect = this.width / this.height;
    this.applyShift();
    this.sizePoints();
  }

  private applyShift() {
    const shift = this.narrow ? 0 : this.view.shift;
    this.camera.setViewOffset(this.width, this.height, -shift * this.width, 0, this.width, this.height);
    this.camera.updateProjectionMatrix();
  }

  private tick(dt: number) {
    const run = this.shot.run ? this.run : null;
    if (run && this.reducedMotion) {
      // With motion reduced, the run is shown finished: every look, every pin, the whole path.
      run.seek((run.time = run.duration));
      this.onRun(run.time, false);
    } else if (run) {
      this.onRun(run.time, run.advance(dt));
    }
    if (this.current) {
      const time = this.current.tick(dt, this.reducedMotion, this.highlight, run !== null);
      this.floor.uniforms.uOffset.value = run ? 0 : (time * this.current.speed) % 10;
    }
    const floor = this.floor.uniforms;
    (floor.uUnder.value as THREE.Vector2).copy(run ? run.under : ORIGIN);
    (floor.uCentre.value as THREE.Vector2).set(this.view.target[0], this.view.target[2]).multiplyScalar(run ? 1 : 0);
    floor.uReach.value = damp(floor.uReach.value, run ? run.distance * 0.8 : 3, 2.4, dt);

    const goal = this.shot;
    if (run) {
      // The camera leans toward the robot as it crosses the floor. A narrow screen cannot hold the whole run, so it follows.
      const follow = this.narrow ? 0.85 : 0.55;
      goal.target[0] = THREE.MathUtils.lerp(run.target[0], run.under.x, follow);
      goal.target[2] = THREE.MathUtils.lerp(run.target[2], run.under.y, follow);
    }
    const v = this.view;
    const settle = this.reducedMotion ? 1e6 : 2.4;
    v.target[0] = damp(v.target[0], goal.target[0], settle, dt);
    v.target[1] = damp(v.target[1], goal.target[1] - (this.narrow ? goal.drop : 0), settle, dt);
    v.target[2] = damp(v.target[2], goal.target[2], settle, dt);
    v.distance = damp(v.distance, goal.distance * (this.narrow ? goal.back : 1), settle, dt);
    v.azimuth = damp(v.azimuth, goal.azimuth, settle, dt);
    v.elevation = damp(v.elevation, goal.elevation, settle, dt);
    v.fov = damp(v.fov, goal.fov, settle, dt);
    v.shift = damp(v.shift, goal.shift, settle, dt);
    v.shadow = damp(v.shadow, goal.shadow, settle, dt);
    this.floor.uniforms.uShadow.value = v.shadow;
    if (!this.drag.active) this.drag.azimuth = damp(this.drag.azimuth, 0, 0.6, dt);
    this.pointerDamped.x = damp(this.pointerDamped.x, this.pointer.x, 3, dt);
    this.pointerDamped.y = damp(this.pointerDamped.y, this.pointer.y, 3, dt);

    const sway = this.reducedMotion ? 0 : 1;
    this.swung += dt * sway;
    const swing = goal.swing * Math.sin(this.swung * 0.16);
    const azimuth = THREE.MathUtils.degToRad(v.azimuth + swing + (this.drag.azimuth + this.pointerDamped.x * 4) * sway);
    const elevation = THREE.MathUtils.degToRad(v.elevation - this.pointerDamped.y * 2.5 * sway);
    const [tx, ty, tz] = v.target;
    this.camera.position.set(
      tx + v.distance * Math.cos(elevation) * Math.cos(azimuth),
      ty + v.distance * Math.sin(elevation),
      tz - v.distance * Math.cos(elevation) * Math.sin(azimuth),
    );
    this.camera.lookAt(tx, ty, tz);
    this.camera.fov = v.fov;
    this.applyShift();

    this.renderer.render(this.scene, this.camera);
    this.placeCallouts();
  }

  private placeCallouts() {
    for (const { link, el } of this.callouts) {
      const node = this.current?.links.get(link)?.node;
      if (!node) continue;
      node.getWorldPosition(this.tmpV);
      this.tmpV.project(this.camera);
      const x = (this.tmpV.x * 0.5 + 0.5) * this.width;
      const y = (-this.tmpV.y * 0.5 + 0.5) * this.height;
      el.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
    }
  }
}
