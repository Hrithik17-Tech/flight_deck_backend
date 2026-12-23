import { describe, expect, it } from 'vitest';
import { say } from '../src/poa/poaRoutes.js';

describe('POA’s words on screen', () => {
  it('names POA FlightDeck, and leaves other words alone', () => {
    expect(say('POA is working on it (awaiting clarification).')).toBe('FlightDeck is working on it (awaiting clarification).');
    expect(say('Before planning, POA needs answers. POA’s plan follows.')).toBe('Before planning, FlightDeck needs answers. FlightDeck’s plan follows.');
    expect(say('POAs and SPOA stay; KPOA too')).toBe('POAs and SPOA stay; KPOA too');
  });
});
