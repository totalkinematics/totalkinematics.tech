// Every number on the site comes from the repository that owns it, at the commit in public/<model>/model.json:
// the robot's docs/plan.md and spec/, hand1's stl/manifest.csv and bom/total.py, glove1's cad/parameters.py,
// and dog1's README key numbers.

export const specs = [
  { value: '1.12', unit: 'm', label: 'Height' },
  { value: '21.8', unit: 'kg', label: 'Mass' },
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

export interface Design {
  id: string;
  what: string;
  facts: { k: string; v: string }[];
}

/** What the lab is building beside the TK1. The id is the name, the model folder and the camera shot. */
export const designs: Design[] = [
  {
    id: 'hand1',
    what: 'A tendon-driven hand and forearm.',
    facts: [
      { k: 'Joints', v: '18' },
      { k: 'Printed parts', v: '69' },
      { k: 'Parts', v: '$444' },
    ],
  },
  {
    id: 'glove1',
    what: 'A glove that drives hand1 joint by joint.',
    facts: [
      { k: 'Joints', v: '13' },
      { k: 'Fingertips', v: 'Bare' },
      { k: 'Lets go in', v: '120 ms' },
    ],
  },
  {
    id: 'dog1',
    what: 'A rope-driven quadruped.',
    facts: [
      { k: 'Joints', v: '12' },
      { k: 'Mass', v: '7.5 kg' },
      { k: 'Trot', v: '0.43 m/s' },
    ],
  },
];
