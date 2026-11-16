// Every number on the site comes from the robot repository at the commit in public/tk1/tk1.json:
// docs/plan.md, docs/kinebench.md, spec/, tools/walk_eval.py and mcp_server/server.py.

export const specs = [
  { value: '1.04', unit: 'm', label: 'Height' },
  { value: '19.5', unit: 'kg', label: 'Mass' },
  { value: '22', unit: '', label: 'Actuators' },
  { value: '0.5', unit: 'kg', label: 'Per hand' },
] as const;

export type Group = 'leg' | 'arm' | 'head' | 'torso';

export interface Chapter {
  id: string;
  group: Group;
  title: string;
  facts: { k: string; v: string }[];
  callouts: { link: string; label: string }[];
}

export const chapters: Chapter[] = [
  {
    id: 'legs',
    group: 'leg',
    title: 'Legs',
    facts: [
      { k: 'Joints', v: 'Six per leg' },
      { k: 'Walking', v: 'Learned policy' },
    ],
    callouts: [
      { link: 'left_thigh', label: 'Hip' },
      { link: 'left_shin', label: 'Knee' },
      { link: 'left_ankle', label: 'Ankle' },
    ],
  },
  {
    id: 'arms',
    group: 'arm',
    title: 'Arms',
    facts: [
      { k: 'Joints', v: 'Five per arm' },
      { k: 'Hands', v: 'SO-101 grippers' },
    ],
    callouts: [
      { link: 'left_shoulder_pitch_link', label: 'Shoulder' },
      { link: 'left_forearm', label: 'Elbow' },
      { link: 'left_finger', label: 'Gripper' },
    ],
  },
  {
    id: 'head',
    group: 'head',
    title: 'Head',
    facts: [
      { k: 'Depth', v: 'RealSense D435i' },
      { k: 'Eyes', v: 'Colour stereo pair' },
    ],
    callouts: [
      { link: 'head', label: 'Eyes' },
      { link: 'neck', label: 'Neck' },
    ],
  },
  {
    id: 'torso',
    group: 'torso',
    title: 'Torso',
    facts: [
      { k: 'Compute', v: 'Intel N100' },
      { k: 'Stop', v: 'Hardware e-stop' },
    ],
    callouts: [{ link: 'base', label: 'Power and compute' }],
  },
];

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


