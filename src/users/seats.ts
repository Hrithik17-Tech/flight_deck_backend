/**
 * The accounts FlightDeck seeds: one per seat on the app's sign-in page, plus the super admin.
 * Usernames and seats must match the app's people (FlightDeck src/data/people.ts, playable seats).
 * Passwords are never here: `npm run credentials:generate` makes them into credentials.local.json.
 */

export const ROLES = [
  'requester', 'product_owner', 'developer', 'tech_lead', 'qa', 'manager',
  'head_of_tech', 'finance', 'admin', 'security', 'cloud', 'super_admin',
] as const;

export type Role = (typeof ROLES)[number];

export const SUPER_ADMIN: Role = 'super_admin';

export interface SeatAccount {
  username: string;
  displayName: string;
  role: Role;
  /** The FlightDeck seat this account sits in. Null for the super admin, who may sit in any seat. */
  personaId: string | null;
}

export const SEAT_ACCOUNTS: readonly SeatAccount[] = [
  { username: 'asha', displayName: 'Asha Menon', role: 'requester', personaId: 'asha' },
  { username: 'rohan', displayName: 'Rohan Mehta', role: 'product_owner', personaId: 'rohan' },
  { username: 'kabir', displayName: 'Kabir Rao', role: 'developer', personaId: 'kabir' },
  { username: 'farah', displayName: 'Farah Siddiqui', role: 'tech_lead', personaId: 'farah' },
  { username: 'ishita', displayName: 'Ishita Bose', role: 'qa', personaId: 'ishita' },
  { username: 'vikram', displayName: 'Vikram Nair', role: 'manager', personaId: 'vikram' },
  { username: 'rajiv', displayName: 'Rajiv Bansal', role: 'head_of_tech', personaId: 'rajiv' },
  { username: 'neha', displayName: 'Neha Joshi', role: 'finance', personaId: 'neha' },
  { username: 'sam', displayName: 'Sam D’Souza', role: 'admin', personaId: 'sam' },
  { username: 'imran', displayName: 'Imran Sheikh', role: 'security', personaId: 'imran' },
  { username: 'meera', displayName: 'Meera Pillai', role: 'cloud', personaId: 'meera' },
  { username: 'superadmin', displayName: 'Super admin', role: 'super_admin', personaId: null },
];

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}
