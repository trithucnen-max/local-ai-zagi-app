'use strict';

const gates = require('./gates');

const SHORT_ACK_RE = /^(?:da|vang|vang a|da vang|da a|ok|oke|okie|oki|okay|uh|u|um|uhm|hm|hmm|cam on|cam on a|cam on ban|cam on em|cam on anh|cam on chi|da cam on|thanks|thank you|tks|ty|roi|da roi|duoc|duoc a|ok em|ok anh|ok chi|ok ban|em ghi nhan|em ghi nhan a|da ghi nhan|ghi nhan|haha|hihi|hehe|kkk|huhu|toet|tuyet|hay qua|chuan|dung roi)$/;
const EMOJI_OR_PUNCT_RE = /^[\p{Emoji}\p{Extended_Pictographic}\s.,!…~+_=()\-:;'"❤❤️👍👌🙏😂🤣😊😍🥰👏🔥💯✨]+$/u;

/**
 * Smart Skip filter for trigger="all" mode: returns true for single stickers, emoji-only reactions, or short
 * acknowledgement messages ("Dạ", "Ok", "Vâng ạ", "Cảm ơn"...) that contain no question or media attachment.
 */
function isLowValueMessage(m) {
  if (!m) return true;
  const type = String(m.msg_type || 'text').toLowerCase();
  const text = String(m.text || '').trim();
  if (type === 'sticker' || (text === '[sticker]' && type !== 'photo' && type !== 'video' && type !== 'file')) return true;
  if (type !== 'text') return false;
  if (!text) return true;
  if (text.includes('?') || text.length > 32) return false;
  if (EMOJI_OR_PUNCT_RE.test(text)) return true;
  const norm = gates.strip(text).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!norm) return true;
  return SHORT_ACK_RE.test(norm);
}

/** A posted text as isOwn() compares it: trimmed, spaces collapsed. */
function ownText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
}

/** The question without the bot's name it was called by ("@itagent Logic ..." → "Logic ..."). */
function withoutMention(text, name) {
  if (!name) return text;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return String(text || '').replace(new RegExp(escaped, 'giu'), ' ').replace(/\s+/g, ' ').trim();
}

/** "01/12 17:21": when a message of the context was sent, in the machine's time. */
function shortTime(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const two = n => String(n).padStart(2, '0');
  return `${two(d.getDate())}/${two(d.getMonth() + 1)} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** Who wrote the message `m` quotes, as its quote box says (Telegram senderId, Zalo ownerId); '' when unknown. */
function quoteSender(m) {
  const q = m && m.quote && typeof m.quote === 'object' ? m.quote : null;
  return q ? String(q.senderId || q.ownerId || q.uidFrom || '') : '';
}

/** Rough title likeness: most words shared. */
function similar(a, b) {
  const wa = new Set(String(a).split(' ').filter(w => w.length > 2));
  const wb = new Set(String(b).split(' ').filter(w => w.length > 2));
  if (!wa.size || !wb.size) return false;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  return shared / Math.min(wa.size, wb.size) >= 0.6;
}

function summaryOfInputs(inputs) {
  return { images: inputs.images.length, frames: inputs.frames.length, files: inputs.files.length, notes: inputs.notes };
}

module.exports = {
  SHORT_ACK_RE,
  EMOJI_OR_PUNCT_RE,
  isLowValueMessage,
  ownText,
  withoutMention,
  shortTime,
  quoteSender,
  similar,
  summaryOfInputs,
};
