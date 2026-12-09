import { env } from '../config/environment.js';
import { getTextToSpeechService } from './TextToSpeechService.js';
import { splitWhatsAppText, type WhatsAppOutboundMessage } from './twilioOutboundService.js';
import { getConversationControlPlane } from '../orchestration/ConversationControlPlane.js';

export interface MetaResultActionIds { request: string; details: string }
type ResultActionIdentityIssuer = (userId: string, resultId: string) => Promise<MetaResultActionIds | null>;

interface SendMetaOptions {
  voice?: boolean;
  from?: string;
  shouldContinue?: () => boolean | Promise<boolean>;
  onProviderAccepted?: (messageId?: string) => Promise<void>;
  pendingSwitchButtons?: { confirm: string; decline: string };
}

export interface MetaRestaurantFlowInput {
  flowToken: string;
  location: string;
  dietaryRestrictions?: string;
}

const META_TEXT_LIMIT = 3500;
const META_CAPTION_LIMIT = 1024;
const META_CAROUSEL_MIN_CARDS = 2;
const META_CAROUSEL_MAX_CARDS = 10;
const META_CAROUSEL_CARD_BODY_LIMIT = 159;
const META_CAROUSEL_BODY_LIMIT = 1024;
const META_INTERACTIVE_BUTTON_BODY_LIMIT = 1024;

export class MetaWhatsAppOutboundService {
  constructor(private readonly issueResultActions: ResultActionIdentityIssuer = (userId, resultId) =>
    getConversationControlPlane().issueResultActionIdentities(userId, resultId)) {}

  async sendRestaurantPreferenceFlow(
    to: string,
    input: MetaRestaurantFlowInput
  ): Promise<boolean> {
    if (!env.meta.restaurantFlowId) return false;

    return this.sendMessage({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: toMetaRecipient(to),
      type: 'interactive',
      interactive: {
        type: 'flow',
        body: {
          text: 'A few quick dining preferences will help me find safer, more relevant options.',
        },
        footer: {
          text: 'Allergies must be confirmed before a reservation request.',
        },
        action: {
          name: 'flow',
          parameters: {
            flow_message_version: '3',
            flow_token: input.flowToken,
            flow_id: env.meta.restaurantFlowId,
            flow_cta: 'Set dining preferences',
            flow_action: 'navigate',
            flow_action_payload: {
              screen: 'RESTAURANT_PREFERENCES',
              data: {
                location: input.location,
                dietary_restrictions: input.dietaryRestrictions ?? '',
              },
            },
          },
        },
      },
    }, 'restaurant_flow');
  }

  async sendWhatsAppText(to: string, body: string): Promise<boolean> {
    return this.sendGuardedText(to, body);
  }

  private async sendGuardedText(
    to: string, body: string, shouldContinue?: () => boolean | Promise<boolean>,
    onProviderAccepted?: (messageId?: string) => Promise<void>
  ): Promise<boolean> {
    const parts = splitWhatsAppText(body, META_TEXT_LIMIT);
    if (!parts.length) return false;
    for (const [index, part] of parts.entries()) {
      if (shouldContinue && !(await shouldContinue())) return false;
      const sent = await this.sendTextMessage(to, part,
        index === parts.length - 1 ? onProviderAccepted : undefined);
      if (!sent) return false;
    }
    return true;
  }

  async sendWhatsAppMessages(
    to: string,
    messages: WhatsAppOutboundMessage[],
    options: SendMetaOptions = {}
  ): Promise<boolean> {
    if (messages.length === 0) {
      return false;
    }

    if (options.shouldContinue && !(await options.shouldContinue())) return false;

    const carouselSent = await this.trySendCarouselMessage(to, messages);
    if (carouselSent) {
      if (options.voice) {
        const voiceText = messages.map((message) => message.body).join('\n\n');
        if (!options.shouldContinue || await options.shouldContinue()) {
          return (await this.sendVoiceReply(to, voiceText)) || carouselSent;
        }
      }

      return true;
    }

    const buttonResult = await this.trySendResultButtonMessages(to, messages, options.shouldContinue);
    if (buttonResult === 'sent') {
      if (options.voice) {
        const voiceText = messages.map((message) => message.body).join('\n\n');
        if (!options.shouldContinue || await options.shouldContinue()) {
          return (await this.sendVoiceReply(to, voiceText)) || true;
        }
      }
      return true;
    }
    // Once a native result-button message has been attempted, do not send a
    // second text/image copy after provider failure. That could create a
    // duplicate result batch and confusing stale buttons.
    if (buttonResult === 'failed') return false;

    let sentAny = false;
    for (const message of messages) {
      if (options.shouldContinue && !(await options.shouldContinue())) break;
      const sent =
        message.mediaUrl && isPublicHttpsUrl(message.mediaUrl)
          ? await this.sendImageWithTextFallback(to, message.mediaUrl, message.body, options.shouldContinue)
          : await this.sendGuardedText(to, message.body, options.shouldContinue);
      sentAny = sentAny || sent;
    }

    if (options.voice) {
      const voiceText = messages.map((message) => message.body).join('\n\n');
      if (!options.shouldContinue || await options.shouldContinue()) {
        sentAny = (await this.sendVoiceReply(to, voiceText)) || sentAny;
      }
    }

    return sentAny;
  }

  async sendWhatsAppReply(to: string, body: string, options: SendMetaOptions = {}): Promise<boolean> {
    if (options.shouldContinue && !(await options.shouldContinue())) return false;
    const buttons = options.pendingSwitchButtons;
    const textSent = buttons
      ? await this.sendMessage({
          messaging_product: 'whatsapp', recipient_type: 'individual', to: toMetaRecipient(to), type: 'interactive',
          interactive: { type: 'button', body: { text: truncateText(body, META_INTERACTIVE_BUTTON_BODY_LIMIT) },
            action: { buttons: [
              { type: 'reply', reply: { id: buttons.confirm, title: 'Yes, switch' } },
              { type: 'reply', reply: { id: buttons.decline, title: 'Keep current' } },
            ] } },
        }, 'pending_switch_confirmation', options.onProviderAccepted)
      : await this.sendGuardedText(to, body, options.shouldContinue, options.onProviderAccepted);

    if (!options.voice) {
      return textSent;
    }

    if (options.shouldContinue && !(await options.shouldContinue())) return textSent;
    return (await this.sendVoiceReply(to, body)) || textSent;
  }

  isConfigured(): boolean {
    return Boolean(env.meta.accessToken && env.meta.phoneNumberId);
  }

  private async sendTextMessage(to: string, text: string,
    onProviderAccepted?: (messageId?: string) => Promise<void>): Promise<boolean> {
    return this.sendMessage({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: toMetaRecipient(to),
      type: 'text',
      text: {
        preview_url: true,
        body: text,
      },
    }, 'message', onProviderAccepted);
  }

  private async sendImageWithTextFallback(
    to: string,
    mediaUrl: string,
    caption: string,
    shouldContinue?: () => boolean | Promise<boolean>
  ): Promise<boolean> {
    if (shouldContinue && !(await shouldContinue())) return false;
    const captionParts = splitWhatsAppText(caption, META_CAPTION_LIMIT);
    const imageSent = await this.sendMessage({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: toMetaRecipient(to),
      type: 'image',
      image: {
        link: mediaUrl,
        caption: captionParts[0] || undefined,
      },
    });

    if (imageSent) {
      let sentAny = true;
      for (const extraCaptionPart of captionParts.slice(1)) {
        sentAny = (await this.sendGuardedText(to, extraCaptionPart, shouldContinue)) || sentAny;
      }
      return sentAny;
    }

    return this.sendGuardedText(to, caption, shouldContinue);
  }

  private async trySendCarouselMessage(
    to: string,
    messages: WhatsAppOutboundMessage[]
  ): Promise<boolean> {
    const [intro, ...cards] = messages;
    const carouselCards = cards.filter((message) => isPublicHttpsUrl(message.mediaUrl));
    const canUseCarousel =
      Boolean(intro?.body) &&
      carouselCards.length === cards.length &&
      carouselCards.length >= META_CAROUSEL_MIN_CARDS &&
      carouselCards.length <= META_CAROUSEL_MAX_CARDS;

    if (!canUseCarousel) {
      return false;
    }

    const actionIds = await Promise.all(carouselCards.map(message => message.resultId
      ? this.issueResultActions(to, message.resultId).catch(() => null)
      : Promise.resolve(null)));
    // Never emit the former unbound `book 1` / `details 1` callback IDs from a
    // carousel. Without a current server-bound identity, use the text fallback.
    if (actionIds.some(ids => !ids)) return false;

    const response = await this.sendMessage(
      {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: toMetaRecipient(to),
        type: 'interactive',
        interactive: {
          type: 'carousel',
          body: {
            text: truncateText(intro.body, META_CAROUSEL_BODY_LIMIT),
          },
          action: {
            cards: carouselCards.map((message, index) => {
              const isQuoteRequest = /request operator quote/i.test(message.body);
              return {
                type: 'button',
                card_index: index,
                header: {
                  type: 'image',
                  image: {
                    link: message.mediaUrl,
                  },
                },
                body: {
                  text: buildCarouselCardBody(message.body),
                },
                action: {
                  buttons: buildCarouselButtons(message, isQuoteRequest, actionIds[index]!),
                },
              };
            }),
          },
        },
      },
      'carousel'
    );

    if (!response) {
      console.warn('[MetaWhatsAppOutboundService] Carousel send failed; falling back to regular messages');
    }

    return response;
  }

  /** Use native WhatsApp reply buttons when a result batch cannot use the
   * carousel (for example a single result or results without public images).
   * Action IDs are still issued by ControlPlane and are bound to the exact
   * current result/workflow revision. */
  private async trySendResultButtonMessages(
    to: string,
    messages: WhatsAppOutboundMessage[],
    shouldContinue?: () => boolean | Promise<boolean>
  ): Promise<'sent' | 'unavailable' | 'failed'> {
    const hasIntro = messages.length > 1 && !messages[0]?.resultId;
    const intro = hasIntro ? messages[0] : undefined;
    const cards = hasIntro ? messages.slice(1) : messages;
    if (cards.length < 1 || cards.length > META_CAROUSEL_MAX_CARDS ||
        cards.some(card => !card.resultId)) return 'unavailable';

    const actionIds = await Promise.all(cards.map(card =>
      this.issueResultActions(to, card.resultId!).catch(() => null)));
    if (actionIds.some(ids => !ids)) return 'unavailable';

    if (intro?.body && shouldContinue && !(await shouldContinue())) return 'failed';
    if (intro?.body && !(await this.sendGuardedText(to, intro.body, shouldContinue))) return 'failed';

    for (const [index, card] of cards.entries()) {
      if (shouldContinue && !(await shouldContinue())) return 'failed';
      const ids = actionIds[index]!;
      const isDiscoveryOnly = /discovery suggestion only/i.test(card.body);
      const buttons: Array<Record<string, unknown>> = isDiscoveryOnly
        ? [{ type: 'reply', reply: { id: ids.details, title: 'Details' } }]
        : [{ type: 'reply', reply: {
            id: ids.request,
            title: /request operator quote/i.test(card.body) ? 'Request Quote' : 'Choose',
          } }];
      if (!isDiscoveryOnly) buttons.push({ type: 'reply', reply: { id: ids.details, title: 'Details' } });
      const payload: Record<string, unknown> = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: toMetaRecipient(to),
        type: 'interactive',
        interactive: {
          type: 'button',
          body: { text: buildInteractiveResultBody(card) },
          action: { buttons },
        },
      };
      if (isPublicHttpsUrl(card.mediaUrl)) {
        (payload.interactive as Record<string, unknown>).header = {
          type: 'image', image: { link: card.mediaUrl },
        };
      }
      if (!(await this.sendMessage(payload, 'result_buttons'))) return 'failed';
    }
    return 'sent';
  }

  private async sendVoiceReply(to: string, text: string): Promise<boolean> {
    try {
      const audio = await getTextToSpeechService().synthesize(text);
      if (!audio?.mediaUrl) {
        return false;
      }

      return this.sendMessage({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: toMetaRecipient(to),
        type: 'audio',
        audio: {
          link: audio.mediaUrl,
        },
      });
    } catch (error) {
      console.error('[MetaWhatsAppOutboundService] TTS failed after text message was sent:', error);
      return false;
    }
  }

  private async sendMessage(
    payload: Record<string, unknown>,
    label = 'message',
    onProviderAccepted?: (messageId?: string) => Promise<void>
  ): Promise<boolean> {
    if (!this.isConfigured()) {
      console.warn('[MetaWhatsAppOutboundService] Meta WhatsApp is not configured; skipping message');
      return false;
    }

    const response = await fetch(
      `${this.graphBaseUrl()}/${encodeURIComponent(env.meta.phoneNumberId || '')}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.meta.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      }
    );

    if (!response.ok) {
      console.error(
        `[MetaWhatsAppOutboundService] Failed to send WhatsApp ${label}: ${response.status} ${await response.text()}`
      );
      return false;
    }

    if (onProviderAccepted) {
      const receipt = await response.json().catch(() => ({})) as { messages?: Array<{ id?: string }> };
      await onProviderAccepted(receipt.messages?.[0]?.id);
    }
    return true;
  }

  private graphBaseUrl(): string {
    return `https://graph.facebook.com/${env.meta.apiVersion}`;
  }
}

function buildCarouselButtons(
  message: WhatsAppOutboundMessage,
  isQuoteRequest: boolean,
  actionIds: MetaResultActionIds
): Array<Record<string, unknown>> {
  const smartViewUrl = extractBoundSmartViewUrl(message.body);
  const social = message.socialLinks?.find((link) => isPublicHttpsUrl(link.url));
  const isDiscoveryOnly = /discovery suggestion only/i.test(message.body);
  const primary = isDiscoveryOnly
    ? {
        type: 'quick_reply',
        quick_reply: { id: actionIds.details, title: 'Details' },
      }
    : {
        type: 'quick_reply',
        quick_reply: {
          id: actionIds.request,
          title: isQuoteRequest ? 'Request Quote' : 'Choose',
        },
      };

  if (smartViewUrl || social) {
    const link = smartViewUrl ?? social!.url;
    return [
      primary,
      {
        type: 'url',
        url: {
          link,
          title: smartViewUrl ? 'Open YANA' : social!.platform === 'instagram' ? '📷 Instagram' : '🔵 Facebook',
        },
      },
    ];
  }

  if (isDiscoveryOnly) return [primary];
  return [
    primary,
    {
      type: 'quick_reply',
        quick_reply: { id: actionIds.details, title: 'Details' },
    },
  ];
}

function extractBoundSmartViewUrl(body: string): string | undefined {
  const line = body.split('\n').map(value => value.trim()).find(value => /^Smart view:/i.test(stripEmoji(value)));
  if (!line) return undefined;
  const match = line.match(/https:\/\/[^\s]+/i);
  if (!match) return undefined;
  try {
    const url = new URL(match[0]);
    const segments = url.pathname.split('/').filter(Boolean);
    if (url.protocol !== 'https:' || segments.length !== 3 || segments[0] !== 'places' ||
        segments[1] !== 'smart' || !segments[2] || !url.searchParams.get('selection')) return undefined;
    return url.toString();
  } catch { return undefined; }
}

function toMetaRecipient(value: string): string {
  return value.replace(/^whatsapp:/, '').replace(/[^\d]/g, '');
}

function isPublicHttpsUrl(value?: string): value is string {
  return typeof value === 'string' && /^https:\/\//i.test(value);
}

function buildCarouselCardBody(body: string): string {
  const cleanedLines = body
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !/^Smart view:/i.test(stripEmoji(line)))
    .filter((line) => !/^View on Google Maps:/i.test(stripEmoji(line)))
    .filter((line) => !/^Map:/i.test(stripEmoji(line)))
    .filter((line) => !/^Book now:/i.test(stripEmoji(line)))
    .filter((line) => !/^More info:/i.test(stripEmoji(line)));

  const title = cleanedLines.find((line) => /^\d+\.\s*/.test(stripEmoji(line)));
  const rating = extractField(cleanedLines, 'Rating');
  const price =
    extractField(cleanedLines, 'Returned total') ??
    extractField(cleanedLines, 'Price signal') ??
    extractField(cleanedLines, 'Price level') ??
    extractField(cleanedLines, 'Estimated price');
  const quoteStatus = extractField(cleanedLines, 'Quote status');
  const requestStatus = extractField(cleanedLines, 'Status');
  const category = extractField(cleanedLines, 'Category');
  const room = extractField(cleanedLines, 'Room');
  const mealPlan = extractField(cleanedLines, 'Meal plan');
  const cancellation = extractField(cleanedLines, 'Cancellation');
  const registration = extractField(cleanedLines, 'Sri Lanka Tourism registration');
  const cuisine = extractField(cleanedLines, 'Cuisine');
  const vehicle = extractField(cleanedLines, 'Vehicle');
  const capacity = extractField(cleanedLines, 'Capacity') ?? extractField(cleanedLines, 'Suggested capacity');
  const duration = extractField(cleanedLines, 'Estimated duration') ?? extractField(cleanedLines, 'Duration status');
  const location = extractField(cleanedLines, 'Location') ?? extractField(cleanedLines, 'Address');
  const reason = extractField(cleanedLines, 'Why Yana picked it');

  const compactLines = [
    title ? `${detectCardEmoji(body)} ${truncateText(stripEmoji(title), 39)}` : undefined,
    requestStatus ? `ℹ️ ${truncateText(requestStatus, 51)}` : undefined,
    rating ? `⭐ ${truncateText(rating, 30)}` : undefined,
    price ? `💰 ${truncateText(price, 27)}` : undefined,
    quoteStatus ? `💬 ${truncateText(quoteStatus, 42)}` : undefined,
    room ? `🛏️ ${truncateText(room, 30)}` : undefined,
    mealPlan ? `🍽️ ${truncateText(mealPlan, 24)}` : undefined,
    cancellation ? `↩️ ${truncateText(cancellation, 20)}` : undefined,
    registration ? `✅ ${truncateText(registration, 28)}` : undefined,
    vehicle ? `🚘 ${truncateText(vehicle, 34)}` : undefined,
    capacity ? `👥 ${truncateText(capacity, 22)}` : undefined,
    duration ? `⏱️ ${truncateText(duration, 30)}` : undefined,
    category ? `🎯 ${truncateText(category, 32)}` : cuisine ? `🍜 ${truncateText(cuisine, 32)}` : undefined,
    location ? `📍 ${truncateText(compactLocation(location), 34)}` : undefined,
    reason ? `✨ ${truncateText(compactReason(reason), 42)}` : undefined,
  ].filter((line): line is string => typeof line === 'string' && line.trim().length > 0);

  return truncateText(compactLines.join('\n'), META_CAROUSEL_CARD_BODY_LIMIT);
}

function buildInteractiveResultBody(message: WhatsAppOutboundMessage): string {
  const body = message.body;
  const label = (line: string) => line.replace(/[\u2139\uFE0F]/gu, '').normalize('NFKD').replace(/\p{M}/gu, '')
    .replace(/^[^\p{L}\p{N}]+/u, '').trimStart();
  const hasBoundSmartView = Boolean(extractBoundSmartViewUrl(body));
  const lines = body.split('\n').map(line => line.trim()).filter(Boolean)
    .filter(line => hasBoundSmartView || !/^Smart view:/i.test(label(line)))
    .filter(line => !/^View on Google Maps:/i.test(label(line)))
    .filter(line => !/^Map:/i.test(label(line)))
    .filter(line => !/^Book now:/i.test(label(line)))
    .filter(line => !/^More info:/i.test(label(line)))
    .map(line => line.replace(/^\*(.*)\*$/, '$1'));
  const social = message.socialLinks?.find(link => isPublicHttpsUrl(link.url));
  if (social) lines.push(`${social.platform === 'instagram' ? 'Instagram' : 'Facebook'}: ${social.url}`);
  const compact = lines.join('\n');
  return truncateText(compact || 'Choose an action for this travel result.', META_INTERACTIVE_BUTTON_BODY_LIMIT);
}

function detectCardEmoji(body: string): string {
  if (body.includes('🏨')) return '🏨';
  if (body.includes('🍽️')) return '🍽️';
  if (body.includes('🧭')) return '🧭';
  if (body.includes('🚗') || body.includes('🚘')) return '🚗';
  return '✨';
}

function extractField(lines: string[], label: string): string | undefined {
  const pattern = new RegExp(`^${escapeRegExp(label)}\\s*:\\s*(.+)$`, 'i');
  for (const line of lines) {
    const match = stripEmoji(line).match(pattern);
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  return undefined;
}

function compactLocation(value: string): string {
  const parts = value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);

  if (parts.length <= 2) {
    return value;
  }

  return parts.slice(0, 2).join(', ');
}

function compactReason(value: string): string {
  const lower = value.toLowerCase();
  if (lower.includes('rating') || lower.includes('review')) {
    return 'Strong reviews + location';
  }
  if (lower.includes('cuisine') || lower.includes('dining')) {
    return 'Matches your dining style';
  }
  if (lower.includes('experience') || lower.includes('destination')) {
    return 'Matches your trip style';
  }
  if (lower.includes('capacity') || lower.includes('luggage') || lower.includes('journey')) {
    return 'Fits guests + luggage';
  }
  return value;
}

function truncateText(value: string, limit: number): string {
  if (value.length <= limit) {
    return value;
  }

  return `${value.slice(0, Math.max(0, limit - 3)).trimEnd()}...`;
}

function stripEmoji(value: string): string {
  return value.replace(/^[^\p{L}\p{N}]+/u, '').trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

let metaWhatsAppOutboundServiceInstance: MetaWhatsAppOutboundService | null = null;

export function getMetaWhatsAppOutboundService(): MetaWhatsAppOutboundService {
  if (!metaWhatsAppOutboundServiceInstance) {
    metaWhatsAppOutboundServiceInstance = new MetaWhatsAppOutboundService();
  }

  return metaWhatsAppOutboundServiceInstance;
}

export function initMetaWhatsAppOutboundService(
  service = new MetaWhatsAppOutboundService()
): MetaWhatsAppOutboundService {
  metaWhatsAppOutboundServiceInstance = service;
  return service;
}
