import * as THREE from 'three';
import { BG, INK, SIGNAL, place, type Range } from './ink';
import { HOLD, runRate } from './pace';

/** public/scene/scene.json: one run of the tk1 through its tools, recorded in simulation. */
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
/** A point this far above the floor, in metres, is on something that stands on it. */
const STANDS = 0.02;
/** How hard what comes up is thrown: 0 would bring it to rest with no overshoot. */
const THROW = 1.2;
/** What comes up out of the floor is cut off at it. */
const FLOOR = [new THREE.Plane(new THREE.Vector3(0, 1, 0), 0)];

const cloudVertex = /* glsl */ `
  attribute float shade;
  uniform float uSize;
  uniform float uSunk;
  uniform float uUp;
  varying float vShade;
  varying float vShown;
  void main() {
    // A point on something that stands on the floor comes up with it. A point on the floor fades in where it lies.
    float stands = step(${STANDS}, position.z);
    float z = position.z - uSunk * stands;
    vec4 mv = modelViewMatrix * vec4(position.xy, z, 1.0);
    // The floor is most of what a look returns. It is drawn faint, so what stands on it shows.
    vShade = (0.28 + 0.72 * shade) * mix(0.3, 1.0, smoothstep(0.015, 0.06, position.z));
    vShown = mix(uUp, 1.0, stands);
    gl_Position = z < 0.0 ? vec4(2.0, 2.0, 2.0, 1.0) : projectionMatrix * mv;
    gl_PointSize = clamp(uSize / -mv.z, 1.0, 3.0);
  }
`;

const cloudFragment = /* glsl */ `
  uniform vec3 uInk;
  uniform vec3 uSignal;
  uniform float uFresh;
  uniform float uAlpha;
  varying float vShade;
  varying float vShown;
  void main() {
    vec3 color = mix(uInk, uSignal, uFresh) * vShade;
    gl_FragColor = vec4(color, uAlpha * vShown);
    #include <colorspace_fragment>
  }
`;

interface Cloud {
  t: number;
  geometry: THREE.BufferGeometry;
  material: THREE.ShaderMaterial;
  count: number;
}

/** The recorded run: the robot's own motion, what its depth camera saw at each look, and the points it located.
 * Everything is placed from where the robot stands at the table, which is where the walking robot stands on the
 * stage, so the table can come to the robot. */
export class Run {
  readonly root = new THREE.Group();
  /** The run's own frame, moved so the robot at the table is at the stage's middle. */
  private world = new THREE.Group();
  /** What comes up out of the floor: the table, what is on it, and the pins. */
  private riser = new THREE.Group();
  /** How tall the tallest of it is, in metres. */
  private height: number;
  /** The edges of what stands still, and where it meets the floor. They show only while it comes up. */
  private outline = new THREE.LineBasicMaterial({ color: INK, transparent: true, opacity: 0, clippingPlanes: FLOOR });
  private path = new THREE.LineBasicMaterial({ color: INK, transparent: true, opacity: 0.4 });
  /** Where the camera should aim, in the stage's Y-up frame: between the robot at the table and what stands on it. */
  readonly target: [number, number, number];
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
    /** Seconds into the run when the robot reaches the table. The run plays from here, and starts over here. */
    readonly from: number,
  ) {
    this.root.rotation.x = -Math.PI / 2;
    this.root.visible = false;
    this.motion = new Float32Array(buffer, data.motion[0], data.motion[1]);
    this.rate = runRate(data.duration - from);
    this.base = data.links.indexOf('base');
    if (this.base < 0) throw new Error('scene.json is missing required "base" link');
    const stride = data.links.length * 7;
    const table = Math.min(Math.round(from * data.fps), data.frames - 1) * stride + this.base * 7;
    const [x, y] = [this.motion[table], this.motion[table + 1]];
    this.world.position.set(-x, -y, 0);
    this.world.add(this.riser);
    this.root.add(this.world);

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
          uSunk: { value: 0 },
          uUp: { value: 1 },
        },
        transparent: true,
        depthWrite: false,
      });
      const points = new THREE.Points(geometry, material);
      points.frustumCulled = false;
      this.world.add(points);
      this.clouds.push({ t: look.t, geometry, material, count: look.points[1] / 3 });
    }

    const ring = new THREE.BufferGeometry().setFromPoints(
      Array.from({ length: 33 }, (_, i) => {
        const a = (i / 32) * Math.PI * 2;
        return new THREE.Vector3(Math.cos(a) * 0.04, Math.sin(a) * 0.04, 0);
      }),
    );
    const stem = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 0, 0.24)]);
    const signal = new THREE.LineBasicMaterial({ color: SIGNAL, clippingPlanes: FLOOR });
    for (const locate of data.locates) {
      const node = new THREE.Group();
      node.position.fromArray(locate.point);
      node.add(new THREE.Line(ring, signal), new THREE.Line(stem, signal));
      node.visible = false;
      this.riser.add(node);
      this.pins.push({ t: locate.t, node });
    }

    const hide = new THREE.MeshBasicMaterial({
      color: BG,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
      clippingPlanes: FLOOR,
    });
    const edge = new THREE.LineBasicMaterial({ color: INK, transparent: true, opacity: 0.82, clippingPlanes: FLOOR });
    for (const prop of data.props) {
      const solid = propGeometry(prop.shape, prop.size);
      const node = new THREE.Group();
      node.add(new THREE.Mesh(solid, hide), new THREE.LineSegments(new THREE.EdgesGeometry(solid, 30), edge));
      this.riser.add(node);
      this.props.push({ node, motion: new Float32Array(buffer, prop.motion[0], prop.motion[1]) });
    }
    // What stands still hides the points behind it, and is itself seen only as points. Its edges show while it
    // comes up, with the mark it leaves where it comes through the floor.
    const unseen = new THREE.MeshBasicMaterial({ color: BG, clippingPlanes: FLOOR });
    for (const thing of data.fixed) {
      const solid = propGeometry(thing.shape, thing.size);
      const node = new THREE.Group();
      node.position.fromArray(thing.pose);
      node.quaternion.fromArray(thing.pose, 3);
      node.add(new THREE.Mesh(solid.clone().scale(0.985, 0.985, 0.985), unseen), new THREE.LineSegments(new THREE.EdgesGeometry(solid, 30), this.outline));
      this.riser.add(node);
      const height = thing.size[thing.shape === 'cylinder' ? 1 : 2];
      if (thing.pose[2] - height / 2 > STANDS) continue;
      const mark = new THREE.LineSegments(new THREE.EdgesGeometry(solid.clone().scale(1, 1, 0), 30), this.outline);
      mark.position.set(thing.pose[0], thing.pose[1], 0.003);
      mark.quaternion.copy(node.quaternion);
      this.world.add(mark);
    }
    const tops = [...data.locates.map((l) => l.point[2] + 0.24), ...data.fixed.map((f) => f.pose[2] + Math.max(0, ...f.size))];
    this.height = Math.max(0, ...tops) + 0.05;
    // A moving thing is drawn once the robot has located something: until then it has only been seen.
    this.found = Math.min(...data.locates.map((l) => l.t), data.duration);

    // The path the base has walked, on the floor.
    const path = new Float32Array(data.frames * 3);
    for (let f = 0; f < data.frames; f++) {
      const at = f * stride + this.base * 7;
      path.set([this.motion[at], this.motion[at + 1], 0.003], f * 3);
    }
    this.trail = new THREE.BufferGeometry();
    this.trail.setAttribute('position', new THREE.BufferAttribute(path, 3));
    this.world.add(new THREE.Line(this.trail, this.path));

    // The work happens between where the robot stands at the table and the things it locates and the table holds.
    const last = (data.frames - 1) * stride + this.base * 7;
    const spots = [[this.motion[last], this.motion[last + 1]], ...data.locates.map((l) => l.point), ...data.fixed.map((f) => f.pose)];
    const middle = (axis: number) => (Math.min(...spots.map((s) => s[axis])) + Math.max(...spots.map((s) => s[axis]))) / 2;
    this.target = [middle(0) - x, 0.45, -(middle(1) - y)];
    // The robot's links are the stage's own, outside this frame: its motion moves to the table instead.
    for (let i = 0; i < this.motion.length; i += 7) {
      this.motion[i] -= x;
      this.motion[i + 1] -= y;
    }
    this.seek(from);
  }

  get duration() {
    return this.data.duration;
  }

  /** Move the clock on from the table. Returns true when it has just started over, which it does at the table. */
  advance(dt: number): boolean {
    this.time = Math.max(this.time, this.from) + dt * this.rate;
    const over = this.time > this.data.duration + HOLD * this.rate;
    if (over) this.time = this.from;
    return over;
  }

  /** Size the depth points for the canvas: `scale` is pixels per metre at one metre from the camera. */
  setScale(scale: number) {
    for (const cloud of this.clouds) cloud.material.uniforms.uSize.value = POINT * scale;
  }

  /** Bring the table and what is on it up out of the floor: at 0 they are under it, at 1 they stand. They are
   * thrown up: past where they stand by a twentieth of their height, then down onto the floor. */
  rise(to: number) {
    const share = THREE.MathUtils.clamp(to, 0, 1);
    const sunk = this.height * (THROW + 1) * (1 - share) ** 3 - this.height * THROW * (1 - share) ** 2;
    this.riser.position.z = -sunk;
    this.riser.visible = share > 0;
    for (const cloud of this.clouds) {
      cloud.material.uniforms.uSunk.value = sunk;
      cloud.material.uniforms.uUp.value = share;
    }
    this.path.opacity = 0.4 * share;
    this.outline.opacity = share > 0 ? 0.82 * (1 - THREE.MathUtils.smoothstep(share, 0.4, 1)) : 0;
  }

  /** Show the run at a time. A `stand` under 1 leaves the robot that share of the way short of the run's pose,
   * from the pose it has. */
  seek(time: number, stand = 1) {
    const t = Math.min(time, this.data.duration);
    const frame = Math.min(t * this.data.fps, this.data.frames - 1);
    place(this.robot, this.motion, this.data.frames, frame, false, stand);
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

  dispose() {
    const geometries = new Set<THREE.BufferGeometry>([this.trail]);
    const materials = new Set<THREE.Material>([this.outline, this.path]);
    this.root.traverse((obj) => {
      if ('geometry' in obj && obj.geometry instanceof THREE.BufferGeometry) geometries.add(obj.geometry);
      if ('material' in obj && obj.material instanceof THREE.Material) materials.add(obj.material);
    });
    for (const g of geometries) g.dispose();
    for (const m of materials) m.dispose();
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
