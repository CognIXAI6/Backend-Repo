import { createHash, randomBytes } from 'crypto';

export const CONTACTING_AS = ['individual', 'business', 'partner', 'other'] as const;
export type ContactingAs = (typeof CONTACTING_AS)[number];

export const CONTACT_FIELDS = ['firstName', 'lastName', 'email', 'contactingAs', 'message'] as const;
export type ContactField = (typeof CONTACT_FIELDS)[number];
export type ContactFieldErrors = Partial<Record<ContactField, string>>;

export interface ContactSubmission {
  firstName: string;
  lastName: string;
  email: string;
  contactingAs: ContactingAs;
  message: string;
}

export const NAME_MAX = 100;
export const EMAIL_MAX = 254;
export const MESSAGE_MAX = 5000;

/**
 * Largest body the endpoint reads. Every field at its limit, written entirely
 * as JSON \u escapes of astral characters (12 bytes per character), is about
 * 63 KB, so 96 KB always fits a valid submission and nothing much larger.
 */
export const CONTACT_BODY_LIMIT_BYTES = 96 * 1024;

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Local part: printable, no whitespace, quotes or specials that would need quoting;
// no leading, trailing or doubled dots. Domain: LDH labels (punycode allowed) and an
// alphabetic or punycode TLD.
const EMAIL_LOCAL_RE = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const EMAIL_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const EMAIL_TLD_RE = /^(?:[A-Za-z]{2,63}|xn--[A-Za-z0-9-]{1,59})$/;

// Control characters other than tab and newlines. NUL also cannot be stored in Postgres text.
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const LINE_BREAK_RE = /[\r\n\t\u2028\u2029]/;

/** Length in Unicode code points, so an emoji counts as one character. */
export function charLength(value: string): number {
  let n = 0;
  for (const _ of value) n++;
  return n;
}

/** Returns the lowercased key, or null when it is missing or not a UUID v4. */
export function parseIdempotencyKey(header: unknown): string | null {
  const raw = Array.isArray(header) ? (header.length === 1 ? header[0] : undefined) : header;
  if (typeof raw !== 'string') return null;
  const key = raw.trim();
  return UUID_V4_RE.test(key) ? key.toLowerCase() : null;
}

export function isValidEmail(email: string): boolean {
  if (email.length > EMAIL_MAX) return false;
  const at = email.lastIndexOf('@');
  if (at < 1 || at !== email.indexOf('@')) return false;
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (local.length > 64 || !EMAIL_LOCAL_RE.test(local)) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  if (!labels.every((label) => EMAIL_LABEL_RE.test(label))) return false;
  return EMAIL_TLD_RE.test(labels[labels.length - 1]);
}

function checkName(value: unknown, label: string): { value?: string; error?: string } {
  if (typeof value !== 'string' || !value.trim()) return { error: `Enter your ${label}.` };
  const trimmed = value.trim();
  if (charLength(trimmed) > NAME_MAX) return { error: `Use ${NAME_MAX} characters or fewer for your ${label}.` };
  if (CONTROL_RE.test(trimmed) || LINE_BREAK_RE.test(trimmed)) return { error: `Remove unsupported characters from your ${label}.` };
  return { value: trimmed };
}

/**
 * Trims and validates a parsed request body. Unknown properties are ignored.
 * Returns either the normalized submission or a message per invalid field.
 */
export function validateContactBody(
  body: unknown,
): { ok: true; value: ContactSubmission } | { ok: false; fieldErrors: ContactFieldErrors } {
  const input = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const fieldErrors: ContactFieldErrors = {};

  const firstName = checkName(input.firstName, 'first name');
  if (firstName.error) fieldErrors.firstName = firstName.error;

  const lastName = checkName(input.lastName, 'last name');
  if (lastName.error) fieldErrors.lastName = lastName.error;

  let email: string | undefined;
  if (typeof input.email !== 'string' || !input.email.trim()) {
    fieldErrors.email = 'Enter your email address.';
  } else if (!isValidEmail(input.email.trim())) {
    fieldErrors.email = 'Enter a valid email address.';
  } else {
    email = input.email.trim();
  }

  let contactingAs: ContactingAs | undefined;
  const role = typeof input.contactingAs === 'string' ? input.contactingAs.trim() : undefined;
  if (role && (CONTACTING_AS as readonly string[]).includes(role)) {
    contactingAs = role as ContactingAs;
  } else {
    fieldErrors.contactingAs = 'Select a supported contact role.';
  }

  let message: string | undefined;
  if (typeof input.message !== 'string' || !input.message.trim()) {
    fieldErrors.message = 'Enter a message.';
  } else {
    const trimmed = input.message.trim();
    if (charLength(trimmed) > MESSAGE_MAX) {
      fieldErrors.message = `Use ${MESSAGE_MAX.toLocaleString('en-US')} characters or fewer.`;
    } else if (CONTROL_RE.test(trimmed)) {
      fieldErrors.message = 'Remove unsupported characters from your message.';
    } else {
      message = trimmed;
    }
  }

  if (Object.keys(fieldErrors).length) return { ok: false, fieldErrors };
  return {
    ok: true,
    value: {
      firstName: firstName.value!,
      lastName: lastName.value!,
      email: email!,
      contactingAs: contactingAs!,
      message: message!,
    },
  };
}

/**
 * Hash of the normalized payload, used to tell an identical retry from a reused
 * key. Email is compared case-insensitively; everything else exactly after trimming.
 */
export function payloadHash(s: ContactSubmission): string {
  const canonical = JSON.stringify([s.firstName, s.lastName, s.email.toLowerCase(), s.contactingAs, s.message]);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Receipt id: "cm_" + a ULID (48-bit time, 80 random bits, Crockford base32). */
export function newContactMessageId(now = Date.now()): string {
  let time = '';
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const bytes = randomBytes(16);
  let rand = '';
  for (let i = 0; i < 16; i++) rand += CROCKFORD[bytes[i] % 32];
  return `cm_${time}${rand}`;
}
