import { ROLES, SEAT_ACCOUNTS, SUPER_ADMIN, type Role } from '../users/seats.js';

/**
 * The FlightDeck screens the super admin can open or close per role and per person. They match the app's
 * SCREENS (flight_deck src/domain/screens.ts). The super admin's own screens (Radar, People, Users & Access)
 * are not here: nobody else can be given them.
 */
export const SCREEN_IDS = [
  'home', 'requests', 'approvals', 'architecture', 'crew', 'team', 'hangar', 'memory',
  'budgets', 'rules', 'controls', 'automations', 'audit', 'scoreboard', 'roadmap',
] as const;

export type ScreenId = (typeof SCREEN_IDS)[number];

export const isScreenId = (v: unknown): v is ScreenId => typeof v === 'string' && (SCREEN_IDS as readonly string[]).includes(v);

/** The roles the super admin can give: every role but super admin itself. */
export const GRANTABLE_ROLES = ROLES.filter((r) => r !== SUPER_ADMIN) as Exclude<Role, 'super_admin'>[];

export const isGrantableRole = (v: unknown): v is Exclude<Role, 'super_admin'> =>
  typeof v === 'string' && (GRANTABLE_ROLES as readonly string[]).includes(v);

/** Each role's seat in the app: someone given a role sits there, shown with their own name. */
export function seatForRole(role: Exclude<Role, 'super_admin'>): string {
  const seat = SEAT_ACCOUNTS.find((a) => a.role === role)?.personaId;
  if (!seat) throw new Error(`No seat for role ${role}`);
  return seat;
}
