import { describe, expect, it } from 'vitest';
import { HotelSearchSessionService } from './hotelSearchSessionService.js';
import { RestaurantSearchSessionService } from './restaurantSearchSessionService.js';
import { ExcursionSearchSessionService } from './excursionSearchSessionService.js';
import { LogisticsSearchSessionService } from './logisticsSearchSessionService.js';
import { ItinerarySessionService } from './itinerarySessionService.js';

const userId = 'whatsapp:mutation-boundary-test';
const transaction = {} as any;

describe('workflow session lifecycle mutation boundary', () => {
  it.each([
    ['hotel', new HotelSearchSessionService({} as any, {} as any), { location: 'Galle' }],
    ['restaurant', new RestaurantSearchSessionService({} as any, {} as any), { location: 'Galle' }],
    ['excursion', new ExcursionSearchSessionService({} as any, {} as any), { destination: 'Galle' }],
    ['logistics', new LogisticsSearchSessionService({} as any, {} as any), { destination: 'Galle' }],
    ['itinerary', new ItinerarySessionService({} as any, {} as any), { arrivalDate: '2026-12-01' }],
  ])('%s refuses direct and transaction lifecycle mutations without a CORE permit', async (_flow, service: any, criteria) => {
    await expect(service.pause(userId)).rejects.toThrow();
    await expect(service.resume(userId)).rejects.toThrow();
    await expect(service.pauseInTransaction(userId, 'workflow-1', 4, transaction)).rejects.toThrow();
    await expect(service.resumeInTransaction(userId, 'workflow-1', 4, transaction)).rejects.toThrow();
    await expect(service.createDraftInTransaction(userId, criteria, {}, transaction, null)).rejects.toThrow();
  });
});
