// MultiWA Gateway - What an outgoing message stores and sends (shared engine runtime)
// packages/engine-runtime/src/outbound-content.ts
//
// The content of each message type, built from a send's fields, and the JID its recipient stands for: the API's
// send endpoints and the worker's automation replies build them the same way.

import { normalizePhone } from '@multiwa/core';

/** A send's fields, as the send endpoints take them. */
type SendFields = Record<string, any>;

/** A contact card (vCard 3.0) for a contact message. */
export function vCard(contact: { name: string; phone: string; email?: string }): string {
  return [
    'BEGIN:VCARD',
    'VERSION:3.0',
    `FN:${contact.name}`,
    `TEL;type=CELL;type=VOICE;waid=${contact.phone.replace(/\D/g, '')}:${contact.phone}`,
    contact.email ? `EMAIL:${contact.email}` : '',
    'END:VCARD',
  ].filter(Boolean).join('\n');
}

/**
 * The JID a recipient stands for: a JID as it is (a group's @g.us too), else a phone number's digits at
 * s.whatsapp.net, a local 0 read as the default country code. Trimmed. The caller checks it first (isWhatsAppRecipient).
 */
export function recipientJid(to: string): string {
  const input = to.trim();
  return input.includes('@') ? input : `${normalizePhone(input)}@s.whatsapp.net`;
}

/** The content each message type stores and sends, from a send's fields. */
export const outboundContent = {
  text: (d: SendFields) => ({ text: d.text }),
  image: (d: SendFields) => ({ url: d.url, base64: d.base64, caption: d.caption, mimetype: d.mimetype || 'image/jpeg' }),
  video: (d: SendFields) => ({ url: d.url, base64: d.base64, caption: d.caption, mimetype: d.mimetype || 'video/mp4' }),
  // ptt: sent as a voice note
  audio: (d: SendFields) => ({ url: d.url, base64: d.base64, mimetype: d.mimetype || 'audio/mpeg', ptt: d.ptt || false }),
  document: (d: SendFields) => ({
    url: d.url,
    base64: d.base64,
    filename: d.filename,
    caption: d.caption,
    mimetype: d.mimetype || 'application/octet-stream',
  }),
  location: (d: SendFields) => ({ latitude: d.latitude, longitude: d.longitude, name: d.name, address: d.address }),
  // The first contact's name and phone too, for the engines that send one contact from them.
  contact: (d: SendFields) => ({
    contacts: (d.contacts || []).map((c: { name: string; phone: string; email?: string }) => ({ displayName: c.name, vcard: vCard(c) })),
    name: d.contacts?.[0]?.name,
    phone: d.contacts?.[0]?.phone,
  }),
  poll: (d: SendFields) => ({ question: d.question, options: d.options, allowMultipleAnswers: d.allowMultipleAnswers || false }),
};
