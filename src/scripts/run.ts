import * as THREE from 'three';
import { BG, INK, SIGNAL, place, type Range } from './ink';
import { HOLD, runRate } from './pace';

/** public/scene/scene.json: one run of the TK1 through its tools, recorded in simulation. */
export interface RunData {
  duration: number;
  fps: number;
  frames: number;
  links: string[];
  motion: Range;
  props: { name: string; shape: 'cylinder' | 'box'; size: number[]; motion: Range }[];
  fixed: { name: string; shape: 'cylinder' | 'box'; size: number[]; pose: number[] }[];
  looks: { t: number; points: Range; shade: Range }[];
  locates: { t: number; point: [number, number, number] }[];
}

/** Seconds of run time a look takes to sweep in, and to cool from signal to ink. */
const SWEEP = 1.4;
const COOL = 4;
/** Width of one depth point, in metres. */
const POINT = 0.007;

const cloudVertex = /* glsl */ `
  attribute float shade;
  uniform float uSize;
  varying float vShade;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    // The floor is most of what a look returns. It is drawn faint, so what stands on it shows.
    vShade = (0.28 + 0.72 * shade) * mix(0.3, 1.0, smoothstep(0.015, 0.06, position.z));
    gl_Position = projectionMatrix * mv;
    gl_PointSize = clamp(uSize / -mv.z, 1.0, 3.0);
  }
`;

const cloudFragment = /* glsl */ `
  uniform vec3 uInk;
  uniform vec3 uSignal;
  uniform float uFresh;
  uniform float uAlpha;
  varying float vShade;
  void main() {
    vec3 color = mix(uInk, uSignal, uFresh) * vShade;
    gl_FragColor = vec4(color, uAlpha);
    #include <colorspace_fragment>
  }
`;

interface Cloud {
  t: number;
  geometry: THREE.BufferGeometry;
  material: THREE.ShaderMaterial;
  count: number;
}

/** The recorded run: the robot's own motion, what its depth camera saw at each look, and the points it located. */
export class Run {
  readonly root = new THREE.Group();
  /** Where the camera should aim and how far back it should sit, in the stage's Y-up frame. */
  readonly target: [number, number, number];
  readonly distance: number;
  /** Where the robot stands now, on the floor, in the stage's frame. */
  readonly under = new THREE.Vector2();
  time = 0;
  private motion: Float32Array;
  private clouds: Cloud[] = [];
  private pins: { t: number; node: THREE.Object3D }[] = [];
  private props: { node: THREE.Object3D; motion: Float32Array }[] = [];
  private found: number;
  private trail: THREE.BufferGeometry;
  private base: number;
  private rate: number;

  constructor(
    private data: RunData,
    buffer: ArrayBuffer,
    private robot: (THREE.Object3D | undefined)[],
    /** Seconds into the run when the robot reaches the table. The reader scrolls it there; from here it plays. */
    readonly from: number,
  ) {
    this.root.rotation.x = -Math.PI / 2;
    this.root.visible = false;
    this.motion = new Float32Array(buffer, data.motion[0], data.motion[1]);
    this.rate = runRate(data.duration - from);
    this.base = data.links.indexOf('base');

    for (const look of data.looks) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(buffer, look.points[0], look.points[1]), 3));
      geometry.setAttribute('shade', new THREE.BufferAttribute(new Uint8Array(buffer, look.shade[0], look.shade[1]), 1, true));
      const material = new THREE.ShaderMaterial({
        vertexShader: cloudVertex,
        fragmentShader: cloudFragment,
        uniforms: {
          uSize: { value: 1 },
          uInk: { value: INK },
          uSignal: { value: SIGNAL },
          uFresh: { value: 0 },
          uAlpha: { value: 0 },
        },
        transparent: true,
        depthWrite: false,
      });
      const points = new THREE.Points(geometry, material);
      points.frustumCulled = false;
      this.root.add(points);
      this.clouds.push({ t: look.t, geometry, material, count: look.points[1] / 3 });
    }

    const ring = new THREE.BufferGeometry().setFromPoints(
      Array.from({ length: 33 }, (_, i) => {
        const a = (i / 32) * Math.PI * 2;
        return new THREE.Vector3(Math.cos(a) * 0.04, Math.sin(a) * 0.04, 0);
      }),
    );
    const stem = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 0, 0.24)]);
    const signal = new THREE.LineBasicMaterial({ color: SIGNAL });
    for (const locate of data.locates) {
      const node = new THREE.Group();
      node.position.fromArray(locate.point);
      node.add(new THREE.Line(ring, signal), new THREE.Line(stem, signal));
      node.visible = false;
      this.root.add(node);
      this.pins.push({ t: locate.t, node });
    }

    const hide = new THREE.MeshBasicMaterial({ color: BG, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    const edge = new THREE.LineBasicMaterial({ color: INK, transparent: true, opacity: 0.82 });
    for (const prop of data.props) {
      const solid = propGeometry(prop.shape, prop.size);
      const node = new THREE.Group();
      node.add(new THREE.Mesh(solid, hide), new THREE.LineSegments(new THREE.EdgesGeometry(solid, 30), edge));
      this.root.add(node);
      this.props.push({ node, motion: new Float32Array(buffer, prop.motion[0], prop.motion[1]) });
    }
    // What stands still hides the points behind it, and is itself seen only as points.
    const unseen = new THREE.MeshBasicMaterial({ color: BG });
    for (const thing of data.fixed) {
      const mesh = new THREE.Mesh(propGeometry(thing.shape, thing.size).scale(0.985, 0.985, 0.985), unseen);
      mesh.position.fromArray(thing.pose);
      mesh.quaternion.fromArray(thing.pose, 3);
      this.root.add(mesh);
    }
    // A moving thing is drawn once the robot has located something: until then it has only been seen.
    this.found = Math.min(...data.locates.map((l) => l.t), data.duration);

    // The path the base has walked, on the floor.
    const stride = data.links.length * 7;
    const path = new Float32Array(data.frames * 3);
    let low = [Infinity, Infinity];
    let high = [-Infinity, -Infinity];
    for (let f = 0; f < data.frames; f++) {
      const x = this.motion[f * stride + this.base * 7];
      const y = this.motion[f * stride + this.base * 7 + 1];
      path.set([x, y, 0.003], f * 3);
      low = [Math.min(low[0], x), Math.min(low[1], y)];
      high = [Math.max(high[0], x), Math.max(high[1], y)];
    }
    for (const { point } of data.locates) {
      low = [Math.min(low[0], point[0]), Math.min(low[1], point[1])];
      high = [Math.max(high[0], point[0]), Math.max(high[1], point[1])];
    }
    this.trail = new THREE.BufferGeometry();
    this.trail.setAttribute('position', new THREE.BufferAttribute(path, 3));
    this.root.add(new THREE.Line(this.trail, new THREE.LineBasicMaterial({ color: INK, transparent: true, opacity: 0.4 })));

    // Aim past the middle, toward where the run ends: that is where the robot does the work.
    const last = (data.frames - 1) * stride + this.base * 7;
    const cx = THREE.MathUtils.lerp((low[0] + high[0]) / 2, this.motion[last], 0.5);
    const cy = THREE.MathUtils.lerp((low[1] + high[1]) / 2, this.motion[last + 1], 0.5);
    this.target = [cx, 0.45, -cy];
    this.distance = Math.max(high[0] - low[0], high[1] - low[1]) * 0.75 + 2.5;
    this.seek(0);
  }

  get duration() {
    return this.data.duration;
  }

  /** Play on from the table. Returns true when it has just started over, which it does at the table. */
  advance(dt: number): boolean {
    this.time = Math.max(this.time, this.from) + dt * this.rate;
    const over = this.time > this.data.duration + HOLD * this.rate;
    if (over) this.time = this.from;
    this.seek(this.time);
    return over;
  }

  /** Size the depth points for the canvas: `scale` is pixels per metre at one metre from the camera. */
  setScale(scale: number) {
    for (const cloud of this.clouds) cloud.material.uniforms.uSize.value = POINT * scale;
  }

  seek(time: number) {
    const t = Math.min(time, this.data.duration);
    const frame = Math.min(t * this.data.fps, this.data.frames - 1);
    place(this.robot, this.motion, this.data.frames, frame, false);
    for (const prop of this.props) {
      place([prop.node], prop.motion, this.data.frames, frame, false);
      prop.node.visible = t >= this.found;
    }
    this.trail.setDrawRange(0, Math.floor(frame) + 1);
    const stride = this.data.links.length * 7;
    const at = Math.floor(frame) * stride + this.base * 7;
    this.under.set(this.motion[at], -this.motion[at + 1]);

    const latest = this.clouds.findLast((c) => c.t <= t);
    for (const cloud of this.clouds) {
      const age = t - cloud.t;
      cloud.geometry.setDrawRange(0, age < 0 ? 0 : Math.floor(cloud.count * Math.min(age / SWEEP, 1)));
      cloud.material.uniforms.uFresh.value = 1 - THREE.MathUtils.smoothstep(age, 0, COOL);
      cloud.material.uniforms.uAlpha.value = cloud === latest ? 0.9 : 0.3;
    }
    for (const pin of this.pins) pin.node.visible = pin.t <= t;
  }
}

/** A prop's solid in its own frame, Z up as the simulator has it. */
function propGeometry(shape: 'cylinder' | 'box', size: number[]): THREE.BufferGeometry {
  if (shape === 'cylinder') {
    const [radius, height] = size;
    return new THREE.CylinderGeometry(radius, radius, height, 28).rotateX(Math.PI / 2);
  }
  const [x, y, z] = size;
  return new THREE.BoxGeometry(x, y, z);
}
