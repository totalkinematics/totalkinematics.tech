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
  /** How far out from the camera's target the floor's grid shows, in metres. */
  reach: number;
  /** Degrees the camera swings to either side of its azimuth, slowly. */
  swing: number;
  /** Whether the recorded run plays. The robot stops walking, the table comes up out of the floor in front of it,
   * and the run plays from there. */
  run: boolean;
}

/** Matches the CSS `@media (max-width: 900px)` phone layout breakpoint across components and global.css. */
const PHONE = '(max-width: 900px)';
/** Matches the CSS `@media (prefers-reduced-motion: reduce)` media query across components and global.css. */
const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';

/** What of a shot the camera glides through. */
const GLIDES = ['distance', 'azimuth', 'elevation', 'fov', 'shift', 'shadow', 'reach', 'swing', 'drop', 'back'] as const;
/** How far into the run's screen the reader is, of `Stage.arrive`'s share, when the robot stops for the table. On a
 * narrow screen the screen before still covers the robot at half way, so it stops later. */
const LINE = { wide: 0.5, narrow: 0.9 };
/** Seconds from walking to the table standing in front of the robot, and from that back to walking. */
const ARRIVE = 1.5;
const LEAVE = 0.9;
/** The share of that in which the robot stops. The table comes up in the rest. */
const HALT = 0.3;

/** Groups drawn fainter than the rest of their model. */
const FAINT: Record<string, number> = { wearer: 0.3 };

const still = { fov: 30, shift: 0.2, back: 1.35, swing: 0, reach: 3, run: false };
const tk1 = { ...still, model: 'tk1', drop: 0.16, shadow: 0.42 };

export const SHOTS: Record<string, Shot> = {
  hero: { ...tk1, target: [0, 0.54, 0], distance: 3.1, azimuth: 38, elevation: 7, shift: 0.17 },
  tk1: { ...tk1, target: [0, 0.56, 0], distance: 2.9, azimuth: 24, elevation: 9, drop: 0.5, back: 1.7 },
  run: { ...tk1, target: [0, 0.45, 0], distance: 3.9, azimuth: 52, elevation: 30, shift: 0.22, swing: 14, reach: 3.8, run: true, drop: 0.25, back: 1.1 },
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

/** One material draws the faces of every model, and one for each shade their lines. */
const FACES = new THREE.ShaderMaterial({
  vertexShader: faceVertex,
  fragmentShader: faceFragment,
  uniforms: { uBg: { value: BG }, uInk: { value: INK } },
  side: THREE.DoubleSide,
  polygonOffset: true,
  polygonOffsetFactor: 1,
  polygonOffsetUnits: 1,
});
const LINES = new Map<number, THREE.LineBasicMaterial>();
function lines(opacity: number) {
  let material = LINES.get(opacity);
  if (!material) LINES.set(opacity, (material = new THREE.LineBasicMaterial({ color: INK, transparent: true, opacity })));
  return material;
}

class HttpError extends Error {
  constructor(
    url: string,
    readonly status: number,
  ) {
    super(`${url}: ${status}`);
  }
}

function abortError(signal: AbortSignal) {
  return signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
}

function waitMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(id);
      reject(abortError(signal!));
    };
    const id = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new HttpError(url, response.status);
  return response.json();
}

/** Run a download again when the network drops it or an edge returns 5xx, after 1, 2 and 4 s: a phone that loses its
 * signal for a moment must not leave a screen empty. Stops immediately when `signal` aborts. */
async function retried<T>(attempt: () => Promise<T>, signal?: AbortSignal, tries = 4): Promise<T> {
  for (let i = 1; ; i++) {
    if (signal?.aborted) throw abortError(signal);
    try {
      return await attempt();
    } catch (error) {
      if (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) throw error;
      const transient = error instanceof TypeError || (error instanceof HttpError && error.status >= 500 && error.status < 600);
      if (i >= tries || !transient) throw error;
      console.warn(error);
      await waitMs(1000 * 2 ** (i - 1), signal);
    }
  }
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

async function fetchBuffer(url: string, onProgress: (share: number) => void, signal?: AbortSignal): Promise<ArrayBuffer> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new HttpError(url, response.status);
  if (!response.body) throw new Error(`${url}: empty response body`);
  const total = Number(response.headers.get('content-length')) || 0;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal?.aborted) throw abortError(signal);
      if (done) break;
      chunks.push(value);
      received += value.length;
      if (total) onProgress(Math.min(received / total, 1));
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  const out = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  if (signal?.aborted) throw abortError(signal);
  onProgress(1);
  // Cloudflare sends the gzip file as it is. A server that adds Content-Encoding has undone it already, and the
  // exporter never writes data that starts the way gzip does (scripts/tkmodel.py), so the first two bytes tell.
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
  private geometries: THREE.BufferGeometry[] = [];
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
    this.geometries = shared.flatMap((m) => [m.faces, m.lines]);
    this.plotted = shared.map((m) => m.lines);
    for (const link of manifest.links) {
      const node = new THREE.Group();
      node.name = link.name;
      const edges = lines(0.82 * (FAINT[link.group] ?? 1));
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
        holder.add(new THREE.Mesh(fg, FACES), new THREE.LineSegments(lg, edges));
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

  tick(dt: number, walkDt: number, still: boolean) {
    if (this.plot < 1) {
      this.plot = still ? 1 : Math.min(this.plot + dt / 2.8, 1);
      const eased = 1 - Math.pow(1 - this.plot, 3);
      for (const geometry of this.plotted) {
        const total = geometry.getAttribute('position').count;
        geometry.setDrawRange(0, this.plot >= 1 ? total : Math.floor((total * eased) / 2) * 2);
      }
    }
    if (!still) this.time += walkDt;
    this.pose((this.time * this.clip.fps) % this.clip.frames);
    return this.time;
  }

  dispose() {
    for (const geometry of this.geometries) geometry.dispose();
    this.geometries = [];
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
  private runTarget: [number, number, number] | null = null;
  private runLoading: Promise<void> | null = null;
  private runFrom: number | null = null;
  /** How far the reader has scrolled into the run's screen, 0 to 1. */
  private arrival = 0;
  /** From 0, the robot walking, to 1, the robot stopped with the table up in front of it. The run plays at 1. */
  private at = 0;
  private held: number | null = null;
  private swung = 0;
  /** Called every frame the run plays, with its time in seconds and whether it has just started over. */
  onRun: (time: number, restarted: boolean) => void = () => {};
  /** Called once the recorded run finishes loading. */
  onRunLoaded: () => void = () => {};
  private floor!: THREE.ShaderMaterial;
  private floorGeometry!: THREE.PlaneGeometry;
  private abort = new AbortController();
  private rafId = 0;
  private disposed = false;
  private last = 0;
  private started = false;
  private running = false;
  private visible = true;
  private shot: Shot = { ...SHOTS.hero };
  private view: Shot = { ...SHOTS.hero, target: [...SHOTS.hero.target] };
  private pointer = new THREE.Vector2();
  private pointerDamped = new THREE.Vector2();
  private drag = { active: false, x: 0, azimuth: 0, held: 0 };
  private width = 1;
  private height = 1;
  private phone = window.matchMedia(PHONE);
  private motion = window.matchMedia(REDUCED_MOTION);
  private dragSurfaces = new WeakSet<HTMLElement>();
  // Updated from MediaQueryListEvent.matches without polling `.matches` on the listened MQLs:
  // reading `.matches` on a listened MQL before BeginMainFrame swallows Blink's `change` event.
  private osReduced = this.motion.matches;
  private userReduced = false;
  narrow = this.phone.matches;
  reducedMotion = this.osReduced;
  /** With motion reduced nothing moves between changes, so the stage draws only this many frames after each one. Two
   * settle it: the floor follows the camera's target a frame late. */
  private frames = 3;

  // A drag ends where the window stops hearing the mouse: let go, cancelled, reduced motion toggled on, or window blurred.
  private releaseDrag = () => {
    this.drag.active = false;
    document.documentElement.classList.remove('dragging');
  };

  constructor(private canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance' });
    this.renderer.setClearColor(BG, 1);
    this.renderer.localClippingEnabled = true;
    const { signal } = this.abort;
    // three.js rebuilds what it draws when a lost context comes back, but not the clear colour.
    canvas.addEventListener(
      'webglcontextrestored',
      () => {
        this.renderer.setClearColor(BG, 1);
        this.invalidate();
      },
      { signal },
    );
    this.addFloor();
    this.resize();
    window.addEventListener('resize', () => this.resize(), { signal });
    this.phone.addEventListener(
      'change',
      (e) => {
        this.narrow = e.matches;
        this.resize();
      },
      { signal },
    );
    this.motion.addEventListener(
      'change',
      (e) => {
        this.osReduced = e.matches;
        this.applyReducedMotion();
      },
      { signal },
    );
    // A window moved to a screen of another density gets no resize.
    const watchRatio = () => {
      if (this.disposed) return;
      window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener('change', () => (this.resize(), watchRatio()), { once: true, signal });
    };
    watchRatio();
    window.addEventListener(
      'pointermove',
      (e) => {
        // A finger scrolling the page is not pointing at anything.
        if (e.pointerType !== 'mouse') return;
        this.pointer.set((e.clientX / window.innerWidth) * 2 - 1, (e.clientY / window.innerHeight) * 2 - 1);
        if (this.drag.active) {
          if (this.reducedMotion || (e.buttons & 1) === 0) this.releaseDrag();
          else this.drag.azimuth = this.drag.held + (e.clientX - this.drag.x) * 0.25;
        }
      },
      { signal },
    );
    for (const event of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(event, this.releaseDrag, { signal });
  }

  setReducedMotion(on: boolean) {
    this.userReduced = on;
    this.applyReducedMotion();
  }

  private applyReducedMotion() {
    const next = this.osReduced || this.userReduced;
    if (next === this.reducedMotion) return;
    this.reducedMotion = next;
    if (this.reducedMotion) {
      this.releaseDrag();
      this.drag.azimuth = 0;
    } else if (this.run && this.run.time >= this.run.duration) {
      this.run.time = this.run.from;
    }
    this.invalidate();
  }

  enableDrag(surface: HTMLElement) {
    if (this.dragSurfaces.has(surface)) return;
    this.dragSurfaces.add(surface);
    surface.addEventListener(
      'pointerdown',
      (e) => {
        // Camera drag sway is suppressed under reduced motion; read live query so mid-visit toggles re-enable drag cleanly.
        if (this.reducedMotion || e.pointerType !== 'mouse' || e.button !== 0) return;
        this.drag.active = true;
        this.drag.x = e.clientX;
        this.drag.held = this.drag.azimuth;
        document.documentElement.classList.add('dragging');
      },
      { signal: this.abort.signal },
    );
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.running = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this.abort.abort();
    document.documentElement.classList.remove('dragging');
    this.floorGeometry.dispose();
    this.floor.dispose();
    for (const model of this.models.values()) model.dispose();
    this.models.clear();
    this.run?.dispose();
    this.run = null;
    this.renderer.dispose();
    this.renderer.getContext().getExtension('WEBGL_lose_context')?.loseContext();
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

  /** Child AbortController linked to `this.abort` so disposing or failing one file cancels sibling fetches/retries. */
  private loadController() {
    const controller = new AbortController();
    const onParentAbort = () => controller.abort(this.abort.signal.reason);
    if (this.abort.signal.aborted) controller.abort(this.abort.signal.reason);
    else this.abort.signal.addEventListener('abort', onParentAbort, { once: true });
    return {
      signal: controller.signal,
      cancel: () => controller.abort(),
      cleanup: () => this.abort.signal.removeEventListener('abort', onParentAbort),
    };
  }

  private async fetchModel(name: string, onProgress: (share: number) => void) {
    const base = `/${name}`;
    let geometryShare = 0;
    let motionShare = 0;
    const { signal, cancel, cleanup } = this.loadController();
    const report = () => {
      if (!signal.aborted) onProgress(geometryShare * 0.93 + motionShare * 0.07);
    };
    try {
      // The file names are fixed, so the binaries need not wait for the manifests; each file retries independently.
      const [manifest, clip, geometry, motion] = await Promise.all([
        retried(() => fetchJson<Manifest>(`${base}/model.json`, signal), signal),
        retried(() => fetchJson<Clip>(`${base}/motion.json`, signal), signal),
        retried(() => fetchBuffer(`${base}/model.bin.gz`, (s) => ((geometryShare = s), report()), signal), signal),
        retried(() => fetchBuffer(`${base}/motion.bin.gz`, (s) => ((motionShare = s), report()), signal), signal),
      ]);
      if (this.disposed) return;
      const model = new Model(manifest, geometry, clip, motion);
      this.models.set(name, model);
      this.scene.add(model.root);
      if (this.shot.model === name) {
        this.show(model);
        this.invalidate();
      }
    } catch (error) {
      cancel();
      throw error;
    } finally {
      cleanup();
    }
  }

  /** Fetch the recorded run from /scene/ and tie it to the tk1, which must be loaded. */
  loadRun(from: number): Promise<void> {
    this.runFrom = from;
    if (this.run) return Promise.resolve();
    if (!this.runLoading) {
      this.runLoading = this.fetchRun(from);
      this.runLoading.catch(() => {
        this.runLoading = null;
      });
    }
    return this.runLoading;
  }

  private async fetchRun(from: number) {
    const { signal, cancel, cleanup } = this.loadController();
    try {
      const [data, buffer] = await Promise.all([
        retried(() => fetchJson<RunData>('/scene/scene.json', signal), signal),
        retried(() => fetchBuffer('/scene/scene.bin.gz', () => {}, signal), signal),
      ]);
      if (this.disposed) return;
      const run = new Run(data, buffer, this.models.get('tk1')!.nodes(data.links), from);
      this.runTarget = run.target;
      this.scene.add(run.root);
      this.run = run;
      this.runLoading = null;
      this.sizePoints();
      this.onRunLoaded();
      if (this.shot.run) this.invalidate();
    } catch (error) {
      cancel();
      throw error;
    } finally {
      cleanup();
    }
  }

  /** Say how far the reader has scrolled into the run's screen: 0 as it comes into view, 1 once it is in place. */
  arrive(share: number) {
    if (share === this.arrival) return;
    this.arrival = share;
    if (this.shot.run) this.invalidate();
  }

  /** Jump the recorded run to a time, in seconds, with the table up. The screenshot script uses it. */
  seekRun(time: number) {
    if (!this.run) return;
    this.run.time = time;
    this.at = 1;
    this.invalidate();
  }

  /** Hold the table's coming at a share of the way, or let it go with null. The screenshot script uses it. */
  holdAt(share: number | null) {
    this.held = share;
    this.invalidate();
  }

  /** Draw again: something on the stage has changed. Only motion reduced needs telling; otherwise it draws every frame. */
  private invalidate() {
    this.frames = 3;
    this.wake();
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
    this.floorGeometry = new THREE.PlaneGeometry(24, 24);
    const plane = new THREE.Mesh(this.floorGeometry, this.floor);
    plane.rotation.x = -Math.PI / 2;
    plane.renderOrder = -1;
    this.scene.add(plane);
  }

  /** Aim the camera. Between two shots of a model it glides. To another model it cuts. */
  setShot(name: string) {
    const shot = SHOTS[name];
    if (!shot || shot === this.shot) return;
    const cut = shot.model !== this.shot.model;
    this.shot = shot;
    this.swung = 0;
    this.invalidate();
    if (shot.run && this.run === null && this.runFrom !== null) {
      // Its download may have failed while the reader was elsewhere: try again now the reader is here.
      this.loadRun(this.runFrom).catch(console.error);
    }
    if (!cut) return;
    // Cut back to the run from another model, the table is up as the reader left it.
    this.at = this.stopped ? 1 : 0;
    const goal = this.goal;
    this.view = { ...goal, target: [...goal.target] };
    this.view.target[1] -= this.narrow ? goal.drop : 0;
    this.view.distance *= this.narrow ? goal.back : 1;
    this.drag.azimuth = 0;
    const model = this.models.get(shot.model);
    if (model) this.show(model);
    else {
      if (this.current) this.current.root.visible = false;
      this.current = null;
      // Its download may have failed while the reader was elsewhere: try again now the reader is here.
      this.load(shot.model).catch(console.error);
    }
  }

  /** Whether the robot is to be stopped at the table: the run's shot is set, the run has loaded, and the reader is
   * far enough into its screen. */
  private get stopped() {
    return this.shot.run && this.run !== null && this.arrival >= LINE[this.narrow ? 'narrow' : 'wide'];
  }

  /** What the camera makes for. The run's shot comes in from its model's own as the reader scrolls into its screen,
   * so the handover between the two is nowhere on the page. */
  private get goal(): Shot {
    const to = this.shot;
    if (!to.run) return to;
    const target = this.runTarget ?? to.target;
    const from = SHOTS[to.model];
    const share = this.reducedMotion ? Number(this.arrival >= LINE[this.narrow ? 'narrow' : 'wide']) : THREE.MathUtils.smootherstep(this.arrival, 0, 1);
    const mix = (a: number, b: number) => a + (b - a) * share;
    const goal = { ...to, target: target.map((v, i) => mix(from.target[i], v)) as Shot['target'] };
    for (const key of GLIDES) goal[key] = mix(from[key], to[key]);
    return goal;
  }

  setVisible(visible: boolean) {
    this.visible = visible;
    this.wake();
  }

  start() {
    this.started = true;
    this.wake();
  }

  private wake() {
    if (this.disposed || !this.started || !this.visible || this.running) return;
    this.running = true;
    this.last = performance.now();
    const loop = (now: number) => {
      this.rafId = 0;
      if (this.disposed || !this.visible || (this.reducedMotion && this.frames <= 0)) {
        this.running = false;
        return;
      }
      if (this.reducedMotion) this.frames--;
      // A frame's time can come before the clock read that started the loop, so the first step may be negative.
      const dt = THREE.MathUtils.clamp((now - this.last) / 1000, 0, 0.1);
      this.last = now;
      this.tick(dt);
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  private resize() {
    this.narrow = window.matchMedia(PHONE).matches;
    this.width = this.canvas.clientWidth || window.innerWidth;
    this.height = this.canvas.clientHeight || window.innerHeight;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(this.width, this.height, false);
    this.camera.aspect = this.width / this.height;
    this.applyShift();
    this.sizePoints();
    this.invalidate();
  }

  private applyShift() {
    const shift = this.narrow ? 0 : this.view.shift;
    this.camera.setViewOffset(this.width, this.height, -shift * this.width, 0, this.width, this.height);
    this.camera.updateProjectionMatrix();
  }

  private tick(dt: number) {
    if (this.reducedMotion && this.drag.active) {
      this.releaseDrag();
      this.drag.azimuth = 0;
    }
    // The robot stops, then the table comes up, on the clock: a reader who stops scrolling is not left with half of it.
    const there = this.run !== null && this.shot.model === SHOTS.run.model;
    const step = this.reducedMotion || !there ? 1 : dt / (this.stopped ? ARRIVE : LEAVE);
    this.at = THREE.MathUtils.clamp(this.at + (this.stopped ? step : -step), 0, 1);
    const at = there ? (this.held ?? this.at) : 0;
    const halt = THREE.MathUtils.smoothstep(at, 0, HALT);
    const run = at > 0 ? this.run : null;
    const floor = this.floor.uniforms;
    if (this.current) {
      const time = this.current.tick(dt, dt * (1 - halt), this.reducedMotion);
      floor.uOffset.value = (time * this.current.speed) % 10;
    }
    if (this.run) this.run.root.visible = run !== null;
    if (run) {
      run.rise((at - HALT) / (1 - HALT));
      // With motion reduced, the run is shown finished: every look, every pin, the whole path.
      if (this.reducedMotion) run.time = run.duration;
      const restarted = at === 1 && !this.reducedMotion && run.advance(dt);
      if (at < 1 && !this.reducedMotion) run.time = run.from;
      // The walk slows first, and the robot takes the run's pose as it stops.
      run.seek(run.time, THREE.MathUtils.smoothstep(halt, 0.4, 1));
      this.onRun(run.time, restarted);
    }
    (floor.uUnder.value as THREE.Vector2).copy(run ? run.under : ORIGIN);
    (floor.uCentre.value as THREE.Vector2).set(this.view.target[0], this.view.target[2]);

    const goal = this.goal;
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
    v.reach = settle(v.reach, goal.reach);
    floor.uShadow.value = v.shadow;
    floor.uReach.value = v.reach;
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
