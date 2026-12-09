import type { HotelSearchCriteria } from './HotelIntakeService.js';
import type { LogisticsSearchCriteria } from './logisticsRequestMapper.js';
import { getHotelIntakeService } from './HotelIntakeService.js';
import { getHotelSearchSessionService } from './hotelSearchSessionService.js';
import { getRestaurantSearchSessionService } from './restaurantSearchSessionService.js';
import { getExcursionSearchSessionService } from './excursionSearchSessionService.js';
import { getLogisticsSearchSessionService } from './logisticsSearchSessionService.js';
import { getItinerarySessionService } from './itinerarySessionService.js';
import { getFormTokenService } from './formTokenService.js';
import {
  buildHotelCollectionResponse, buildHotelFormLink,
  buildRestaurantCollectionResponse, buildRestaurantFormLink,
  buildExcursionCollectionResponse, buildExcursionFormLink,
  buildLogisticsCollectionResponse, buildLogisticsFormLink,
  buildItineraryCollectionResponse, buildItineraryFormLink,
} from '../utils/formResponses.js';

export type WorkflowFormType = 'hotel' | 'restaurant' | 'excursion' | 'logistics' | 'itinerary';

/** Performs the existing validated form-opening effects for one workflow. */
export async function openWorkflowForm(
  userId: string,
  flow: WorkflowFormType,
  originalMessage: string,
  initialCriteria: HotelSearchCriteria | LogisticsSearchCriteria = {}
): Promise<string> {
  void originalMessage;
  void initialCriteria;
  // Opening a form is a presentation operation only. The workflow draft must
  // already have been created by the authorized canonical ControlPlane path.
  const active = await getActiveWorkflow(userId, flow);
  if (!active || active.lifecycleStatus === 'paused') {
    return 'I can open that form once this request has been confirmed through the conversation flow. Please resend what you would like to do.';
  }
  if (flow === 'hotel') await getHotelIntakeService().clear(userId);
  if (flow !== 'hotel') await getHotelIntakeService().clear(userId);

  const token = getFormTokenService().createToken(userId, flow);
  switch (flow) {
    case 'hotel':
      return buildHotelCollectionResponse(buildHotelFormLink(token));
    case 'restaurant':
      return buildRestaurantCollectionResponse(buildRestaurantFormLink(token));
    case 'excursion':
      return buildExcursionCollectionResponse(buildExcursionFormLink(token));
    case 'logistics':
      return buildLogisticsCollectionResponse(buildLogisticsFormLink(token));
    case 'itinerary':
      return buildItineraryCollectionResponse(buildItineraryFormLink(token));
  }
}

async function getActiveWorkflow(userId: string, flow: WorkflowFormType): Promise<{ lifecycleStatus?: string } | null> {
  switch (flow) {
    case 'hotel': return getHotelSearchSessionService().getAuthoritative(userId);
    case 'restaurant': return getRestaurantSearchSessionService().getAuthoritative(userId);
    case 'excursion': return getExcursionSearchSessionService().getAuthoritative(userId);
    case 'logistics': return getLogisticsSearchSessionService().getAuthoritative(userId);
    case 'itinerary': return getItinerarySessionService().getAuthoritative(userId);
  }
}
