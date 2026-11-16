import * as THREE from 'three';

type Range = [byteOffset: number, count: number];

interface Manifest {
  meshes: { position: Range; index: Range; lines: Range }[];
  links: { name: string; group: Group; mesh: number | null; instances: { mesh: number; matrix: number[] }[] }[];
}

interface Walk {
  fps: number;
  frames: number;
  speed: number;
  gaitPeriod: number;
  links: string[];
  joints: { name: string; code: string; actuator: string; peak: number; rated: number; stall: number }[];
  motion: Range;
  jointData: Range;
  stand: Range;
}

export type Group = 'leg' | 'arm' | 'head' | 'torso';

export interface Shot {
  target: [number, number, number];
  distance: number;
  azimuth: number;
  elevation: number;
  fov: number;
  shift: number;
}

export interface Callout {
  link: string;
  el: HTMLElement;
}

export interface Telemetry {
  phase: number;
  joints: Walk['joints'];
  values: Float32Array;
}

const INK = new THREE.Color('#edebe5');
const SIGNAL = new THREE.Color('#ff5b2e');
const BG = new THREE.Color('#0b0b0c');

export const SHOTS: Record<string, Shot> = {
  hero: { target: [0, 0.54, 0], distance: 3.1, azimuth: 38, elevation: 7, fov: 30, shift: 0.17 },
  legs: { target: [0, 0.36, -0.02], distance: 2.0, azimuth: 70, elevation: 5, fov: 30, shift: 0.2 },
  arms: { target: [0, 0.74, -0.06], distance: 1.6, azimuth: 30, elevation: 14, fov: 30, shift: 0.2 },
  head: { target: [0, 0.96, 0], distance: 0.95, azimuth: 30, elevation: 6, fov: 30, shift: 0.2 },
  torso: { target: [0, 0.72, 0], distance: 1.75, azimuth: 148, elevation: 12, fov: 30, shift: 0.2 },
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
  uniform vec3 uInk;
  uniform vec3 uBg;
  varying vec3 vWorld;
  float grid(vec2 p, float step, float width) {
    vec2 g = abs(fract(p / step - 0.5) - 0.5) / fwidth(p / step);
    return 1.0 - min(min(g.x, g.y) / width, 1.0);
  }
  void main() {
    vec2 p = vec2(vWorld.x + uOffset, vWorld.z);
    float r = length(vWorld.xz);
    float fade = smoothstep(3.0, 0.3, r);
    float minor = grid(p, 0.1, 1.0) * 0.012;
    float major = grid(p, 0.5, 1.2) * 0.03;
    float shadow = smoothstep(0.42, 0.0, length(vWorld.xz * vec2(1.0, 1.35))) * 0.5;
    vec3 color = uBg + uInk * (minor + major) * fade;
    color = mix(color, uBg * 0.5, shadow);
    gl_FragColor = vec4(color, 1.0);
    #include <colorspace_fragment>
  }
`;

interface Link {
  node: THREE.Object3D;
  group: Group;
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
  return out.buffer;
}

const damp = (current: number, target: number, lambda: number, dt: number) =>
  THREE.MathUtils.lerp(current, target, 1 - Math.exp(-lambda * dt));

export class Stage {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(30, 1, 0.05, 50);
  private robot = new THREE.Group();
  private links = new Map<string, Link>();
  private plotted: THREE.BufferGeometry[] = [];
  private plot = 0;
  private order: Link[] = [];
  private floor!: THREE.ShaderMaterial;
  private walk!: Walk;
  private motion!: Float32Array;
  private jointData!: Float32Array;
  private telemetryValues!: Float32Array;
  private time = 0;
  private last = 0;
  private running = false;
  private visible = true;
  private shot: Shot = { ...SHOTS.hero };
  private view: Shot = { ...SHOTS.hero };
  private pointer = new THREE.Vector2();
  private pointerDamped = new THREE.Vector2();
  private drag = { active: false, x: 0, azimuth: 0, held: 0 };
  private highlight: Group | null = null;
  private focus: Set<string> | null = null;
  private callouts: Callout[] = [];
  private width = 1;
  private height = 1;
  private tmpA = new THREE.Quaternion();
  private tmpB = new THREE.Quaternion();
  private tmpV = new THREE.Vector3();
  onTelemetry: ((t: Telemetry) => void) | null = null;
  reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  constructor(private canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance' });
    this.renderer.setClearColor(BG, 1);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.robot.rotation.x = -Math.PI / 2;
    this.scene.add(this.robot);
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

  async load(base: string, onProgress: (share: number) => void) {
    const [manifest, walk] = await Promise.all([
      fetch(`${base}/tk1.json`).then((r) => r.json() as Promise<Manifest>),
      fetch(`${base}/walk.json`).then((r) => r.json() as Promise<Walk>),
    ]);
    let geometryShare = 0;
    let motionShare = 0;
    const report = () => onProgress(geometryShare * 0.93 + motionShare * 0.07);
    const [geometry, motion] = await Promise.all([
      fetchBuffer(`${base}/tk1.bin`, (s) => ((geometryShare = s), report())),
      fetchBuffer(`${base}/walk.bin`, (s) => ((motionShare = s), report())),
    ]);
    this.build(manifest, geometry);
    this.walk = walk;
    this.motion = new Float32Array(motion, walk.motion[0], walk.motion[1]);
    this.jointData = new Float32Array(motion, walk.jointData[0], walk.jointData[1]);
    this.telemetryValues = new Float32Array(walk.joints.length * 2);
    this.order = walk.links.map((name) => this.links.get(name)!);
    this.pose(0);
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
      const faces = new THREE.ShaderMaterial({
        vertexShader: faceVertex,
        fragmentShader: faceFragment,
        uniforms: { uBg: { value: BG }, uInk: { value: INK }, uSignal: { value: SIGNAL }, uLit: { value: 0 } },
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
      });
      const lines = new THREE.LineBasicMaterial({ color: INK.clone(), transparent: true, opacity: 0.82 });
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
      this.robot.add(node);
      this.links.set(link.name, { node, group: link.group, lines, faces, lit: 0 });
    }
  }

  private addFloor() {
    this.floor = new THREE.ShaderMaterial({
      vertexShader: floorVertex,
      fragmentShader: floorFragment,
      uniforms: { uOffset: { value: 0 }, uInk: { value: INK }, uBg: { value: BG } },
      depthWrite: false,
    });
    const plane = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), this.floor);
    plane.rotation.x = -Math.PI / 2;
    plane.renderOrder = -1;
    this.scene.add(plane);
  }

  private pose(frameFloat: number) {
    const { frames, links } = this.walk;
    const f0 = Math.floor(frameFloat) % frames;
    const f1 = (f0 + 1) % frames;
    const t = frameFloat - Math.floor(frameFloat);
    const stride = links.length * 7;
    for (let i = 0; i < links.length; i++) {
      const a = f0 * stride + i * 7;
      const b = f1 * stride + i * 7;
      const m = this.motion;
      const node = this.order[i].node;
      node.position.set(
        m[a] + (m[b] - m[a]) * t,
        m[a + 1] + (m[b + 1] - m[a + 1]) * t,
        m[a + 2] + (m[b + 2] - m[a + 2]) * t,
      );
      this.tmpA.set(m[a + 3], m[a + 4], m[a + 5], m[a + 6]);
      this.tmpB.set(m[b + 3], m[b + 4], m[b + 5], m[b + 6]);
      node.quaternion.slerpQuaternions(this.tmpA, this.tmpB, t);
    }
    const n = this.walk.joints.length * 2;
    for (let j = 0; j < n; j++) {
      const a = this.jointData[f0 * n + j];
      const b = this.jointData[f1 * n + j];
      this.telemetryValues[j] = a + (b - a) * t;
    }
  }

  setShot(name: string) {
    const shot = SHOTS[name];
    if (shot) this.shot = { ...shot };
  }

  setHighlight(group: Group | null) {
    this.highlight = group;
  }

  setFocus(links: string[] | null) {
    this.focus = links && links.length ? new Set(links) : null;
  }

  setCallouts(callouts: Callout[]) {
    this.callouts = callouts;
  }

  setVisible(visible: boolean) {
    this.visible = visible;
    if (visible && !this.running && this.walk) this.start();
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

  private resize() {
    this.width = window.innerWidth;
    this.height = window.innerHeight;
    this.renderer.setSize(this.width, this.height, false);
    this.camera.aspect = this.width / this.height;
    this.applyShift();
  }

  private applyShift() {
    const narrow = this.width < 900;
    const shift = narrow ? 0 : this.view.shift;
    this.camera.setViewOffset(this.width, this.height, -shift * this.width, 0, this.width, this.height);
    this.camera.updateProjectionMatrix();
  }

  private drawPlot(dt: number) {
    if (this.plot >= 1) return;
    this.plot = this.reducedMotion ? 1 : Math.min(this.plot + dt / 2.8, 1);
    const eased = 1 - Math.pow(1 - this.plot, 3);
    for (const geometry of this.plotted) {
      const total = geometry.getAttribute('position').count;
      const shown = this.plot >= 1 ? total : Math.floor((total * eased) / 2) * 2;
      geometry.setDrawRange(0, shown);
    }
  }

  private tick(dt: number) {
    this.drawPlot(dt);
    const speed = this.reducedMotion ? 0 : 1;
    this.time += dt * speed;
    if (this.walk) {
      const frame = (this.time * this.walk.fps) % this.walk.frames;
      this.pose(frame);
      this.floor.uniforms.uOffset.value = (this.time * this.walk.speed) % 10;
      this.onTelemetry?.({
        phase: ((this.time % this.walk.gaitPeriod) / this.walk.gaitPeriod),
        joints: this.walk.joints,
        values: this.telemetryValues,
      });
    }

    const narrow = this.width < 900;
    const goal = this.shot;
    const v = this.view;
    const k = 2.4;
    v.target = [
      damp(v.target[0], goal.target[0], k, dt),
      damp(v.target[1], goal.target[1] - (narrow ? 0.16 : 0), k, dt),
      damp(v.target[2], goal.target[2], k, dt),
    ];
    v.distance = damp(v.distance, goal.distance * (narrow ? 1.35 : 1), k, dt);
    v.azimuth = damp(v.azimuth, goal.azimuth, k, dt);
    v.elevation = damp(v.elevation, goal.elevation, k, dt);
    v.fov = damp(v.fov, goal.fov, k, dt);
    v.shift = damp(v.shift, goal.shift, k, dt);
    if (!this.drag.active) this.drag.azimuth = damp(this.drag.azimuth, 0, 0.6, dt);
    this.pointerDamped.x = damp(this.pointerDamped.x, this.pointer.x, 3, dt);
    this.pointerDamped.y = damp(this.pointerDamped.y, this.pointer.y, 3, dt);

    const azimuth = THREE.MathUtils.degToRad(v.azimuth + this.drag.azimuth + this.pointerDamped.x * 4);
    const elevation = THREE.MathUtils.degToRad(v.elevation - this.pointerDamped.y * 2.5);
    const [tx, ty, tz] = v.target;
    this.camera.position.set(
      tx + v.distance * Math.cos(elevation) * Math.cos(azimuth),
      ty + v.distance * Math.sin(elevation),
      tz - v.distance * Math.cos(elevation) * Math.sin(azimuth),
    );
    this.camera.lookAt(tx, ty, tz);
    this.camera.fov = v.fov;
    this.applyShift();

    for (const [name, link] of this.links) {
      const lit = this.focus
        ? this.focus.has(name) ? 1 : -1
        : this.highlight === null ? 0 : link.group === this.highlight ? 1 : -1;
      link.lit = damp(link.lit, lit, 5, dt);
      const on = Math.max(link.lit, 0);
      const off = Math.max(-link.lit, 0);
      link.lines.color.copy(INK).lerp(SIGNAL, on);
      link.lines.opacity = 0.82 + on * 0.18 - off * 0.62;
      link.faces.uniforms.uLit.value = on;
    }

    this.renderer.render(this.scene, this.camera);
    this.placeCallouts();
  }

  private placeCallouts() {
    for (const { link, el } of this.callouts) {
      const node = this.links.get(link)?.node;
      if (!node) continue;
      node.getWorldPosition(this.tmpV);
      this.tmpV.project(this.camera);
      const x = (this.tmpV.x * 0.5 + 0.5) * this.width;
      const y = (-this.tmpV.y * 0.5 + 0.5) * this.height;
      el.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
    }
  }
}
