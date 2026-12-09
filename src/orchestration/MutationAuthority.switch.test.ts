import { describe, expect, it } from 'vitest';
import { supportedWorkflowFields } from './MutationAuthority.js';

describe('location grounding for a service switch', () => {
  it('accepts the place explicitly attached to the new service', () => {
    expect(supportedWorkflowFields('excursion', { destination: 'Ella' }, 'Switch to excursions in Ella'))
      .toEqual({ destination: 'Ella' });
  });

  it('does not accept a model-proposed place that the traveller did not state', () => {
    expect(supportedWorkflowFields('excursion', { destination: 'Galle' }, 'Switch to excursions in Ella'))
      .toEqual({});
  });

  it('accepts an airport destination explicitly attached to a new cab request', () => {
    expect(supportedWorkflowFields('logistics', { destination: 'airport' },
      'I want a ride to the airport')).toEqual({ destination: 'airport' });
  });

  it('accepts explicit pickup and drop-off places in an arranged ride request', () => {
    expect(supportedWorkflowFields('logistics', {
      pickupLocation: 'Colombo', destination: 'Negombo', pickupDate: '2026-12-04', passengers: 2,
    }, 'Arrange an airport ride from Colombo to Negombo on 4 December 2026 for two passengers'))
      .toEqual({ pickupLocation: 'Colombo', destination: 'Negombo', pickupDate: '2026-12-04', passengers: 2 });
  });

  it('retains a flight number explicitly supplied for an airport transfer', () => {
    expect(supportedWorkflowFields('logistics', { flightNumber: 'UL101' },
      'I need an airport pickup for my flight UL101')).toEqual({ flightNumber: 'UL101' });
  });

  it('rejects a flight number the traveller did not provide', () => {
    expect(supportedWorkflowFields('logistics', { flightNumber: 'UL101' },
      'I need an airport pickup')).toEqual({});
  });
});
