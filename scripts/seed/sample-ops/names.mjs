// Fixed lists of invented names for the Sample Ops generator. Fictional only: people, places and streets are made up;
// phones sit in the 0000 range and emails on example.test, so nothing can reach a real person.

import { SAMPLE_OPS } from './ids.mjs';

export const PEOPLE = Object.freeze([
  'Asha Rao', 'Bala Iyer', 'Chitra Nair', 'Dev Shah', 'Esha Menon', 'Farid Khan', 'Gita Pillai', 'Hari Joshi',
  'Indu Verma', 'Jai Kulkarni', 'Kavya Reddy', 'Lalit Gupta', 'Meera Das', 'Naveen Bhat', 'Omkar Patil', 'Pooja Sethi',
]);

export const SITE_NAMES = Object.freeze([
  'Riverside Mall', 'Lakeview Towers', 'Orchard Clinic', 'Granite Works', 'Harbour Cold Store', 'Maple Court',
  'Sunrise School', 'Cedar Hospital', 'Pioneer Park Office', 'Bluebell Hotel', 'Foundry Lofts', 'Meadow Market',
]);

export const ASSET_KINDS = Object.freeze(['hvac', 'generator', 'lift']);

export const STREETS = Object.freeze(['Elm Street', 'Canal Road', 'Station Lane', 'Mill Avenue', 'Temple Row', 'Garden Walk']);

/** A fictional national number: `0000` and six digits taken from n (the same n always gives the same number). */
export const fakePhone = (n) => `0000${String(Math.abs(Math.trunc(n)) % 1_000_000).padStart(6, '0')}`;

/** `person<n>@sample-ops.example.test`. */
export const fakeEmail = (n) => `person${n}@${SAMPLE_OPS.emailDomain}`;
