import { describe, expect, it, vi } from 'vitest';
import { RestaurantSearchFlowService } from './RestaurantSearchFlowService.js';

describe('RestaurantSearchFlowService discovery', () => {
  it('returns Google Places exploration suggestions with only a location', async () => {
    const browsingService = {
      isConfigured: vi.fn().mockReturnValue(true),
      searchRestaurants: vi.fn().mockResolvedValue({
        provider: 'google_places',
        results: [{ name: 'Galle Seafood House', rating: 4.5 }],
      }),
    };
    const service = new RestaurantSearchFlowService({ browsingService: browsingService as any });

    const result = await service.handleBrowseSearch(
      { location: 'Galle' },
      { correlationId: 'restaurant-discovery' }
    );

    expect(result.status).toBe('browse_results');
    expect(result.reply).toContain('Galle Seafood House');
    expect(result.reply).toContain('contact the restaurant directly');
    expect(result.reply).toContain('Google Places listing');
    expect(result.reply).toContain('Menus and availability are not verified');
    expect(result.reply).not.toContain('book 1');
    expect(browsingService.searchRestaurants).toHaveBeenCalledWith(
      { location: 'Galle' },
      { maxResults: 9 }
    );
  });

  it('reports missing Places configuration without promising an impossible retry', async () => {
    const browsingService = { isConfigured: vi.fn().mockReturnValue(false), searchRestaurants: vi.fn() };
    const service = new RestaurantSearchFlowService({ browsingService: browsingService as any });
    const result = await service.handleBrowseSearch({ location: 'Colombo' }, { correlationId: 'no-places-key' });
    expect(result.status).toBe('provider_not_connected');
    expect(result.reply).toContain('not connected in this YANA environment');
    expect(result.reply).not.toContain('search again in a moment');
    expect(browsingService.searchRestaurants).not.toHaveBeenCalled();
  });

  it('reports an empty provider result as no matches and retains real returned identity', async () => {
    const browsingService = { isConfigured: vi.fn().mockReturnValue(true),
      searchRestaurants: vi.fn().mockResolvedValue({ provider: 'google_places', results: [] }) };
    const service = new RestaurantSearchFlowService({ browsingService: browsingService as any });
    const empty = await service.handleBrowseSearch({ location: 'Colombo', additionalPreferences: 'hoppers' },
      { correlationId: 'places-empty' });
    expect(empty.status).toBe('no_results');
    expect(empty.reply).toContain("couldn't find restaurant matches");
    const browsingWithResult = { isConfigured: vi.fn().mockReturnValue(true),
      searchRestaurants: vi.fn().mockResolvedValue({ provider: 'google_places', results: [
        { id: 'place-real-123', name: 'Returned Restaurant', address: 'Colombo', googleMapsUri: 'https://maps.google.test/place-real-123' },
      ] }) };
    const serviceWithResult = new RestaurantSearchFlowService({ browsingService: browsingWithResult as any });
    const found = await serviceWithResult.handleBrowseSearch({ location: 'Colombo', additionalPreferences: 'hoppers' },
      { correlationId: 'places-identity' });
    expect(found.status).toBe('browse_results');
    expect(found.browseResponse?.results[0]).toMatchObject({ id: 'place-real-123', name: 'Returned Restaurant' });
    expect(found.reply).toContain('Returned Restaurant');
    expect(found.reply).toContain('https://maps.google.test/place-real-123');
    expect(found.reply).not.toContain('availability is confirmed');
  });
});
