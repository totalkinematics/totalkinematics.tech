// Every number on the site comes from the robot repository at the commit in public/tk1/tk1.json:
// docs/plan.md, docs/tkbench.md, spec/, tools/walk_eval.py and mcp_server/server.py.

export const specs = [
  { value: '1.04', unit: 'm', label: 'Height' },
  { value: '19.5', unit: 'kg', label: 'Mass' },
  { value: '22', unit: '', label: 'Actuators' },
  { value: '250', unit: 'Hz', label: 'Control loop' },
  { value: '222', unit: 'Wh', label: 'Battery' },
  { value: '0.5', unit: 'kg', label: 'Per hand' },
] as const;

export type Group = 'leg' | 'arm' | 'head' | 'torso';

export interface Chapter {
  id: string;
  group: Group;
  title: string;
  facts: { k: string; v: string }[];
  callouts: { link: string; label: string; at: [number, number, number] }[];
}

export const chapters: Chapter[] = [
  {
    id: 'legs',
    group: 'leg',
    title: 'Legs',
    facts: [
      { k: 'Hip roll, hip pitch, knee', v: 'RS03 · 60 N·m peak' },
      { k: 'Ankle pitch', v: 'RS06 · 36 N·m peak' },
      { k: 'Ankle roll', v: 'RS00 · 14 N·m peak' },
      { k: 'Hip yaw', v: 'RS02 · 17 N·m peak' },
    ],
    callouts: [
      { link: 'left_thigh', label: 'LL3 · Hip pitch · RS03', at: [0, 0, 0] },
      { link: 'left_shin', label: 'LL4 · Knee · RS03', at: [0, 0, 0] },
      { link: 'left_ankle', label: 'LL5 · Ankle pitch · RS06', at: [0, 0, 0] },
    ],
  },
  {
    id: 'arms',
    group: 'arm',
    title: 'Arms',
    facts: [
      { k: 'Shoulder pitch, roll', v: 'RS02 · 17 N·m peak' },
      { k: 'Elbow', v: 'RS00 · 14 N·m peak' },
      { k: 'Arm yaw, wrist roll', v: 'EL05 · 6 N·m peak' },
      { k: 'Gripper', v: 'SO-101 · STS3215 servo' },
    ],
    callouts: [
      { link: 'left_shoulder_pitch_link', label: 'LA2 · Shoulder roll · RS02', at: [0, 0, 0] },
      { link: 'left_forearm', label: 'LA4 · Elbow · RS00', at: [0, 0, 0] },
      { link: 'left_finger', label: 'Gripper · SO-101', at: [0, 0, 0] },
    ],
  },
  {
    id: 'head',
    group: 'head',
    title: 'Head',
    facts: [
      { k: 'Depth', v: 'RealSense D435i' },
      { k: 'Stereo', v: '2 × colour, 60 mm baseline' },
      { k: 'Neck', v: 'Pan ±69°, tilt 34°' },
      { k: 'Shell', v: 'MJF PA12' },
    ],
    callouts: [
      { link: 'head', label: 'Stereo pair · 60 mm', at: [0, 0, 0] },
      { link: 'neck', label: 'Neck · pan and tilt', at: [0, 0, 0] },
    ],
  },
  {
    id: 'torso',
    group: 'torso',
    title: 'Torso',
    facts: [
      { k: 'Compute', v: 'Intel N100 · Ubuntu 24.04' },
      { k: 'Power', v: '44.4 V nominal · 222 Wh' },
      { k: 'Buses', v: '4 × CAN to actuators, 1 to power' },
      { k: 'Stop', v: 'Hardware e-stop + RC failsafe' },
    ],
    callouts: [{ link: 'base', label: 'Power board · N100 · 12S', at: [0, 0, 0] }],
  },
];

export const tools = [
  { name: 'look', args: 'camera', does: 'A photo from either eye, the depth camera or a wrist' },
  { name: 'point_head', args: 'pan, tilt', does: 'Turn the head toward something' },
  { name: 'locate', args: 'u, v', does: 'A pixel of the depth photo to a position in metres' },
  { name: 'walk_to', args: 'forward, left, heading', does: 'Walk to a point, then face a heading' },
  { name: 'turn', args: 'degrees', does: 'Turn in place' },
  { name: 'pick', args: 'x, y, z, width', does: 'Grasp an object around its middle and lift it' },
  { name: 'place', args: 'x, y, z', does: 'Set the held object down' },
  { name: 'say / listen', args: 'text · seconds', does: 'Speak, and hear what was said' },
  { name: 'get_status', args: '', does: 'Battery, faults, tilt, the hottest joint' },
  { name: 'stop', args: '', does: 'Damp every actuator at once. Always available' },
] as const;

export type ConsoleLine =
  | { kind: 'user'; text: string }
  | { kind: 'think'; text: string }
  | { kind: 'call'; tool: string; args: string; result: string; ms: number };

export const session: ConsoleLine[] = [
  { kind: 'user', text: 'Bring me the red bottle on the table.' },
  { kind: 'call', tool: 'stand', args: '', result: 'Done: standing', ms: 1800 },
  { kind: 'call', tool: 'point_head', args: 'pan_degrees=18, tilt_degrees=22', result: 'Done: head at pan 18, tilt 22 degrees', ms: 400 },
  { kind: 'call', tool: 'look', args: 'camera="depth"', result: 'image/jpeg 640 × 480', ms: 120 },
  { kind: 'think', text: 'The red bottle is at (412, 233), left of the cup.' },
  { kind: 'call', tool: 'locate', args: 'u=412, v=233', result: 'Done: x 2.71 m ahead, y 0.86 m left, z 0.12 m above the hips', ms: 60 },
  { kind: 'call', tool: 'walk_to', args: 'forward=2.45, left=0.74, heading_degrees=18', result: 'Done: walked 2.56 m by dead reckoning', ms: 10200 },
  { kind: 'call', tool: 'look', args: 'camera="depth"', result: 'image/jpeg 640 × 480', ms: 120 },
  { kind: 'call', tool: 'locate', args: 'u=301, v=338', result: 'Done: x 0.26 m ahead, y 0.13 m left, z 0.09 m above the hips', ms: 60 },
  { kind: 'call', tool: 'pick', args: 'x=0.26, y=0.13, z=0.09, width=0.06', result: 'Done: holding it in the left hand', ms: 4100 },
  { kind: 'call', tool: 'turn', args: 'degrees=90', result: 'Done: walked 0.04 m by dead reckoning', ms: 2600 },
  { kind: 'call', tool: 'turn', args: 'degrees=90', result: 'Done: walked 0.03 m by dead reckoning', ms: 2600 },
  { kind: 'call', tool: 'walk_to', args: 'forward=2.6', result: 'Done: walked 2.61 m by dead reckoning', ms: 9900 },
  { kind: 'call', tool: 'say', args: 'text="Here you go."', result: 'Done: spoken', ms: 900 },
];

export const research = [
  { title: 'Learned grasping', body: 'Demonstrations recorded with LeRobot, then an ACT policy trained on them.' },
  { title: 'Sim to real', body: 'Bench measurements of actuator friction, inertia and delay, then a retrained walking policy.' },
  { title: 'Stereo depth', body: 'Depth from the colour pair once it is calibrated on the robot.' },
  { title: 'Lower modules', body: 'Legs and a desk stand under the same top module. The robot detects which one it has.' },
] as const;

