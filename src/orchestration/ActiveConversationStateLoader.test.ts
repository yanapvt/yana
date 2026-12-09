import { describe, expect, it } from 'vitest';
import { ActiveConversationStateLoader } from './ActiveConversationStateLoader.js';

describe('ActiveConversationStateLoader', () => {
  it('waits for all authoritative reads to settle before surfacing a failure', async () => {
    let unrelatedReadFinished = false;
    const loader = new ActiveConversationStateLoader({
      loadHotel: async () => { throw new Error('authoritative read failed'); },
      loadRestaurant: async () => {
        await new Promise(resolve => setTimeout(resolve, 5));
        unrelatedReadFinished = true;
        return null;
      },
      loadExcursion: async () => null,
      loadLogistics: async () => null,
      loadItinerary: async () => null,
    });

    await expect(loader.loadWithPaused('whatsapp:test')).rejects.toThrow('authoritative read failed');
    expect(unrelatedReadFinished).toBe(true);
  });
});
