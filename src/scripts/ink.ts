import * as THREE from 'three';

/** A slice of a binary file: where it starts, and how many numbers it holds. */
export type Range = [byteOffset: number, count: number];

export const INK = new THREE.Color('#edebe5');
export const SIGNAL = new THREE.Color('#ff5b2e');
export const BG = new THREE.Color('#0b0b0c');

const qa = new THREE.Quaternion();
const qb = new THREE.Quaternion();

/** Pose `nodes` from a clip laid out [frame][node][px py pz qx qy qz qw]. A looping clip wraps; a run stops at its end. */
export function place(
  nodes: (THREE.Object3D | undefined)[],
  motion: Float32Array,
  frames: number,
  frameFloat: number,
  loops: boolean,
) {
  const whole = Math.floor(frameFloat);
  const f0 = loops ? whole % frames : Math.min(whole, frames - 1);
  const f1 = loops ? (f0 + 1) % frames : Math.min(f0 + 1, frames - 1);
  const t = frameFloat - whole;
  const stride = nodes.length * 7;
  const m = motion;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (!node) continue;
    const a = f0 * stride + i * 7;
    const b = f1 * stride + i * 7;
    node.position.set(m[a] + (m[b] - m[a]) * t, m[a + 1] + (m[b + 1] - m[a + 1]) * t, m[a + 2] + (m[b + 2] - m[a + 2]) * t);
    qa.set(m[a + 3], m[a + 4], m[a + 5], m[a + 6]);
    qb.set(m[b + 3], m[b + 4], m[b + 5], m[b + 6]);
    node.quaternion.slerpQuaternions(qa, qb, t);
  }
}
