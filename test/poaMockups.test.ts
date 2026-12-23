import { describe, expect, it } from 'vitest';
import { mockupsOf, mockupUrl } from '../src/poa/poaRoutes.js';
import { canDecide } from '../src/poa/poaRules.js';
import type { PublicUser } from '../src/users/usersRepo.js';

const person = (id: number, role: PublicUser['role']): PublicUser => ({
  id, username: `u${id}`, displayName: `U${id}`, role, personaId: null, superAdmin: false, mustChangePassword: false,
});

describe('UI mockups from the Visualization Agent', () => {
  it('keep only POA’s signed https mockup links', () => {
    const good = 'https://poa.example.com/v1/mockups/R-1/img1a0001?exp=14400&sig=ab12';
    expect(mockupUrl(good)).toBe(good);
    expect(mockupUrl('http://poa.example.com/v1/mockups/R-1/img1a0001?exp=1&sig=a')).toBe('');
    expect(mockupUrl('https://evil.example.com/steal?x=1')).toBe('');
    expect(mockupUrl('javascript:alert(1)')).toBe('');
    expect(mockupUrl('https://u:p@poa.example.com/v1/mockups/R-1/img1a0001')).toBe('');
  });

  it('pass the version, screen names and notes, and nothing else', () => {
    const ctx = mockupsOf({
      version: 2, notes: 'POA kept the portal colours', secret: 'x',
      images: [{ id: 'img1a0001', screen: 'Leave list', file: 'a.jpg', url: 'https://poa.example.com/v1/mockups/R-1/img1a0001?exp=1&sig=a', extra: 1 },
        { id: 'img1b0001', screen: 'Apply', file: 'b.jpg', url: 'ftp://nope' }],
    });
    expect(ctx).toEqual({
      version: 2, notes: 'FlightDeck kept the portal colours',
      images: [{ id: 'img1a0001', screen: 'Leave list', file: 'a.jpg', url: 'https://poa.example.com/v1/mockups/R-1/img1a0001?exp=1&sig=a' },
        { id: 'img1b0001', screen: 'Apply', file: 'b.jpg', url: '' }],
    });
  });

  it('are approved by the person who asked', () => {
    expect(canDecide(person(5, 'requester'), 'ui_review', 5)).toBe(true);
    expect(canDecide(person(6, 'tech_lead'), 'ui_review', 5)).toBe(false);
    expect(canDecide(person(6, 'tech_lead'), 'ui_failed', 5)).toBe(true);
    expect(canDecide(person(7, 'developer'), 'ui_failed', 5)).toBe(false);
  });
});
