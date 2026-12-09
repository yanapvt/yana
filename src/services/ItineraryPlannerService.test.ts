import { describe, expect, it } from 'vitest';
import { ItineraryPlannerService } from './ItineraryPlannerService.js';

describe('ItineraryPlannerService', () => {
  it('assigns beach interests to coastal stops instead of Ella', async () => {
    const itinerary = await new ItineraryPlannerService().plan({
      arrivalDate: '2026-07-14',
      departureDate: '2026-07-20',
      adults: 2,
      children: 1,
      budget: 'Budget Traveller',
      travelStyle: 'Mixed',
      preferredTransport: 'Mixed',
      interests: [
        'Historical Sites',
        'Wildlife',
        'Safari',
        'Nature',
        'Beaches',
        'Kids Activities',
        'Romantic Experiences',
        'Nightlife',
      ],
    });

    const ellaDays = itinerary.days.filter((day) => day.location === 'Ella');
    const coastalDays = itinerary.days.filter((day) => /Galle|Negombo/i.test(day.location));

    expect(ellaDays.every((day) => !day.experiences.includes('Beaches'))).toBe(true);
    expect(coastalDays.some((day) => day.experiences.includes('Beaches'))).toBe(true);
    expect(ellaDays.every((day) => /Tea Country|Hiking|Photography|Nature/.test(day.experiences.join(' ')))).toBe(true);
  });

  it('keeps interest-relevant stops on short itineraries and applies family and walking preferences', async () => {
    const itinerary = await new ItineraryPlannerService().plan({
      arrivalAirport: 'Mattala Airport', departureAirport: 'Bandaranaike Airport',
      arrivalDate: '2026-12-10', departureDate: '2026-12-14', arrivalTime: '10:00', departureTime: '18:00',
      adults: 2, children: 2, childAges: '4, 9', budget: 'Comfort', accommodationStyle: 'Villa',
      travelStyle: 'Nature', preferredTransport: 'Train', walkingPreference: 'Minimal',
      specialRequirements: 'Avoid long transfers', interests: ['Wildlife', 'Tea Country', 'Beaches'],
    });

    expect(itinerary.days).toHaveLength(5);
    expect(itinerary.days.some((day) => day.location === 'Ella')).toBe(true);
    expect(itinerary.days.some((day) => day.location === 'Yala')).toBe(true);
    expect(itinerary.days[0].location).toBe('Hambantota');
    expect(itinerary.days.at(-1)?.location).toBe('Negombo');
    expect(itinerary.days.find((day) => day.location === 'Yala')?.day)
      .toBeLessThan(itinerary.days.find((day) => day.location === 'Ella')!.day);
    expect(itinerary.mapSummary).toContain('Mattala Airport');
    expect(itinerary.mapSummary).toContain('Bandaranaike Airport');
    expect(itinerary.overview).toContain('from Mattala Airport');
    expect(itinerary.overview).toContain('to Bandaranaike Airport');
    expect(itinerary.orchestration.logistics.at(-1)).toMatchObject({
      pickupLocation: 'Galle', destination: 'Bandaranaike Airport', journeyType: 'Departure Airport Transfer',
    });
    expect(itinerary.orchestration.logistics[0].pickupTime).toBe('10:00');
    expect(itinerary.orchestration.logistics.at(-1)?.pickupTime).toBeUndefined();
    expect(itinerary.orchestration.logistics.every((item) => item.vehicleType === undefined)).toBe(true);
    expect(itinerary.orchestration.logistics).toHaveLength(2);
    expect(itinerary.days[1].morning).toContain('Transfer from Hambantota to Yala');
    expect(itinerary.days.at(-1)?.morning).toContain('Check out from Galle');
    expect(itinerary.days.at(-1)?.restaurantSuggestions).not.toContain('Dinner matching Nature travel style');
    expect(itinerary.orchestration.restaurants.some((item) =>
      item.diningDate === '2026-12-14' && item.diningTime >= '18:00'
    )).toBe(false);
    expect(itinerary.orchestration.restaurants.some((item) => item.diningDate === '2026-12-14')).toBe(false);
    expect(itinerary.days.slice(0, -1).every((day) => day.hotel.startsWith('Villa stay'))).toBe(true);
    expect(itinerary.days.at(-1)?.hotel).toContain('No overnight stay');
    expect(itinerary.orchestration.hotels.map((stay) => [stay.location, stay.checkinDate, stay.checkoutDate])).toEqual([
      ['Hambantota', '2026-12-10', '2026-12-11'],
      ['Yala', '2026-12-11', '2026-12-12'],
      ['Ella', '2026-12-12', '2026-12-13'],
      ['Galle', '2026-12-13', '2026-12-14'],
    ]);
    expect(itinerary.days.every((day) => day.transport === 'Train')).toBe(true);
    expect(itinerary.days.some((day) => /aged 4, 9/.test(day.afternoon))).toBe(true);
    expect(itinerary.days.some((day) => /Keep walking light/.test(day.afternoon))).toBe(true);
    expect(itinerary.days.some((day) => /Avoid long transfers/.test(day.afternoon))).toBe(true);
    expect(itinerary.days.every((day) => /Confirm route and travel time/.test(day.estimatedTravelTime))).toBe(true);
    expect(itinerary.overview).toMatch(/transfer times have not been verified/i);
  });

  it('anchors the return route to airports in reverse regional order', async () => {
    const itinerary = await new ItineraryPlannerService().plan({
      arrivalAirport: 'Bandaranaike International Airport (CMB)',
      departureAirport: 'Mattala Rajapaksa International Airport (HRI)',
      arrivalDate: '2026-12-10', departureDate: '2026-12-14',
      interests: ['Wildlife', 'Tea Country', 'Beaches'],
    });

    expect(itinerary.days[0].location).toBe('Negombo');
    expect(itinerary.days.at(-1)?.location).toBe('Hambantota');
    expect(itinerary.orchestration.logistics[0]).toMatchObject({
      pickupLocation: 'Bandaranaike International Airport (CMB)',
      journeyType: 'Arrival Airport Transfer',
    });
    expect(itinerary.orchestration.logistics.at(-1)).toMatchObject({
      pickupLocation: expect.any(String),
      destination: 'Mattala Rajapaksa International Airport (HRI)',
      journeyType: 'Departure Airport Transfer',
    });
    expect(itinerary.orchestration.logistics.at(-1)?.pickupTime).toBeUndefined();
  });

  it('uses a valid single-day route instead of dropping all interest destinations', async () => {
    const itinerary = await new ItineraryPlannerService().plan({
      arrivalDate: '2026-12-10', departureDate: '2026-12-10', adults: 1,
      interests: ['Wildlife'],
    });
    expect(itinerary.days).toHaveLength(1);
    expect(itinerary.days[0].location).toBe('Negombo');
  });
});
