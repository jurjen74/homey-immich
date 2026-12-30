'use strict';

// 2026-12-30, 2026-12-30T16:28, 2026-12-30 16:28:05.123Z, 2026-12-30T16:28:05+01:00
const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i;
// 30-12-2026 and 30-12-2026 16:28 — the day-first format Homey uses for dates.
const DMY = /^(\d{1,2})-(\d{1,2})-(\d{4})(?:[T ,]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;
// Unix time in seconds or milliseconds.
const EPOCH = /^\d{9,13}(?:\.\d+)?$/;

const EXTENSIONS = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/avif': 'avif',
};

// How far `timeZone` is ahead of UTC at the instant `ms`, in milliseconds.
function zoneOffsetMs(ms, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(ms));
  const p = {};
  for (const { type, value } of parts) p[type] = Number(value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

// The instant at which clocks in `timeZone` show the wall time `wallMs` (given
// as if it were UTC). Falls back to reading it as UTC for an unknown zone.
function wallTimeToUtc(wallMs, timeZone) {
  if (!timeZone) return wallMs;
  try {
    const guess = wallMs - zoneOffsetMs(wallMs, timeZone);
    // Second pass settles times close to a daylight-saving change.
    return wallMs - zoneOffsetMs(guess, timeZone);
  } catch {
    return wallMs;
  }
}

// Reads the date a user put in the upload card's "date taken" field, usually
// through a tag. Accepts ISO 8601, day-first dd-mm-yyyy [hh:mm[:ss]] and Unix
// time; a date without a UTC offset is read as local time in `timeZone`.
// Returns a Date, or null when the value is empty or not understood.
function parseTakenAt(value, timeZone) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text) return null;

  if (EPOCH.test(text)) {
    const n = Number(text);
    return new Date(n < 1e11 ? n * 1000 : n);
  }

  let year;
  let month;
  let day;
  let hour;
  let minute;
  let second;
  let offset;
  let m = ISO.exec(text);
  if (m) {
    [, year, month, day, hour, minute, second, offset] = m;
  } else {
    m = DMY.exec(text);
    if (!m) return null;
    [, day, month, year, hour, minute, second] = m;
  }
  [year, month, day, hour, minute, second] = [year, month, day, hour, minute, second].map((v) => Number(v ?? 0));
  if (hour > 23 || minute > 59 || second > 59) return null;

  const wallMs = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(wallMs);
  // Date.UTC rolls 31-02 over into March; treat that as not understood.
  if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;

  if (!offset) return new Date(wallTimeToUtc(wallMs, timeZone));
  if (offset.toUpperCase() === 'Z') return check;
  const digits = offset.slice(1).replace(':', '');
  const minutes = Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2) || 0);
  return new Date(wallMs - (offset[0] === '-' ? -1 : 1) * minutes * 60000);
}

// Immich decides whether a file is a supported asset from its extension, so
// make sure the name has one, taken from the content type when it is missing.
function buildFilename(filename, contentType, date) {
  const type = String(contentType ?? '').split(';')[0].trim().toLowerCase();
  const ext = EXTENSIONS[type] ?? 'jpg';
  const name = String(filename ?? '').trim().replace(/[\\/]/g, '_');
  if (/\.[a-z0-9]{2,5}$/i.test(name)) return name;
  if (name) return `${name}.${ext}`;
  const stamp = date.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '_');
  return `homey_${stamp}.${ext}`;
}

// `date` as an ISO 8601 string in the local time of `timeZone`, with its UTC
// offset: 2026-12-30T16:28:00.000+01:00. Immich takes the time zone it shows
// for an asset from this offset. An unknown zone gives +00:00.
function formatWithOffset(date, timeZone) {
  let offsetMs = 0;
  try {
    if (timeZone) offsetMs = zoneOffsetMs(date.getTime(), timeZone);
  } catch { /* */ }
  const minutes = Math.round(Math.abs(offsetMs) / 60000);
  const pad = (n) => String(n).padStart(2, '0');
  const local = new Date(date.getTime() + offsetMs).toISOString().slice(0, 23);
  return `${local}${offsetMs < 0 ? '-' : '+'}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

// EXIF stores dates as "2026:12:30 16:28:00"; XMP names the field.
const CAPTURE_DATE = /\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}|DateTimeOriginal|CreateDate|DateCreated/;
const SNIFF_BYTES = 256 * 1024;

// Watches the start of an image as it streams past and reports whether it
// seems to carry its own capture date. Feed every chunk to push(); `found`
// holds the answer once the stream has ended. Metadata sits at the start of
// the file, so only the first 256 kB is looked at and nothing is buffered.
function captureDateSniffer() {
  let seen = 0;
  let carry = '';
  const sniffer = {
    found: false,
    push(chunk) {
      if (sniffer.found || seen >= SNIFF_BYTES) return;
      seen += chunk.length;
      const text = carry + chunk.toString('latin1');
      sniffer.found = CAPTURE_DATE.test(text);
      carry = text.slice(-20); // a match can straddle two chunks
    },
  };
  return sniffer;
}

module.exports = {
  parseTakenAt, buildFilename, formatWithOffset, captureDateSniffer,
};
