import { getStateStore } from './StateStore.js';

/** Shared hotel criteria shape used by current workflow and provider services. */
export interface HotelSearchCriteria {
  location?: string;
  checkinDate?: string;
  checkoutDate?: string;
  guests?: number;
  rooms?: number;
  durationNights?: number;
  starRating?: string;
  hotelType?: string;
  facilities?: string;
  bedPreference?: string;
  specialOccasion?: string;
  additionalPreferences?: string;
  boardBasis?: 'room_only' | 'bnb' | 'half_board' | 'full_board' | 'all_inclusive';
  budgetPerNight?: { amount: number; currency: string };
}

/** Deprecated input shape retained for source compatibility only. */
export interface HotelIntakeContext {
  modelContext?: import('./LLMService.js').ContextPackage;
  whatsappNumber: string;
  profileName?: string;
  country?: string;
  countryCode?: string;
}

export interface HotelIntakeResult {
  handled: boolean;
  reply?: string;
  completed?: boolean;
  criteria?: HotelSearchCriteria;
}

/**
 * Compatibility boundary for the retired hotel dialogue manager.
 *
 * New hotel turns must enter through CanonicalMessageProcessor, CORE and the
 * ConversationControlPlane. This class only detects/clears stale keys left by
 * the old Redis intake; it cannot interpret messages or mutate traveller data.
 */
export class HotelIntakeService {
  // Keep the old optional parameter accepted while callers migrate away.
  constructor(_referenceDate?: Date) {}

  async hasActiveSession(whatsappNumber: string): Promise<boolean> {
    return Boolean(await getStateStore().getJson(this.getHotelStateKey(whatsappNumber)));
  }

  /**
   * Fail closed if a legacy caller tries to process a customer message.
   * The canonical message path owns interpretation, clarification and workflow
   * persistence, so returning unhandled lets its normal response continue.
   */
  async handleMessage(_message: string, _context: HotelIntakeContext): Promise<HotelIntakeResult> {
    return { handled: false };
  }

  /** Remove only obsolete, transient Redis copies; durable profiles are separate. */
  async clear(whatsappNumber: string): Promise<void> {
    const store = getStateStore();
    await Promise.all([
      store.deleteKey(this.getHotelStateKey(whatsappNumber)),
      store.deleteKey(this.getTravelerProfileKey(whatsappNumber)),
    ]);
  }

  private getHotelStateKey(whatsappNumber: string): string {
    return `traveler:${this.normalizePhoneKey(whatsappNumber)}:hotel-intake`;
  }

  private getTravelerProfileKey(whatsappNumber: string): string {
    return `traveler:${this.normalizePhoneKey(whatsappNumber)}:profile`;
  }

  private normalizePhoneKey(whatsappNumber: string): string {
    return whatsappNumber.replace(/^whatsapp:/, '').replace(/[^\d+]/g, '');
  }
}

let hotelIntakeServiceInstance: HotelIntakeService | null = null;

export function getHotelIntakeService(): HotelIntakeService {
  if (!hotelIntakeServiceInstance) hotelIntakeServiceInstance = new HotelIntakeService();
  return hotelIntakeServiceInstance;
}
