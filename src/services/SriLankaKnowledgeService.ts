/** Stable, source-linked reference facts. No live availability or routing data. */
export interface TravelKnowledgeItem {
  id: string;
  title: string;
  destination: string;
  category: 'heritage' | 'experience' | 'guidance';
  summary: string;
  tags: string[];
  source: { name: string; url: string; licence: string; attribution: string;
    reuseStatus: 'licensed' | 'permission-unverified' | 'factual-reference-only';
    licenseUrl?: string; termsUrl?: string; reuseNote?: string };
  classification: 'original-summary' | 'adapted';
  reviewedAt: string;
  reviewStatus: 'reviewed';
  version: number;
  relatedDestinations?: string[];
}

const source = (url: string) => ({ name: 'UNESCO World Heritage Centre', url,
  licence: 'CC BY-SA 3.0 IGO (page description license)',
  attribution: 'UNESCO World Heritage Centre, adapted summary; CC BY-SA 3.0 IGO',
  licenseUrl: 'https://creativecommons.org/licenses/by-sa/3.0/igo/',
  termsUrl: 'https://whc.unesco.org/en/disclaimer',
  reuseNote: 'This specific World Heritage description displays CC-BY-SA IGO 3.0; separate page elements may have other rights.',
  reuseStatus: 'licensed' as const });
const wikipedia = (url: string) => ({ name: 'Wikipedia', url, licence: 'CC BY-SA 4.0',
  attribution: 'Wikipedia contributors; adapted under CC BY-SA 4.0: https://creativecommons.org/licenses/by-sa/4.0/',
  licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0/',
  termsUrl: 'https://foundation.wikimedia.org/wiki/Terms_of_Use', reuseStatus: 'licensed' as const });
const officialReference = (name: string, url: string) => ({ name, url,
  licence: 'No blanket reuse licence verified; independently authored factual summary; source terms require review before redistribution',
  attribution: `${name} (linked factual reference; reuse permission not asserted)`,
  reuseNote: 'Only independently phrased factual claims are retained; no source wording, images or other expressive material is copied. This is not a reuse permission or legal clearance.',
  reuseStatus: 'factual-reference-only' as const });

const ITEMS: TravelKnowledgeItem[] = [
  { id: 'colombo-national-museum', title: 'Colombo National Museum', destination: 'Colombo', category: 'heritage',
    summary: 'Colombo National Museum holds collections relating to Sri Lanka’s cultural and natural heritage.',
    tags: ['museum', 'history', 'culture', 'heritage'], source: wikipedia('https://en.wikipedia.org/wiki/Colombo_National_Museum'),
    classification: 'adapted', reviewedAt: '2026-11-26', reviewStatus: 'reviewed', version: 1 },
  { id: 'colombo-gangaramaya', title: 'Gangaramaya Temple', destination: 'Colombo', category: 'heritage',
    summary: 'Gangaramaya is a Buddhist temple in Colombo with Sri Lankan, Thai, Indian and Chinese architectural influences.',
    tags: ['temple', 'culture', 'architecture', 'heritage'], source: wikipedia('https://en.wikipedia.org/wiki/Gangaramaya_Temple'),
    classification: 'adapted', reviewedAt: '2026-11-26', reviewStatus: 'reviewed', version: 1 },
  { id: 'ella-little-adams-peak', title: 'Little Adam’s Peak', destination: 'Ella', category: 'experience',
    summary: 'Little Adam’s Peak is a hill southeast of Ella with views over the surrounding area.',
    tags: ['nature', 'hiking', 'outdoors', 'scenery'], source: wikipedia('https://en.wikipedia.org/wiki/Ella%2C_Sri_Lanka'),
    classification: 'adapted', reviewedAt: '2026-11-26', reviewStatus: 'reviewed', version: 1 },
  { id: 'colombo-galle-face-green', title: 'Galle Face Green', destination: 'Colombo', category: 'experience',
    summary: 'Galle Face Green is an oceanfront urban park in Colombo.',
    tags: ['nature', 'outdoors', 'coast', 'experience', 'evening'],
    source: wikipedia('https://en.wikipedia.org/wiki/Galle_Face_Green'),
    classification: 'adapted', reviewedAt: '2026-11-26', reviewStatus: 'reviewed', version: 1 },
  { id: 'ella-nine-arch-bridge', title: 'Nine Arch Bridge', destination: 'Ella', category: 'experience',
    summary: 'The Nine Arch Bridge is a railway viaduct between Ella and Demodara stations.',
    tags: ['railway', 'heritage', 'outdoors', 'experience', 'architecture'],
    source: wikipedia('https://en.wikipedia.org/wiki/Nine_Arch_Bridge'),
    classification: 'adapted', reviewedAt: '2026-11-26', reviewStatus: 'reviewed', version: 1 },
  { id: 'heritage-galle-fort', title: 'Old Town of Galle and its Fortifications', destination: 'Galle', category: 'heritage',
    summary: 'Galle’s fortified old town reflects European planning and South Asian architectural traditions; its origins as a fortified town date to the Portuguese period in the 16th century.',
    tags: ['fort', 'history', 'architecture', 'heritage'], source: source('https://whc.unesco.org/en/list/451/'),
    classification: 'adapted', reviewedAt: '2026-11-26', reviewStatus: 'reviewed', version: 2 },
  { id: 'heritage-sigiriya', title: 'Ancient City of Sigiriya', destination: 'Sigiriya', category: 'heritage',
    summary: 'Sigiriya is a World Heritage site known for its ancient urban planning, gardens and rock citadel; its ruins include the capital of King Kassapa I on and around Lion Rock.',
    tags: ['history', 'rock', 'gardens', 'heritage'], source: source('https://whc.unesco.org/en/list/202/'),
    classification: 'adapted', reviewedAt: '2026-11-26', reviewStatus: 'reviewed', version: 2 },
  { id: 'heritage-kandy', title: 'Sacred City of Kandy', destination: 'Kandy', category: 'heritage',
    summary: 'Kandy was the last capital of the Sinhala kings and is home to the Temple of the Tooth Relic.',
    tags: ['culture', 'temple', 'history', 'heritage'], source: source('https://whc.unesco.org/en/list/450/'),
    classification: 'original-summary', reviewedAt: '2026-11-25', reviewStatus: 'reviewed', version: 1 },
  { id: 'heritage-dambulla', title: 'Rangiri Dambulla Cave Temple', destination: 'Dambulla', category: 'heritage',
    summary: 'The Rangiri Dambulla Cave Temple is a UNESCO World Heritage site in Sri Lanka.',
    tags: ['cave', 'temple', 'culture', 'heritage'], source: source('https://whc.unesco.org/en/list/561/'),
    classification: 'original-summary', reviewedAt: '2026-11-25', reviewStatus: 'reviewed', version: 1 },
  { id: 'heritage-anuradhapura', title: 'Sacred City of Anuradhapura', destination: 'Anuradhapura', category: 'heritage',
    summary: 'Anuradhapura is an ancient capital and a sacred Buddhist city recognized as a World Heritage site.',
    tags: ['history', 'culture', 'buddhist', 'heritage'], source: source('https://whc.unesco.org/en/list/200/'),
    classification: 'original-summary', reviewedAt: '2026-11-25', reviewStatus: 'reviewed', version: 1 },
  { id: 'heritage-polonnaruwa', title: 'Ancient City of Polonnaruwa', destination: 'Polonnaruwa', category: 'heritage',
    summary: 'Polonnaruwa is a former capital of Sri Lanka and a UNESCO World Heritage site.',
    tags: ['history', 'culture', 'ancient city', 'heritage'], source: source('https://whc.unesco.org/en/list/201/'),
    classification: 'original-summary', reviewedAt: '2026-11-25', reviewStatus: 'reviewed', version: 1 },
  { id: 'colombo-pettah', title: 'Pettah', destination: 'Colombo', category: 'experience',
    summary: 'Pettah is a Colombo neighbourhood known for its markets.',
    tags: ['culture', 'markets', 'local', 'experience'], source: wikipedia('https://en.wikipedia.org/wiki/Pettah%2C_Sri_Lanka'),
    classification: 'adapted', reviewedAt: '2026-11-26', reviewStatus: 'reviewed', version: 1 },
  { id: 'ella-ravana-falls', title: 'Ravana Ella', destination: 'Ella', category: 'experience',
    summary: 'Ravana Ella is a waterfall near Ella and forms part of the Ravana Ella Wildlife Sanctuary.',
    tags: ['nature', 'waterfall', 'scenery', 'outdoors'], source: wikipedia('https://en.wikipedia.org/wiki/Ravana_Ella'),
    classification: 'adapted', reviewedAt: '2026-11-26', reviewStatus: 'reviewed', version: 1 },
  { id: 'wildlife-yala-national-park', title: 'Wildlife and habitats of Yala National Park', destination: 'Yala', category: 'experience',
    summary: 'Yala National Park protects a range of habitats, including monsoon forest, freshwater and marine wetlands, and is home to Sri Lankan elephants and leopards.',
    tags: ['wildlife', 'nature', 'national park', 'safari', 'elephant', 'leopard'],
    source: wikipedia('https://en.wikipedia.org/wiki/Yala_National_Park'),
    classification: 'adapted', reviewedAt: '2026-11-28', reviewStatus: 'reviewed', version: 1 },
  { id: 'wildlife-wilpattu-willus', title: 'Wilpattu’s natural lakes', destination: 'Wilpattu', category: 'experience',
    summary: 'Wilpattu National Park is known for its willus, natural sand-rimmed basins that collect rainwater within the park’s dry-zone landscape.',
    tags: ['wildlife', 'nature', 'national park', 'wetlands', 'landscape'],
    source: wikipedia('https://en.wikipedia.org/wiki/Wilpattu_National_Park'),
    classification: 'adapted', reviewedAt: '2026-11-28', reviewStatus: 'reviewed', version: 1 },
  { id: 'negombo-lagoon', title: 'Negombo Lagoon and its wetlands', destination: 'Negombo', category: 'experience',
    summary: 'Negombo Lagoon is an estuarine lagoon with mangrove wetlands and water birds, alongside communities that use the lagoon for fishing.',
    tags: ['nature', 'wildlife', 'wetlands', 'birds', 'coast', 'local experience'],
    source: wikipedia('https://en.wikipedia.org/wiki/Negombo_Lagoon'),
    classification: 'adapted', reviewedAt: '2026-11-28', reviewStatus: 'reviewed', version: 1 },
  { id: 'mirissa-south-coast', title: 'Mirissa on Sri Lanka’s south coast', destination: 'Mirissa', category: 'experience',
    summary: 'Mirissa is a small south-coast town whose beach and fishing port are part of its local character.',
    tags: ['beach', 'coast', 'local experience', 'fishing', 'southern coast'],
    source: wikipedia('https://en.wikipedia.org/wiki/Mirissa'),
    classification: 'adapted', reviewedAt: '2026-11-28', reviewStatus: 'reviewed', version: 1 },
  { id: 'unawatuna-coast', title: 'Unawatuna’s coastal setting', destination: 'Unawatuna', category: 'experience',
    summary: 'Unawatuna is a coastal town near Galle, known for its beach and nearby coral reefs.',
    tags: ['beach', 'coast', 'marine', 'nature', 'nearby galle'],
    source: wikipedia('https://en.wikipedia.org/wiki/Unawatuna'),
    classification: 'adapted', reviewedAt: '2026-11-28', reviewStatus: 'reviewed', version: 1 },
  { id: 'weligama-sandy-bay', title: 'Weligama’s sandy bay', destination: 'Weligama', category: 'experience',
    summary: 'Weligama is a south-coast town whose name refers to its sandy bay and whose local livelihoods include tourism and fishing.',
    tags: ['beach', 'coast', 'local experience', 'fishing', 'southern coast'],
    source: wikipedia('https://en.wikipedia.org/wiki/Weligama'),
    classification: 'adapted', reviewedAt: '2026-11-28', reviewStatus: 'reviewed', version: 1 },
  { id: 'nuwara-eliya-highlands', title: 'Nuwara Eliya in the hill country', destination: 'Nuwara Eliya', category: 'experience',
    summary: 'Nuwara Eliya is a high-elevation city in Sri Lanka’s hill country, with surrounding tea-growing landscapes and a cooler climate than the lowlands.',
    tags: ['highlands', 'tea', 'geography', 'climate', 'landscape'],
    source: wikipedia('https://en.wikipedia.org/wiki/Nuwara_Eliya'),
    classification: 'adapted', reviewedAt: '2026-11-28', reviewStatus: 'reviewed', version: 1 },
  { id: 'cultural-triangle-connections', title: 'Cultural Triangle heritage destinations', destination: 'Cultural Triangle', category: 'heritage',
    summary: 'Sri Lanka’s Cultural Triangle groups central-island heritage sites including Anuradhapura, Polonnaruwa, Sigiriya, Dambulla and Kandy.',
    tags: ['heritage', 'history', 'culture', 'trip planning', 'destination connection'],
    source: wikipedia('https://en.wikipedia.org/wiki/Cultural_triangle'),
    classification: 'adapted', reviewedAt: '2026-11-28', reviewStatus: 'reviewed', version: 1 },
  { id: 'jaffna-northern-peninsula', title: 'Jaffna and the northern peninsula', destination: 'Jaffna', category: 'heritage',
    summary: 'Jaffna is the Northern Province’s capital on the Jaffna Peninsula, a region associated with the historic Jaffna Kingdom.',
    tags: ['north', 'geography', 'history', 'culture', 'heritage'],
    source: wikipedia('https://en.wikipedia.org/wiki/Jaffna_Peninsula'),
    classification: 'adapted', reviewedAt: '2026-11-28', reviewStatus: 'reviewed', version: 1 },
  { id: 'trincomalee-northeast-coast', title: 'Trincomalee and the northeast coast', destination: 'Trincomalee', category: 'experience',
    summary: 'Trincomalee is a coastal city on a major natural harbour, with nearby beaches including Nilaveli and Uppuveli.',
    tags: ['east', 'coast', 'beach', 'geography', 'harbour'],
    source: wikipedia('https://en.wikipedia.org/wiki/Trincomalee'),
    classification: 'adapted', reviewedAt: '2026-11-28', reviewStatus: 'reviewed', version: 1 },
  { id: 'arugam-bay-surfing', title: 'Surfing around Arugam Bay', destination: 'Arugam Bay', category: 'experience',
    summary: 'Arugam Bay on Sri Lanka’s east coast is a recognized surfing destination and has hosted international surf competitions.',
    tags: ['east', 'beach', 'surfing', 'outdoors', 'experience'],
    source: wikipedia('https://en.wikipedia.org/wiki/Arugam_Bay'),
    classification: 'adapted', reviewedAt: '2026-11-28', reviewStatus: 'reviewed', version: 1 },
  { id: 'udawalawe-elephant-habitat', title: 'Elephants and open habitats at Udawalawe', destination: 'Udawalawe', category: 'experience',
    summary: 'Udawalawe National Park lies between Sri Lanka’s wet and dry zones and is an important habitat for Sri Lankan elephants and water birds.',
    tags: ['wildlife', 'nature', 'national park', 'elephant', 'birds'],
    source: wikipedia('https://en.wikipedia.org/wiki/Udawalawe_National_Park'),
    classification: 'adapted', reviewedAt: '2026-11-28', reviewStatus: 'reviewed', version: 1 },
  { id: 'sinharaja-rainforest', title: 'Sinharaja rainforest biodiversity', destination: 'Sinharaja', category: 'experience',
    summary: 'Sinharaja Forest Reserve is a UNESCO-listed lowland rainforest known for high levels of endemic plant and animal life.',
    tags: ['wildlife', 'nature', 'rainforest', 'biodiversity', 'heritage'],
    source: wikipedia('https://en.wikipedia.org/wiki/Sinharaja_Forest_Reserve'),
    classification: 'adapted', reviewedAt: '2026-11-28', reviewStatus: 'reviewed', version: 1 },
  { id: 'horton-plains-highlands', title: 'Horton Plains highland landscape', destination: 'Horton Plains', category: 'experience',
    summary: 'Horton Plains National Park protects high-elevation grassland and cloud forest in Sri Lanka’s Central Highlands, a World Heritage property.',
    tags: ['wildlife', 'nature', 'hiking', 'highlands', 'heritage'],
    source: wikipedia('https://en.wikipedia.org/wiki/Horton_Plains_National_Park'),
    classification: 'adapted', reviewedAt: '2026-11-28', reviewStatus: 'reviewed', version: 1 },
  { id: 'sri-lanka-monsoon-planning', title: 'Sri Lanka’s regional monsoon pattern', destination: 'Sri Lanka', category: 'guidance',
    summary: 'A Department of Meteorology study describes the southwest monsoon (May–September) as mainly affecting the southwest, while northeast monsoon showers (December–February) affect the east and northeast; the inter-monsoon periods can bring showers across the island. These are broad seasonal patterns, not a forecast, so check current local conditions before planning.',
    tags: ['weather', 'seasons', 'monsoon', 'trip planning', 'practical', 'climate'],
    source: officialReference('Sri Lanka Department of Meteorology, Sri Lanka Journal of Meteorology', 'https://www.meteo.gov.lk/images/sljom/preethika.pdf'),
    classification: 'original-summary', reviewedAt: '2026-11-28', reviewStatus: 'reviewed', version: 1 },
  { id: 'sri-lanka-protected-area-visiting', title: 'Visiting Sri Lanka’s protected areas responsibly', destination: 'Sri Lanka', category: 'guidance',
    summary: 'Sri Lanka’s protected areas are managed under different legal categories; national-park entry requires a permit and conditions, while strict natural reserves tightly limit visits. Check current Department of Wildlife Conservation requirements for the specific park before travelling.',
    tags: ['wildlife', 'nature', 'conservation', 'national park', 'responsible viewing', 'practical'],
    source: officialReference('Department of Wildlife Conservation, Protected Areas', 'https://www.dwc.gov.lk/?page_id=72'),
    classification: 'original-summary', reviewedAt: '2026-11-28', reviewStatus: 'reviewed', version: 1 },
  { id: 'sri-lanka-heritage-site-etiquette', title: 'Respectful visits to Sri Lankan heritage sites', destination: 'Sri Lanka', category: 'guidance',
    summary: 'At Sri Lankan heritage and religious sites, follow posted rules and staff guidance, treat sacred spaces respectfully, avoid touching monuments and wear clothing that covers shoulders and knees where requested.',
    tags: ['culture', 'heritage', 'customs', 'practical', 'temple etiquette', 'responsible travel'],
    source: officialReference('Central Cultural Fund, Heritage Sites visitor guidelines', 'https://ccf.gov.lk/heritage-sites/'),
    classification: 'original-summary', reviewedAt: '2026-11-28', reviewStatus: 'reviewed', version: 1 },
  { id: 'sri-lanka-rail-planning', title: 'Planning a train journey in Sri Lanka', destination: 'Sri Lanka', category: 'guidance',
    summary: 'Sri Lanka Railways publishes route timetables and service information; check the official schedule close to travel because this reference collection does not track current departures, disruptions or seat availability.',
    tags: ['transport', 'train', 'journey planning', 'practical', 'routes'],
    source: officialReference('Sri Lanka Railways, Train Schedule', 'https://www.railway.gov.lk/web/index.php?Itemid=0&id=1024&lang=en&option=com_content&view=article'),
    classification: 'original-summary', reviewedAt: '2026-11-28', reviewStatus: 'reviewed', version: 1 },
  { id: 'galle-unawatuna-coast-connection', title: 'Galle and the nearby Unawatuna coast', destination: 'Unawatuna', category: 'experience',
    summary: 'Unawatuna is a coastal destination near Galle, so travellers interested in both a historic town and a beach setting can consider them in the same south-coast itinerary; this does not imply a current route or travel time.',
    tags: ['beach', 'coast', 'nearby', 'trip planning', 'destination connection', 'heritage'],
    source: wikipedia('https://en.wikipedia.org/wiki/Unawatuna'),
    classification: 'adapted', reviewedAt: '2026-11-28', reviewStatus: 'reviewed', version: 1,
    relatedDestinations: ['Galle'] },
  { id: 'sri-lanka-cuisine-staples', title: 'Sri Lankan dishes to explore', destination: 'Sri Lanka', category: 'experience',
    summary: 'Sri Lankan dishes and staples include rice and curry, hoppers, string hoppers, pittu, lamprais, wattalapam and short eats. Sri Lanka Tourism describes hoppers as a pancake-like snack, string hoppers as steamed rice noodles and pittu as a flour-and-coconut mixture. This reference does not identify particular restaurants or verify current menus.',
    tags: ['food', 'cuisine', 'hoppers', 'hopper', 'string hoppers', 'pittu', 'rice and curry', 'lamprais', 'wattalapam', 'short eats'],
    source: officialReference('Sri Lanka Tourism, Food', 'https://www.srilanka.travel/culinary-tourism/food-range.php'),
    classification: 'original-summary', reviewedAt: '2026-11-30', reviewStatus: 'reviewed', version: 1,
    relatedDestinations: ['Colombo'] },
  { id: 'sri-lanka-romantic-highlands', title: 'Romantic Sri Lanka: central highlands itinerary', destination: 'Sri Lanka', category: 'experience',
    summary: 'Sri Lanka Tourism presents a romantic itinerary in the central highlands, featuring mountains, tea gardens, waterfalls and walking, with stops including Nuwara Eliya, Haputale and Kandy; its route description also mentions Ella nearby. This is an itinerary idea, not a ranking or a guarantee that a place, property or experience will be quiet, available or suitable for every couple.',
    tags: ['romantic', 'honeymoon', 'couples', 'central highlands', 'tea gardens', 'waterfalls', 'walking', 'scenery', 'trip planning'],
    source: officialReference('Sri Lanka Tourism, Romantic Sri Lanka', 'https://www.srilanka.travel/what-to-do/romantic-sri-lanka'),
    classification: 'original-summary', reviewedAt: '2026-11-30', reviewStatus: 'reviewed', version: 1,
    relatedDestinations: ['Ella', 'Nuwara Eliya', 'Haputale', 'Kandy'] },
];

/** Accepts an already resolved destination; it does not interpret intent or mutate conversation state. */
export class SriLankaKnowledgeService {
  findByDestination(destination: string, limit = 3): TravelKnowledgeItem[] {
    return this.retrieve({ destination, limit });
  }

  /** Structured requests come from an authoritative caller, never raw message routing. */
  retrieve(request: { destination: string; tags?: string[]; informationNeed?: string; limit?: number }): TravelKnowledgeItem[] {
    const normalize = (value: string) => value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
      .toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
    const normalized = normalize(request.destination);
    if (!normalized) return [];
    const tags = (request.tags ?? []).map(normalize).filter(Boolean);
    const needTerms = (request.informationNeed ?? '').split(/[^\p{L}\p{N}]+/u)
      .map(normalize).filter((word) => word.length > 2);
    const hasTravelMonth = needTerms.some((term) => ['january', 'february', 'march', 'april', 'may', 'june',
      'july', 'august', 'september', 'october', 'november', 'december'].includes(term));
    const tagAliases: Record<string, string[]> = {
      outdoors: ['hiking', 'nature', 'scenery', 'surfing', 'beach'],
      adventure: ['hiking', 'surfing', 'outdoors', 'wildlife'],
      history: ['heritage', 'archaeology', 'ancient', 'culture'],
      culture: ['heritage', 'temple', 'customs', 'history'],
      wildlife: ['nature', 'national park', 'conservation', 'responsible viewing'],
      season: ['seasons', 'monsoon', 'weather', 'climate'],
      seasons: ['season', 'monsoon', 'weather', 'climate'],
      beach: ['coast', 'marine', 'surfing'],
      transport: ['train', 'journey planning', 'routes'],
      nearby: ['nearby', 'destination connection'],
      food: ['cuisine', 'hoppers', 'string hoppers', 'pittu', 'rice and curry', 'lamprais', 'wattalapam', 'short eats'],
      cuisine: ['food', 'hoppers', 'string hoppers', 'pittu', 'rice and curry', 'lamprais', 'wattalapam'],
      romantic: ['honeymoon', 'couples', 'central highlands', 'tea gardens', 'waterfalls', 'scenery'],
      honeymoon: ['romantic', 'couples', 'central highlands', 'tea gardens', 'waterfalls', 'scenery'],
    };
    const expandedTags = new Set([...tags.flatMap((tag) => [tag, ...(tagAliases[tag] ?? [])]),
      ...(hasTravelMonth ? ['weather', 'seasons', 'climate'] : [])]);
    const limit = request.limit ?? 3;
    return ITEMS.map((item) => {
      const itemDestination = normalize(item.destination);
      const aliases = item.relatedDestinations ?? [];
      const matchesDestination = normalized === 'sri lanka' || itemDestination === normalized ||
        aliases.some((alias) => normalize(alias) === normalized);
      if (!matchesDestination) return { item, score: -1 };
      const itemTags = item.tags.map(normalize);
      const title = normalize(item.title);
      const summary = normalize(item.summary);
      const exactTopicScore = tags.filter((tag) => itemTags.some((candidate) => candidate.includes(tag) || tag.includes(candidate))).length;
      const aliasTopicScore = [...expandedTags].filter((tag) => !tags.includes(tag) &&
        itemTags.some((candidate) => candidate.includes(tag) || tag.includes(candidate))).length;
      const directNeedScore = needTerms.filter((term) => title.includes(term) || summary.includes(term)).length;
      const needTagScore = needTerms.filter((term) => itemTags.some((tag) => tag.includes(term))).length;
      // A direct match to what the traveller asked should beat a generic
      // country-level record that only matches broad topic aliases.
      const countryScopeScore = itemDestination === normalized ? 6 : 0;
      const dateContextScore = hasTravelMonth && item.id === 'sri-lanka-monsoon-planning' ? 12 : 0;
      return { item, score: exactTopicScore * 4 + aliasTopicScore + directNeedScore * 10 + needTagScore + countryScopeScore + dateContextScore };
    }).filter(({ score }) => score >= 0)
      .filter(({ item }) => !tags.length || expandedTags.size === 0 || expandedTags.size > 0 &&
        item.tags.map(normalize).some((candidate) => [...expandedTags].some((tag) => candidate.includes(tag) || tag.includes(candidate))))
      .sort((a, b) => b.score - a.score || a.item.id.localeCompare(b.item.id))
      .map(({ item }) => item)
      .slice(0, Math.max(0, Math.min(5, Math.floor(limit) || 0)))
      .map((item) => ({ ...item, tags: [...item.tags], source: { ...item.source }, ...(item.relatedDestinations ? { relatedDestinations: [...item.relatedDestinations] } : {}) }));
  }
}
