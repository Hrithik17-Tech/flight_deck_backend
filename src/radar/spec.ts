import spec from './radarAgents.json' with { type: 'json' };

/**
 * The Opportunity Radar's agents in TLE's Open WebUI. radarAgents.json is the one definition:
 * `npm run agents:sync` writes it into Open WebUI, and the API calls only these ids.
 * The app keeps a copy for its labels (FlightDeck src/data/radarAgents.json): change both together.
 */

export interface RadarAgentSpec {
  id: string;
  crewId: string;
  name: string;
  baseModel: string;
  temperature: number;
  description: string;
  job: string;
  /** Set for agents that check the team's project memory first: the fixed question it asks. */
  memoryQuestion?: string;
  /** Replaces the shared plain-text reply rule, eg the Card Builder's JSON. */
  reply?: string;
}

export const RADAR_RULES: string = spec.rules;

export const RADAR_AGENTS: readonly RadarAgentSpec[] = spec.agents;

export const RADAR_AGENT_IDS: readonly string[] = RADAR_AGENTS.map((a) => a.id);

/** Agent id → its fixed project memory question, for the agents that have one. */
export const MEMORY_QUESTIONS: Readonly<Record<string, string>> = Object.fromEntries(
  RADAR_AGENTS.flatMap((a) => (a.memoryQuestion ? [[a.id, a.memoryQuestion]] : [])),
);

export function isRadarAgent(id: string): boolean {
  return RADAR_AGENT_IDS.includes(id);
}
