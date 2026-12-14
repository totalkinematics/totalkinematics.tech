// The papers live in github.com/totalkinematics/papers. The reader and the links read its main branch, so a paper
// updated there is the paper this site shows; no copy of a PDF is kept here. Titles are each PDF's Title metadata (read 2026-12-13); the README's list is older.

export const papersRepo = 'https://github.com/totalkinematics/papers';

export interface Paper {
  n: number;
  title: string;
  /** The paper's folder in the papers repository; its PDF is main.pdf there. */
  path: string;
}

export interface Volume {
  id: string;
  name: string;
  papers: Paper[];
}

export const volumes: Volume[] = [
  {
    id: 'multi-agent',
    name: 'Multi-agent engineering',
    papers: [
      { n: 1, title: 'Strictly Blind Cross-Family Adversarial Councils', path: 'vol1-multi-agent/p01-blind-councils' },
      {
        n: 2,
        title: 'The Local Patch Divergence Trap: Longitudinal Forensics of Iterative Self-Patching vs. Architectural Reset',
        path: 'vol1-multi-agent/p02-patch-divergence-trap',
      },
      { n: 3, title: 'Two-Lane Workstation Scaling and Multi-Family PaperOrchestra', path: 'vol1-multi-agent/p03-two-lane-scaling-paperorchestra' },
    ],
  },
  {
    id: 'tk1',
    name: 'tk1 and KineBench',
    papers: [
      {
        n: 4,
        title: 'Total Kinematics: Verification-First Co-Design Across Four Open-Architecture Robots',
        path: 'vol2-tk1-humanoid/p04-total-kinematics-overview',
      },
      { n: 5, title: 'tk1 Mechanical Architecture and VDI 2230 Fastener Preload Verification', path: 'vol2-tk1-humanoid/p05-tk1-cad-vdi2230' },
      { n: 6, title: 'Power, Actuation, and Safety Supervision for the tk1 Humanoid', path: 'vol2-tk1-humanoid/p06-tk1-power-safety' },
      { n: 7, title: 'tk1 Simulation, System Identification, and Hardened PPO Locomotion', path: 'vol2-tk1-humanoid/p07-tk1-sim-sysid-ppo' },
      {
        n: 8,
        title: 'KineBench, Embodied Skills, MCP Control, and the Strict-Concurrency TK1Face iOS Companion',
        path: 'vol2-tk1-humanoid/p08-kinebench-skills-ios',
      },
    ],
  },
  {
    id: 'hand-glove-dog',
    name: 'hand1, glove1 and dog1',
    papers: [
      { n: 9, title: 'hand1: 18-DOF Printable Anthropomorphic Hand with Certified Outer Collision Hulls', path: 'vol3-hand-glove-dog/p09-hand1-cad-hulls' },
      {
        n: 10,
        title: 'hand1: Fail-Closed RP2040 C++17 Firmware, Bit-Exact Differential Replay, and an Automated 73-Page Build-Guide Pipeline',
        path: 'vol3-hand-glove-dog/p10-hand1-firmware-guide',
      },
      { n: 11, title: 'glove1 Ergonomic Exoskeleton CAD and 3D Pinch-Clearance Verification', path: 'vol3-hand-glove-dog/p11-glove1-cad-pinch' },
      {
        n: 12,
        title: 'glove1 OpenRB-150 (SAMD21) Firmware, Dual-Watchdog Current Control, and Torque-Bounded Cross-Repository Teleoperation',
        path: 'vol3-hand-glove-dog/p12-glove1-firmware-teleop',
      },
      { n: 13, title: 'dog1 Capstan-Drive Quadruped Mechanics and Custom Analytical/FEM Solvers', path: 'vol3-hand-glove-dog/p13-dog1-cad-fea' },
      {
        n: 14,
        title: 'dog1 Causal Embedded/Pi Control, WebSocket Safety Latches, and MuJoCo Locomotion',
        path: 'vol3-hand-glove-dog/p14-dog1-causal-control',
      },
    ],
  },
  {
    id: 'builds-web',
    name: 'Builds and the web',
    papers: [
      {
        n: 15,
        title: 'Hardware-Honest Automated Verification for 3D-Printable Robotics Builds',
        path: 'vol4-builds-web/p15-robotics-builds',
      },
      {
        n: 16,
        title: 'Zero-Drift Multi-Robot Web Distribution and Deterministic UI-Smell Auditing',
        path: 'vol4-builds-web/p16-zero-drift-web-portal',
      },
    ],
  },
];

export const pdfUrl = (p: Paper) => `${papersRepo}/blob/main/${p.path}/main.pdf`;
/** The PDF itself. raw.githubusercontent.com answers any origin (Access-Control-Allow-Origin: *), so the reader fetches it. */
export const rawUrl = (p: Paper) => `https://raw.githubusercontent.com/totalkinematics/papers/main/${p.path}/main.pdf`;
/** The paper's folder name, as p01-blind-councils. */
export const slug = (p: Paper) => p.path.slice(p.path.lastIndexOf('/') + 1);
export const readerUrl = (p: Paper) => `/research/${slug(p)}`;
/** Every paper in reading order, with its volume. */
export const papers = volumes.flatMap((volume, v) => volume.papers.map((paper) => ({ paper, volume, v })));
export const sourceUrl = (p: Paper) => `${papersRepo}/tree/main/${p.path}`;
export const pad = (n: number) => String(n).padStart(2, '0');
