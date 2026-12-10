// Pump.fun 6h paper sprint entry: survivor-pullback pyramid.
// Probe small on a proven pullback, add only on proof, bank on a trailing stop and ride a
// near-completion curve to its graduation close. Deterministic: no clock, no randomness.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS, type Params } from './strategy.ts';

const TUNED: Partial<Params> = {
  mode: 'pullback',
  minAgeSlots: 118,
  windowSlots: 74,
  minBuys: 5,
  minBuyers: 6,
  minNetSol: 0.04,
  minRqSol: 2,
  maxRqSol: 82,
  minPriceUp: 0.22,
  maxPriceUp: 1.3,
  pullbackMin: 0.13,
  pullbackMax: 0.66,
  accel: -1.9,
  initialSol: 0.1,
  addSol: 1,
  stakeSol: 9,
  addStep: 0.13,
  stopLoss: 0.49,
  trail: 0.35,
  trailArm: 0.08,
  fadeNetSol: 1e9,
  rideRqSol: 45,
  maxHold: 1000,
  cooldown: 0,
  maxEntries: 3,
  maxExposureSol: 9,
  maxMain: 4,
  targetCoins: 0,
  targetFills: 0,
  heatScale: 10,
  heatFloor: 0.3,
  heatMin: 0.1,
};

await runBot(createStrategy({ ...DEFAULT_PARAMS, ...TUNED }));
