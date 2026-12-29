'use strict';
/**
 * Natural Vietnamese schedule parser for `/nhac` and lightweight implicit task detector for bound conversations.
 *
 * Supported `/nhac` forms (examples):
 *  - "15:00 gửi bảng giá cho chị Hiền" / "15h30 họp nhóm" / "9h gọi khách"
 *  - "30p kiểm tra đơn ship" / "45 phút nữa gọi lại" / "2h nữa check kho" / "2 tiếng nữa ..."
 *  - "mai 9:00 quay video gối cổ" / "ngày mai 14h30 ..." / "mốt 10h ..."
 *  - "chiều 15h gửi file" / "tối 20h30 quẹt bảo hiểm" / "sáng mai 8h30 ..."
 *  - "thứ 6 16:00 kiểm tra tồn kho" / "cn 9h tổng kết"
 *  - "30/12 10:00 đối soát thuế GTGT" / "05/01/2027 09:00 ..."
 */

function stripAccents(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[đĐ]/g, 'd').toLowerCase();
}

function parseClockToken(hStr, mStr, dayPeriod = '') {
  let h = Number(hStr);
  const m = mStr ? Number(mStr) : 0;
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) return null;
  if ((dayPeriod === 'chieu' || dayPeriod === 'toi') && h >= 1 && h <= 11) h += 12;
  if (dayPeriod === 'dem' && h === 12) h = 0;
  return { h, m };
}

/**
 * Parses `/nhac <raw>` relative to `nowMs`.
 * @param {string} raw
 * @param {number} [nowMs]
 * @returns {{ dueAt: number, title: string } | null}
 */
function parseReminderInput(raw, nowMs = Date.now()) {
  const input = String(raw || '').trim();
  if (!input) return null;

  // 1. Relative duration at start: "30p ...", "30 phút [nữa] ...", "2h nữa ...", "2 tiếng [nữa] ...", "1 giờ 30 phút nữa ..."
  const relHm = /^(\d{1,2})\s*(?:h|g|gio|giờ|tieng|tiếng)\s*(\d{1,2})\s*(?:p|ph|phut|phút)?(?:\s+n[uữ]a)?[\s,:-]+([\s\S]+)$/i.exec(input);
  if (relHm) {
    const mins = Number(relHm[1]) * 60 + Number(relHm[2]);
    const title = relHm[3].trim();
    if (mins > 0 && title) return { dueAt: nowMs + mins * 60_000, title };
  }

  const relMin = /^(\d{1,4})\s*(?:p|ph|phut|phút)(?:\s+n[uữ]a)?[\s,:-]+([\s\S]+)$/i.exec(input);
  if (relMin) {
    const mins = Number(relMin[1]);
    const title = relMin[2].trim();
    if (mins > 0 && title) return { dueAt: nowMs + mins * 60_000, title };
  }

  // Note: "2h nữa ..." or "2 tiếng [nữa] ..." is relative; bare "15h ..." without "nữa/tiếng" is a clock time below.
  const relHour = /^(\d{1,3})\s*(?:(?:tieng|tiếng)(?:\s+n[uữ]a)?|(?:h|g|gio|giờ)\s+n[uữ]a)[\s,:-]+([\s\S]+)$/i.exec(input);
  if (relHour) {
    const hrs = Number(relHour[1]);
    const title = relHour[2].trim();
    if (hrs > 0 && title) return { dueAt: nowMs + hrs * 3600_000, title };
  }

  const base = new Date(nowMs);
  let targetDate = new Date(base.getFullYear(), base.getMonth(), base.getDate());
  let explicitDay = false;
  let dayPeriod = '';
  let rest = input;

  // 2. Optional leading date / day prefix
  const prefixPatterns = [
    // Explicit dd/MM[/yyyy] [lúc]
    {
      re: /^(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?(?:\s+l[uú]c)?\s+([\s\S]+)$/i,
      apply: m => {
        const d = Number(m[1]);
        const mo = Number(m[2]) - 1;
        let y = m[3] ? Number(m[3]) : base.getFullYear();
        if (y < 100) y += 2000;
        const candidate = new Date(y, mo, d);
        if (!m[3] && candidate.getTime() + 86400_000 < nowMs) candidate.setFullYear(y + 1);
        targetDate = candidate;
        explicitDay = true;
        rest = m[4].trim();
      },
    },
    // "[sáng|trưa|chiều|tối] [ngày] mai | mốt | hôm nay" or "mai [sáng|chiều|tối]"
    {
      re: /^(?:(s[aá]ng|tr[uư]a|chi[eề]u|t[oố]i|[dđ][eê]m)\s+)?(?:(h[oô]m\s*nay|ng[aà]y\s*mai|mai|ng[aà]y\s*kia|m[oố]t)\s+)?(?:(s[aá]ng|tr[uư]a|chi[eề]u|t[oố]i|[dđ][eê]m)\s+)?(?:l[uú]c\s+)?(?=\d{1,2}(?:[:hHgG]|\s*(?:gi[oờ])))([\s\S]+)$/i,
      apply: m => {
        const p1 = stripAccents(m[1] || m[3] || '');
        const dayWord = stripAccents(m[2] || '').replace(/\s+/g, ' ');
        if (p1) dayPeriod = p1;
        if (dayWord === 'mai' || dayWord === 'ngay mai') {
          targetDate.setDate(targetDate.getDate() + 1);
          explicitDay = true;
        } else if (dayWord === 'mot' || dayWord === 'ngay kia') {
          targetDate.setDate(targetDate.getDate() + 2);
          explicitDay = true;
        } else if (dayWord === 'hom nay') {
          explicitDay = true;
        }
        rest = m[4].trim();
      },
    },
    // Weekday: "thứ 2..7" / "chủ nhật" / "cn"
    {
      re: /^(?:(th[uứ]\s*[2-7]|t[2-7]|ch[uủ]\s*nh[aậ]t|cn))\s+(?:(s[aá]ng|tr[uư]a|chi[eề]u|t[oố]i)\s+)?(?:l[uú]c\s+)?([\s\S]+)$/i,
      apply: m => {
        const w = stripAccents(m[1]).replace(/\s+/g, '');
        if (m[2]) dayPeriod = stripAccents(m[2]);
        const targetDow = (w === 'cn' || w === 'chunhat') ? 0 : Number(w.slice(-1)) - 1;
        const curDow = targetDate.getDay();
        let diff = (targetDow - curDow + 7) % 7;
        if (diff === 0) diff = 7;
        targetDate.setDate(targetDate.getDate() + diff);
        explicitDay = true;
        rest = m[3].trim();
      },
    },
  ];

  for (const pat of prefixPatterns) {
    const m = pat.re.exec(rest);
    if (m) { pat.apply(m); break; }
  }

  // 3. Clock time at start of `rest`: "15:00 ...", "15h30 ...", "9h ...", "10h tối nay ..."
  const clockRe = /^(\d{1,2})(?:[:hHgG](\d{1,2})?|\s*gi[oờ](?:\s*(\d{1,2})\s*(?:p|ph[uú]t)?)?)(?:\s*(s[aá]ng|tr[uư]a|chi[eề]u|t[oố]i|[dđ][eê]m)(?:\s+(nay|mai))?)?[\s,:-]+([\s\S]+)$/i;
  const cm = clockRe.exec(rest);
  if (cm) {
    const period = cm[4] ? stripAccents(cm[4]) : dayPeriod;
    const trailingDay = cm[5] ? stripAccents(cm[5]) : '';
    if (!explicitDay && trailingDay === 'mai') {
      targetDate.setDate(targetDate.getDate() + 1);
      explicitDay = true;
    } else if (!explicitDay && trailingDay === 'nay') {
      explicitDay = true;
    }
    const hm = parseClockToken(cm[1], cm[2] || cm[3] || '0', period);
    const title = cm[6].trim();
    if (!hm || !title) return null;
    const due = new Date(targetDate.getFullYear(), targetDate.getMonth(), targetDate.getDate(), hm.h, hm.m, 0, 0);
    if (!explicitDay && due.getTime() <= nowMs + 15_000) {
      due.setDate(due.getDate() + 1);
    }
    if (due.getTime() <= nowMs) return null;
    return { dueAt: due.getTime(), title };
  }

  // 4. Shorthand "mai <việc>" / "chiều nay <việc>" / "tối nay <việc>" without explicit hour
  const defaultSlotRe = /^(s[aá]ng\s*mai|chi[eề]u\s*nay|chi[eề]u\s*mai|t[oố]i\s*nay|t[oố]i\s*mai|ng[aà]y\s*mai|mai)[\s,:-]+([\s\S]+)$/i;
  const dm = defaultSlotRe.exec(input);
  if (dm) {
    const slot = stripAccents(dm[1]).replace(/\s+/g, ' ');
    const title = dm[2].trim();
    if (!title) return null;
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate());
    let hour = 9;
    if (slot.includes('mai')) d.setDate(d.getDate() + 1);
    if (slot.startsWith('chieu')) hour = 14;
    else if (slot.startsWith('toi')) hour = 20;
    d.setHours(hour, 0, 0, 0);
    if (d.getTime() <= nowMs) d.setDate(d.getDate() + 1);
    return { dueAt: d.getTime(), title };
  }

  return null;
}

function formatTimeVi(ms) {
  const d = new Date(ms);
  const two = n => String(n).padStart(2, '0');
  return `${two(d.getHours())}:${two(d.getMinutes())} ${two(d.getDate())}/${two(d.getMonth() + 1)}/${d.getFullYear()}`;
}

// Action verbs + request/deadline markers (matched on accent-stripped text so \b word boundaries work cleanly in JS).
const ACTION_VERB_ASCII_RE = /\b(giao|gui|cam|lay|lam|quay|dung|kiem tra|cap nhat|bao gia|goi|dat|ship|chuyen|thanh toan|quet|in|ky|soan|chot|mua|sua|up|dang|nhac|doi soat)\b/;
const REQUEST_CUE_ASCII_RE = /\b(nhe|nha|giup|ho|nho|dung quen|han|deadline|chieu nay|toi nay|sang mai|ngay mai|chieu mai|sang thang|cuoi ngay|cho em|cho chi|cho anh|truoc\s+\d{1,2}[h:])\b/;

/**
 * Lightweight zero-token detector for implicit tasks in internal/family/project conversations.
 * Returns a clean suggested task title (<= 140 chars) or null if the message is ordinary chatter.
 */
function detectImplicitTask(message) {
  if (!message) return null;
  const raw = String(message.text || '').trim();
  if (!raw || raw.length < 12 || raw.length > 500) return null;
  if (raw.startsWith('/') || raw.startsWith('🤖')) return null;
  const ascii = stripAccents(raw);
  // Pure questions ("... không?", "... chưa?", "... gì?") are inquiries, not task assignments.
  if (/\?\s*$/.test(raw) || /\b(sao roi|duoc khong|co biet|o dau|la gi|ko|khong)\s*$/.test(ascii)) return null;
  if (!ACTION_VERB_ASCII_RE.test(ascii) || !REQUEST_CUE_ASCII_RE.test(ascii)) return null;
  const firstLine = raw.split(/\r?\n/)[0].replace(/\s+/g, ' ').trim();
  return firstLine.slice(0, 140);
}

/** Parses `/tomtat [arg]` into `{ limit, sinceMs }` (e.g. "2h", "24h", "80", or empty = 40 messages). */
function parseSummaryArgs(raw, nowMs = Date.now()) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return { limit: 40, sinceMs: 0, label: '40 tin gần nhất' };
  const hm = /^(\d{1,3})\s*(?:h|g|gio|giờ)$/.exec(s);
  if (hm) {
    const hrs = Math.min(168, Math.max(1, Number(hm[1])));
    return { limit: 120, sinceMs: nowMs - hrs * 3600_000, label: `${hrs} giờ qua` };
  }
  const mm = /^(\d{1,3})\s*(?:p|ph|phut|phút)$/.exec(s);
  if (mm) {
    const mins = Math.min(1440, Math.max(5, Number(mm[1])));
    return { limit: 100, sinceMs: nowMs - mins * 60_000, label: `${mins} phút qua` };
  }
  const nm = /^(\d{1,3})(?:\s*tin)?$/.exec(s);
  if (nm) {
    const n = Math.min(150, Math.max(5, Number(nm[1])));
    return { limit: n, sinceMs: 0, label: `${n} tin gần nhất` };
  }
  if (s === 'hom nay' || s === 'hôm nay' || s === 'today') {
    const d = new Date(nowMs);
    d.setHours(0, 0, 0, 0);
    return { limit: 150, sinceMs: d.getTime(), label: 'hôm nay' };
  }
  return { limit: 40, sinceMs: 0, label: '40 tin gần nhất' };
}

module.exports = { parseReminderInput, formatTimeVi, detectImplicitTask, parseSummaryArgs };
