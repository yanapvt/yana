import { describe, expect, it, vi } from 'vitest';
import { ProfileService } from './ProfileService.js';
import type { ProfileRepository } from '../storage/profileRepository.js';
import type { ServiceRequestRepository } from '../storage/serviceRequestRepository.js';
import type { PoolClient } from 'pg';
import type { HotelRequestForm } from '../types/forms.js';

describe('ProfileService', () => {
  it('rejects a caller-owned transaction when the request repository cannot join it', () => {
    const create = vi.fn();
    const service = new ProfileService({} as ProfileRepository, { create } as unknown as ServiceRequestRepository);
    expect(() => service.saveServiceRequest('whatsapp:+94770000000', 'hotel', {} as HotelRequestForm,
      'request', {} as PoolClient)).toThrow();
    expect(create).not.toHaveBeenCalled();
  });
  it('finds the newest form across service types for ambiguous replies', async () => {
    const findByUserId = vi.fn().mockResolvedValue([
      { id: 'itinerary-old', type: 'itinerary', createdAt: new Date('2026-10-16T10:00:00Z') },
      { id: 'restaurant-new', type: 'restaurant', createdAt: new Date('2026-10-17T10:00:00Z') },
    ]);
    const service = new ProfileService(
      {} as ProfileRepository,
      { findByUserId } as unknown as ServiceRequestRepository
    );

    expect((await service.getLatestServiceRequestOverall('whatsapp:+94770000000'))?.id)
      .toBe('restaurant-new');
    expect(findByUserId).toHaveBeenCalledWith('whatsapp:+94770000000');
  });
});
