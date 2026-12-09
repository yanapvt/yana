import { afterEach, describe, expect, it, vi } from 'vitest';
import { GooglePlacesHotelBrowsingService } from './GooglePlacesHotelBrowsingService.js';

describe('GooglePlacesHotelBrowsingService', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('searches Google Places for top lodging browse results', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        places: [
          {
            id: 'google-place-1',
            displayName: { text: 'Colombo Court Hotel' },
            formattedAddress: 'Colombo 03, Sri Lanka',
            rating: 4.3,
            userRatingCount: 800,
            priceLevel: 'PRICE_LEVEL_EXPENSIVE',
            googleMapsUri: 'https://maps.google.com/?cid=1',
            websiteUri: 'https://www.instagram.com/colombocourthotel/',
            photos: [{ name: 'places/place-1/photos/photo-1' }],
          },
        ],
      }),
    } as Response);

    const service = new GooglePlacesHotelBrowsingService({
      apiKey: 'test-google-key',
    });

    const response = await service.searchHotels({
      location: 'Colombo 03',
      guests: 2,
      budgetPerNight: {
        amount: 50,
        currency: 'USD',
      },
    });

    expect(fetchMock).toHaveBeenCalledWith(
      'https://places.googleapis.com/v1/places:searchText',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'X-Goog-Api-Key': 'test-google-key',
        }),
      })
    );
    expect(JSON.parse((fetchMock.mock.calls[0]?.[1] as RequestInit).body as string)).toMatchObject({
      textQuery: 'hotels in Colombo 03 under USD 50 per night for 2 guests',
      includedType: 'lodging',
      maxResultCount: 9,
    });
    expect(response.results[0]).toMatchObject({
      id: 'google-place-1',
      googlePlaceId: 'google-place-1',
      name: 'Colombo Court Hotel',
      googleMapsUri: 'https://maps.google.com/?cid=1',
      socialLinks: [{ platform: 'instagram', url: 'https://www.instagram.com/colombocourthotel/' }],
      priceRange: '$$$',
      thumbnailUrl:
        'http://localhost:3000/media/google-place-photo?name=places%2Fplace-1%2Fphotos%2Fphoto-1',
    });
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit).headers).toMatchObject({
      'X-Goog-FieldMask': expect.stringContaining('places.websiteUri'),
    });
  });

  it('does not call Google Places when hotel discovery is disabled', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const service = new GooglePlacesHotelBrowsingService({
      apiKey: 'test-google-key',
      enabled: false,
    });

    expect(service.isConfigured()).toBe(false);
    await expect(service.searchHotels({ location: 'Colombo' })).resolves.toEqual({
      provider: 'google_places',
      results: [],
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps hotel candidates inside the requested locality', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ places: [
        { id: 'bali', displayName: { text: 'Lakeview Hotel & Restaurant' },
          formattedAddress: 'Jl. Raya Penelokan, Kedisan, Bali 80652, Indonesia' },
        { id: 'negombo', displayName: { text: 'Lake View Resort' },
          formattedAddress: 'No 225/1, Negombo, Sri Lanka' },
        { id: 'akuressa', displayName: { text: 'The Lake Hotel and Resort' },
          formattedAddress: 'Akuressa - Kamburupitiya Rd, Lenabatuwa, Sri Lanka' },
        { id: 'colombo', displayName: { text: 'Colombo Lake Hotel' },
          formattedAddress: 'Lotus Road, Colombo 00100, Sri Lanka' },
      ] }),
    } as Response);

    const service = new GooglePlacesHotelBrowsingService({ apiKey: 'test-google-key' });
    const response = await service.searchHotels({ location: 'Colombo' });

    expect(response.results.map((result) => result.id)).toEqual(['colombo']);
    expect(response.locationMismatch).toBe(false);
  });

  it('returns no unrelated candidates when the requested location cannot be verified', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ places: [
        { id: 'bali', displayName: { text: 'Lakeview Hotel' },
          formattedAddress: 'Kedisan, Bali, Indonesia' },
        { id: 'negombo', displayName: { text: 'Lake View Resort' },
          formattedAddress: 'Negombo, Sri Lanka' },
      ] }),
    } as Response);

    const service = new GooglePlacesHotelBrowsingService({ apiKey: 'test-google-key' });
    const response = await service.searchHotels({ location: 'Kalambo' });

    expect(response.results).toEqual([]);
    expect(response.locationMismatch).toBe(true);
  });

});
