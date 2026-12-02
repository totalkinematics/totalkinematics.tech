import * as THREE from 'three';
import { BG, INK, place, type Range } from './ink';
import { Run, type RunData } from './run';

interface Manifest {
  meshes: { low: number[]; span: number[]; position: Range; index: Range; wide: boolean; lines: Range }[];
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
  /** Whether the recorded run plays. It opens with the robot already at the table, as if it had been walking there
   * all along, and plays the rest from there. */
  run: boolean;
}

/** Groups drawn fainter than the rest of their model. */
const FAINT: Record<string, number> = { wearer: 0.3 };

const still = { fov: 30, shift: 0.2, back: 1.35, swing: 0, run: false };
const tk1 = { ...still, model: 'tk1', drop: 0.16, shadow: 0.42 };

export const SHOTS: Record<string, Shot> = {
  hero: { ...tk1, target: [0, 0.54, 0], distance: 3.1, azimuth: 38, elevation: 7, shift: 0.17 },
  tk1: { ...tk1, target: [0, 0.56, 0], distance: 2.9, azimuth: 24, elevation: 9, drop: 0.5, back: 1.7 },
  run: { ...tk1, target: [0, 0.45, 0], distance: 3.9, azimuth: 52, elevation: 30, shift: 0.22, swing: 14, run: true, drop: 0.25, back: 1.1 },
  hand1: { ...still, model: 'hand1', target: [0, 0.27, 0], distance: 1.5, azimuth: 28, elevation: 10, drop: 0.21, back: 1.6, shadow: 0.14 },
  glove1: { ...still, model: 'glove1', target: [0, 0.1, 0], distance: 0.72, azimuth: 50, elevation: 16, drop: 0.12, back: 1.8, shadow: 0.1 },
  dog1: { ...still, model: 'dog1', target: [0, 0.2, 0], distance: 1.9, azimuth: 50, elevation: 12, drop: 0.37, back: 2.2, shadow: 0.34 },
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
  varying vec3 vNormal;
  varying vec3 vView;
  void main() {
    vec3 n = normalize(vNormal);
    vec3 v = normalize(vView);
    float facing = abs(dot(n, v));
    float rim = pow(1.0 - facing, 3.0);
    float key = max(dot(n, normalize(vec3(0.3, 0.8, 0.5))), 0.0);
    vec3 color = uBg + uInk * (0.004 + key * 0.008 + rim * 0.03);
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
}

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return response.json();
}

/** Geometry is stored as steps: each number is its difference from the one three before it. The running sum, which
 * wraps at the array's width, gives the numbers back. */
function sums<T extends Uint16Array | Uint32Array>(steps: T): T {
  const out = steps.slice() as T;
  for (let i = 3; i < out.length; i++) out[i] += out[i - 3];
  return out;
}

/** A mesh's points sit on a 16-bit grid over the mesh's own box. */
function metres(grid: Uint16Array, low: number[], span: number[]): Float32Array {
  const out = new Float32Array(grid.length);
  for (let i = 0; i < grid.length; i++) out[i] = low[i % 3] + (grid[i] / 65535) * span[i % 3];
  return out;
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
      const points = ([offset, count]: Range) => new THREE.BufferAttribute(metres(sums(new Uint16Array(buffer, offset, count)), m.low, m.span), 3);
      const index = new (m.wide ? Uint32Array : Uint16Array)(buffer, m.index[0], m.index[1]);
      const faces = new THREE.BufferGeometry();
      faces.setAttribute('position', points(m.position));
      faces.setIndex(new THREE.BufferAttribute(sums(index), 1));
      faces.computeVertexNormals();
      const lines = new THREE.BufferGeometry();
      lines.setAttribute('position', points(m.lines));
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
        uniforms: { uBg: { value: BG }, uInk: { value: INK } },
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
      });
      const lines = new THREE.LineBasicMaterial({ color: INK, transparent: true, opacity: base });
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
      this.links.set(link.name, { node });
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
  tick(dt: number, still: boolean, posed = false) {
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
  private shotName = 'hero';
  /** Whether the recorded run holds the stage: its shot is set and it has loaded. */
  private inRun = false;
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
  private width = 1;
  private height = 1;
  reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  constructor(private canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance' });
    this.renderer.setClearColor(BG, 1);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.addFloor();
    this.resize();
    window.addEventListener('resize', () => this.resize());
    window.addEventListener('pointermove', (e) => {
      // A finger scrolling the page is not pointing at anything.
      if (e.pointerType !== 'mouse') return;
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
      fetchJson<Manifest>(`${base}/model.json`),
      fetchJson<Clip>(`${base}/motion.json`),
    ]);
    let geometryShare = 0;
    let motionShare = 0;
    const report = () => onProgress(geometryShare * 0.93 + motionShare * 0.07);
    const [geometry, motion] = await Promise.all([
      fetchBuffer(`${base}/model.bin.gz`, (s) => ((geometryShare = s), report())),
      fetchBuffer(`${base}/motion.bin.gz`, (s) => ((motionShare = s), report())),
    ]);
    const model = new Model(manifest, geometry, clip, motion);
    this.models.set(name, model);
    this.scene.add(model.root);
    if (this.shot.model === name) this.show(model);
  }

  /** Fetch the recorded run from /scene/ and tie it to the TK1, which must be loaded. */
  async loadRun(from: number) {
    const data = await fetchJson<RunData>('/scene/scene.json');
    const buffer = await fetchBuffer('/scene/scene.bin.gz', () => {});
    const run = new Run(data, buffer, this.models.get('tk1')!.nodes(data.links), from);
    SHOTS.run.target = run.target;
    this.scene.add(run.root);
    this.run = run;
    this.sizePoints();
    if (this.shot.run) this.setShot(this.shotName);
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

  /** Aim the camera. Between two shots of a model standing in one place it glides. To another model it cuts, and
   * it cuts into and out of the recorded run, where the robot is somewhere else on the floor. */
  setShot(name: string) {
    const shot = SHOTS[name];
    if (!shot) return;
    const inRun = shot.run && this.run !== null;
    const cut = shot.model !== this.shot.model || inRun !== this.inRun;
    this.shot = { ...shot, target: [...shot.target] };
    this.shotName = name;
    this.inRun = inRun;
    this.swung = 0;
    if (this.run) {
      this.run.root.visible = inRun;
      if (inRun) this.run.seek((this.run.time = this.run.from));
    }
    if (!cut) return;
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
      // A frame's time can come before the clock read that started the loop, so the first step may be negative.
      const dt = THREE.MathUtils.clamp((now - this.last) / 1000, 0, 0.1);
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
    const run = this.inRun ? this.run : null;
    if (run && this.reducedMotion) {
      // With motion reduced, the run is shown finished: every look, every pin, the whole path.
      run.seek((run.time = run.duration));
      this.onRun(run.time, false);
    } else if (run) {
      this.onRun(run.time, run.advance(dt));
    }
    if (this.current) {
      const time = this.current.tick(dt, this.reducedMotion, run !== null);
      this.floor.uniforms.uOffset.value = run ? 0 : (time * this.current.speed) % 10;
    }
    const floor = this.floor.uniforms;
    (floor.uUnder.value as THREE.Vector2).copy(run ? run.under : ORIGIN);
    (floor.uCentre.value as THREE.Vector2).set(this.view.target[0], this.view.target[2]).multiplyScalar(run ? 1 : 0);

    const goal = this.shot;
    const v = this.view;
    // With motion reduced the camera is where the shot puts it, with no glide.
    const settle = (current: number, target: number) => (this.reducedMotion ? target : damp(current, target, 2.4, dt));
    v.target[0] = settle(v.target[0], goal.target[0]);
    v.target[1] = settle(v.target[1], goal.target[1] - (this.narrow ? goal.drop : 0));
    v.target[2] = settle(v.target[2], goal.target[2]);
    v.distance = settle(v.distance, goal.distance * (this.narrow ? goal.back : 1));
    v.azimuth = settle(v.azimuth, goal.azimuth);
    v.elevation = settle(v.elevation, goal.elevation);
    v.fov = settle(v.fov, goal.fov);
    v.shift = settle(v.shift, goal.shift);
    v.shadow = settle(v.shadow, goal.shadow);
    floor.uShadow.value = v.shadow;
    floor.uReach.value = settle(floor.uReach.value, run ? 3.8 : 3);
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
  }
}
