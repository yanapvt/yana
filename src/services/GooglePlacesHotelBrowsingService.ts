import type { HotelSearchCriteria } from './HotelIntakeService.js';
import { socialProfileFromWebsiteUri, type SocialProfileLink } from '../utils/socialProfileLinks.js';

export interface HotelBrowseResult {
  id?: string;
  googlePlaceId?: string;
  name: string;
  address?: string;
  rating?: number;
  reviewCount?: number;
  priceRange?: string;
  googleMapsUri?: string;
  thumbnailUrl?: string;
  socialLinks?: SocialProfileLink[];
  roomName?: string;
  mealPlan?: string;
  refundable?: boolean;
  rateAmount?: number;
  rateCurrency?: string;
  priceBasis?: 'NET' | 'RETAIL' | 'UNKNOWN';
  sltdaVerified?: boolean;
  sltdaLicenceValidUntil?: string;
}

export interface HotelBrowseResponse {
  results: HotelBrowseResult[];
  provider: 'google_places' | 'hotel_inventory';
  /** Raw provider candidates existed, but none could be verified in the requested area. */
  locationMismatch?: boolean;
}

interface GooglePlacesHotelBrowsingConfig {
  apiKey?: string;
  enabled?: boolean;
}

interface GooglePlacesSearchTextResponse {
  places?: Array<{
    id?: string;
    displayName?: {
      text?: string;
    };
    formattedAddress?: string;
    rating?: number;
    userRatingCount?: number;
    priceLevel?: string;
    googleMapsUri?: string;
    websiteUri?: string;
    photos?: Array<{
      name?: string;
    }>;
  }>;
}

interface SearchHotelsOptions {
  maxResults?: number;
}

export class GooglePlacesHotelBrowsingService {
  private apiKey?: string;
  private enabled: boolean;

  constructor(config: GooglePlacesHotelBrowsingConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.GOOGLE_PLACES_API_KEY;
    this.enabled =
      config.enabled ?? process.env.HOTEL_GOOGLE_PLACES_ENABLED !== 'false';
  }

  isConfigured(): boolean {
    return this.enabled && Boolean(this.apiKey);
  }

  async searchHotels(
    criteria: HotelSearchCriteria,
    options: SearchHotelsOptions = {}
  ): Promise<HotelBrowseResponse> {
    const apiKey = this.apiKey;
    if (!this.enabled || !apiKey) {
      return { provider: 'google_places', results: [] };
    }

    const response = await fetch('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask': [
          'places.id',
          'places.displayName',
          'places.formattedAddress',
          'places.rating',
          'places.userRatingCount',
          'places.priceLevel',
          'places.googleMapsUri',
          'places.websiteUri',
          'places.photos',
        ].join(','),
      },
      body: JSON.stringify({
        textQuery: this.buildTextQuery(criteria),
        includedType: 'lodging',
        maxResultCount: options.maxResults ?? 9,
        languageCode: 'en',
      }),
    });

    if (!response.ok) {
      throw new Error(`Google Places hotel browsing failed with ${response.status}: ${await response.text()}`);
    }

    const data = (await response.json()) as GooglePlacesSearchTextResponse;

    const places = data.places ?? [];
    const matchingPlaces = criteria.location?.trim()
      ? places.filter((place) => isAddressInRequestedLocation(place.formattedAddress, criteria.location!))
      : places;

    return {
      provider: 'google_places',
      locationMismatch: places.length > 0 && matchingPlaces.length === 0,
      results: matchingPlaces.slice(0, options.maxResults ?? 9).map((place) => ({
        id: place.id,
        googlePlaceId: place.id,
        name: place.displayName?.text ?? 'Hotel result',
        address: place.formattedAddress,
        rating: place.rating,
        reviewCount: place.userRatingCount,
        priceRange: formatPriceLevel(place.priceLevel),
        googleMapsUri: place.googleMapsUri,
        socialLinks: compactSocialLinks(place.websiteUri),
        thumbnailUrl: this.buildPhotoUrl(place.photos?.[0]?.name),
      })),
    };
  }

  private buildTextQuery(criteria: HotelSearchCriteria): string {
    const parts = ['hotels'];

    if (criteria.location) {
      parts.push(`in ${criteria.location}`);
    }

    if (criteria.budgetPerNight) {
      parts.push(`under ${criteria.budgetPerNight.currency} ${criteria.budgetPerNight.amount} per night`);
    }

    if (criteria.starRating) {
      parts.push(criteria.starRating);
    }

    if (criteria.guests) {
      parts.push(`for ${criteria.guests} guests`);
    }

    if (criteria.rooms) {
      parts.push(`${criteria.rooms} room${criteria.rooms === 1 ? '' : 's'}`);
    }

    if (criteria.boardBasis) {
      parts.push(formatBoardBasis(criteria.boardBasis));
    }

    if (criteria.hotelType) {
      parts.push(criteria.hotelType);
    }

    if (criteria.facilities) {
      parts.push(criteria.facilities);
    }

    if (criteria.bedPreference) {
      parts.push(criteria.bedPreference);
    }

    if (criteria.specialOccasion) {
      parts.push(criteria.specialOccasion);
    }

    if (criteria.additionalPreferences) {
      parts.push(criteria.additionalPreferences);
    }

    return parts.join(' ');
  }

  private buildPhotoUrl(photoName?: string): string | undefined {
    if (!photoName) {
      return undefined;
    }

    const publicBaseUrl =
      process.env.FORM_PUBLIC_BASE_URL ||
      process.env.PUBLIC_BASE_URL ||
      `http://localhost:${process.env.PORT || '3000'}`;

    return `${publicBaseUrl.replace(/\/$/, '')}/media/google-place-photo?name=${encodeURIComponent(photoName)}`;
  }
}

/**
 * Places text search can return similarly named or geographically distant
 * listings. Treat the formatted address as the location boundary and fail
 * closed when it does not contain every meaningful part of the requested
 * locality. Numeric district/postcode suffixes (for example Colombo 03) are
 * intentionally ignored because addresses commonly use postal codes instead.
 */
function isAddressInRequestedLocation(address: string | undefined, requestedLocation: string): boolean {
  if (!address?.trim()) return false;
  const normalize = (value: string) => value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  const requestedTokens = normalize(requestedLocation)
    .split(/\s+/)
    .filter((token) => token && !/^\d+$/.test(token));
  const addressTokens = new Set(normalize(address).split(/\s+/).filter(Boolean));
  return requestedTokens.length > 0 && requestedTokens.every((token) => addressTokens.has(token));
}

function compactSocialLinks(websiteUri?: string): SocialProfileLink[] | undefined {
  const social = socialProfileFromWebsiteUri(websiteUri);
  return social ? [social] : undefined;
}

function formatPriceLevel(priceLevel?: string): string | undefined {
  const labels: Record<string, string> = {
    PRICE_LEVEL_FREE: 'Free',
    PRICE_LEVEL_INEXPENSIVE: '$',
    PRICE_LEVEL_MODERATE: '$$',
    PRICE_LEVEL_EXPENSIVE: '$$$',
    PRICE_LEVEL_VERY_EXPENSIVE: '$$$$',
  };

  return priceLevel ? labels[priceLevel] : undefined;
}

function formatBoardBasis(boardBasis: NonNullable<HotelSearchCriteria['boardBasis']>): string {
  const labels = {
    room_only: 'room only',
    bnb: 'breakfast included',
    half_board: 'half board',
    full_board: 'full board',
    all_inclusive: 'all inclusive',
  };

  return labels[boardBasis];
}

let googlePlacesHotelBrowsingServiceInstance: GooglePlacesHotelBrowsingService | null = null;

export function getGooglePlacesHotelBrowsingService(): GooglePlacesHotelBrowsingService {
  if (!googlePlacesHotelBrowsingServiceInstance) {
    googlePlacesHotelBrowsingServiceInstance = new GooglePlacesHotelBrowsingService();
  }

  return googlePlacesHotelBrowsingServiceInstance;
}
