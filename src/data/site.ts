// Every number on the site comes from the repository that owns it, at the commit in public/<model>/model.json:
// the robot's docs/plan.md and spec/, hand1's stl/manifest.csv and bom/total.py, glove1's cad/parameters.py,
// and dog1's README key numbers.

export interface Design {
  /** The anchor, the model folder and the camera shot. */
  id: string;
  name: string;
  what: string;
  facts: { k: string; v: string }[];
}

export const designs: Design[] = [
  {
    id: 'tk1',
    name: 'tk1',
    what: 'A modular humanoid any AI model can drive.',
    facts: [
      { k: 'Height', v: '1.12 m' },
      { k: 'Mass', v: '21.8 kg' },
      { k: 'Actuators', v: '22 + 4 servos' },
    ],
  },
  {
    id: 'hand1',
    name: 'hand1',
    what: 'A tendon-driven hand and forearm.',
    facts: [
      { k: 'Joints', v: '18' },
      { k: 'Printed parts', v: '70' },
      { k: 'Parts', v: '$529' },
    ],
  },
  {
    id: 'glove1',
    name: 'glove1',
    what: 'A glove that drives hand1 joint by joint.',
    facts: [
      { k: 'Joints', v: '13' },
      { k: 'Fingertips', v: 'Bare' },
      { k: 'Lets go in', v: '120 ms' },
    ],
  },
  {
    id: 'dog1',
    name: 'dog1',
    what: 'A rope-driven quadruped.',
    facts: [
      { k: 'Joints', v: '12' },
      { k: 'Mass', v: '7.5 kg' },
      { k: 'Trot', v: '0.43 m/s' },
    ],
  },
];
