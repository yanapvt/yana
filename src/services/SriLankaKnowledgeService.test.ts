import { describe, expect, it } from 'vitest';
import { SriLankaKnowledgeService } from './SriLankaKnowledgeService.js';

describe('Sri Lanka knowledge reference', () => {
  const service = new SriLankaKnowledgeService();
  it.each(['Galle', 'Sigiriya', 'Kandy', 'Dambulla', 'Anuradhapura', 'Polonnaruwa'])('returns attributed heritage for %s', (place) => {
    const items = service.findByDestination(place.toUpperCase()).filter((item) => item.category === 'heritage');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ destination: place, reviewStatus: 'reviewed',
      source: { name: 'UNESCO World Heritage Centre', reuseStatus: 'licensed', licence: 'CC BY-SA 3.0 IGO (page description license)',
        licenseUrl: 'https://creativecommons.org/licenses/by-sa/3.0/igo/' } });
    expect(items[0].source.url).toMatch(/^https:\/\/whc\.unesco\.org\//);
  });
  it('returns no invented coverage for an unknown destination', () => {
    expect(service.findByDestination('Unknownville')).toEqual([]);
  });
  it.each(['Colombo', 'Ella', 'Yala', 'Wilpattu', 'Negombo', 'Mirissa', 'Unawatuna', 'Weligama', 'Nuwara Eliya',
    'Jaffna', 'Trincomalee', 'Arugam Bay', 'Udawalawe', 'Sinharaja', 'Horton Plains'])('returns attributed and licensed destination knowledge for %s', (place) => {
    const item = service.findByDestination(place)[0];
    expect(item.reviewStatus).toBe('reviewed');
    expect(item.source.licence).toBe('CC BY-SA 4.0');
    expect(item.source.attribution).toContain('creativecommons.org/licenses/by-sa/4.0');
    expect(item.source.url).toMatch(/^https:\/\/en\.wikipedia\.org\//);
  });
  it('retrieves the reviewed market and waterfall records by topic', () => {
    expect(service.retrieve({ destination: 'Colombo', tags: ['markets'] })[0]).toMatchObject({
      id: 'colombo-pettah', source: { licence: 'CC BY-SA 4.0' }, reviewStatus: 'reviewed' });
    expect(service.retrieve({ destination: 'Ella', tags: ['waterfall'] })[0]).toMatchObject({
      id: 'ella-ravana-falls', source: { licence: 'CC BY-SA 4.0' }, reviewStatus: 'reviewed' });
  });
  it.each([
    ['Yala', 'wildlife', 'wildlife-yala-national-park'],
    ['Wilpattu', 'wetlands', 'wildlife-wilpattu-willus'],
  ])('retrieves reviewed wildlife context for %s by topic', (destination, topic, id) => {
    expect(service.retrieve({ destination, tags: [topic] })[0]).toMatchObject({
      id, destination, category: 'experience', classification: 'adapted', reviewStatus: 'reviewed',
      source: { name: 'Wikipedia', licence: 'CC BY-SA 4.0' },
    });
  });
  it('retrieves coast, hill-country and multi-destination planning context by topic', () => {
    expect(service.retrieve({ destination: 'Mirissa', tags: ['beach'] })[0].id).toBe('mirissa-south-coast');
    expect(service.retrieve({ destination: 'Nuwara Eliya', tags: ['tea'] })[0].id).toBe('nuwara-eliya-highlands');
    expect(service.retrieve({ destination: 'Cultural Triangle', tags: ['trip planning'] })[0]).toMatchObject({
      id: 'cultural-triangle-connections', reviewStatus: 'reviewed',
      source: { name: 'Wikipedia', licence: 'CC BY-SA 4.0' },
    });
  });
  it.each([
    ['Jaffna', 'north', 'jaffna-northern-peninsula'],
    ['Trincomalee', 'beach', 'trincomalee-northeast-coast'],
    ['Arugam Bay', 'surfing', 'arugam-bay-surfing'],
    ['Udawalawe', 'wildlife', 'udawalawe-elephant-habitat'],
    ['Sinharaja', 'biodiversity', 'sinharaja-rainforest'],
    ['Horton Plains', 'hiking', 'horton-plains-highlands'],
  ])('retrieves relevant national coverage for %s by topic', (destination, topic, id) => {
    expect(service.retrieve({ destination, tags: [topic] })[0]).toMatchObject({
      id, destination, reviewStatus: 'reviewed', classification: 'adapted',
      source: { name: 'Wikipedia', licence: 'CC BY-SA 4.0' },
    });
  });
  it.each([
    ['Sri Lanka', ['weather'], 'sri-lanka-monsoon-planning'],
    ['Sri Lanka', ['wildlife', 'responsible viewing'], 'sri-lanka-protected-area-visiting'],
    ['Sri Lanka', ['temple', 'customs'], 'sri-lanka-heritage-site-etiquette'],
    ['Sri Lanka', ['train', 'transport'], 'sri-lanka-rail-planning'],
  ])('retrieves practical country-level guidance for %s', (destination, tags, id) => {
    const item = service.retrieve({ destination, tags, informationNeed: tags.join(' '), limit: 5 })[0];
    expect(item).toMatchObject({ id, category: 'guidance', reviewStatus: 'reviewed',
      source: { reuseStatus: 'factual-reference-only' } });
    expect(item?.source.url).toMatch(/^https:\/\//);
  });
  it('finds a nearby coastal item through the requested destination relationship', () => {
    expect(service.retrieve({ destination: 'Galle', tags: ['nearby'] })[0]).toMatchObject({
      id: 'galle-unawatuna-coast-connection', destination: 'Unawatuna', relatedDestinations: ['Galle'],
    });
  });
  it('retrieves the officially referenced Sri Lankan food summary for a Colombo follow-up without inventing restaurants or menus', () => {
    const item = service.retrieve({ destination: 'Colombo', tags: ['food', 'hoppers'],
      informationNeed: 'Where can I try hoppers in Colombo?', limit: 5 })[0];
    expect(item).toMatchObject({ id: 'sri-lanka-cuisine-staples', destination: 'Sri Lanka',
      relatedDestinations: ['Colombo'], reviewStatus: 'reviewed', source: {
        name: 'Sri Lanka Tourism, Food', reuseStatus: 'factual-reference-only',
        attribution: expect.stringContaining('reuse permission not asserted'),
      } });
    expect(item?.summary).toContain('does not identify particular restaurants');
  });
  it('retrieves the official romantic highlands itinerary without guaranteeing suitability or availability', () => {
    const items = service.retrieve({ destination: 'Sri Lanka', tags: ['romantic', 'honeymoon'],
      informationNeed: 'Where can we celebrate a romantic honeymoon?', limit: 5 });
    expect(items[0]).toMatchObject({ id: 'sri-lanka-romantic-highlands', reviewStatus: 'reviewed',
      source: { name: 'Sri Lanka Tourism, Romantic Sri Lanka', reuseStatus: 'factual-reference-only' } });
    expect(items[0].summary).toContain('not a ranking');
    expect(items[0].source.reuseNote).toContain('not a reuse permission or legal clearance');
  });
  it('combines month context with wildlife retrieval without claiming current conditions', () => {
    const items = service.retrieve({ destination: 'Sri Lanka', tags: ['wildlife'],
      informationNeed: 'wildlife and elephants in September', limit: 5 });
    expect(items.map(({ id }) => id)).toContain('sri-lanka-monsoon-planning');
    expect(items.some(({ id }) => ['wildlife-yala-national-park', 'udawalawe-elephant-habitat'].includes(id))).toBe(true);
  });
  it('normalizes punctuation, case and common topic aliases without inferring user intent', () => {
    expect(service.retrieve({ destination: ' nuwara-eliya ', tags: ['seasons'], informationNeed: 'weather patterns' })[0])
      .toMatchObject({ id: 'nuwara-eliya-highlands' });
  });
  it('uses caller-supplied topic filters without interpreting the message', () => {
    expect(service.retrieve({ destination: 'Galle', tags: ['HISTORY'] })[0].id).toBe('heritage-galle-fort');
    expect(service.retrieve({ destination: 'Galle', tags: ['wildlife'] })).toEqual([]);
  });
  it('returns copies and respects a zero result limit', () => {
    const first = service.findByDestination('Galle');
    first[0].tags.push('changed');
    expect(service.findByDestination('Galle')[0].tags).not.toContain('changed');
    expect(service.findByDestination('Galle', 0)).toEqual([]);
  });
});
