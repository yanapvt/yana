import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  const values = new Map<string, unknown>();
  return {
    values,
    getJson: vi.fn(async (key: string) => values.get(key) ?? null),
    setJson: vi.fn(async (key: string, value: unknown) => { values.set(key, value); }),
    deleteKey: vi.fn(async (key: string) => { values.delete(key); }),
  };
});

vi.mock('./StateStore.js', () => ({ getStateStore: () => state }));

import { HotelIntakeService } from './HotelIntakeService.js';

describe('HotelIntakeService legacy compatibility boundary', () => {
  let service: HotelIntakeService;

  beforeEach(() => {
    service = new HotelIntakeService();
    state.values.clear();
    state.getJson.mockClear();
    state.setJson.mockClear();
    state.deleteKey.mockClear();
  });

  it.each([
    'I need a hotel in Galle for two guests',
    'Galle',
    '2026-06-12',
  ])('does not independently interpret or persist a traveller turn: %s', async (message) => {
    const result = await service.handleMessage(message, {
      whatsappNumber: 'whatsapp:+15550000001', profileName: 'Test Traveler', country: 'Sri Lanka',
    });

    expect(result).toEqual({ handled: false });
    expect(state.getJson).not.toHaveBeenCalled();
    expect(state.setJson).not.toHaveBeenCalled();
    expect(state.deleteKey).not.toHaveBeenCalled();
  });

  it('clears only the obsolete transient intake and profile copies', async () => {
    state.values.set('traveler:+15550000002:hotel-intake', { intent: 'search_hotels' });
    state.values.set('traveler:+15550000002:profile', { hotelPreferences: { location: 'Galle' } });

    await service.clear('whatsapp:+15550000002');

    expect(state.deleteKey).toHaveBeenCalledTimes(2);
    expect(state.deleteKey).toHaveBeenCalledWith('traveler:+15550000002:hotel-intake');
    expect(state.deleteKey).toHaveBeenCalledWith('traveler:+15550000002:profile');
    expect(state.values.size).toBe(0);
  });
});
