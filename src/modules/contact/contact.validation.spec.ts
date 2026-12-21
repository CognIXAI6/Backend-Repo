import {
  CONTACT_BODY_LIMIT_BYTES,
  charLength,
  isValidEmail,
  newContactMessageId,
  parseIdempotencyKey,
  payloadHash,
  validateContactBody,
} from './contact.validation';

const valid = {
  firstName: 'Amara',
  lastName: 'Okafor',
  email: 'amara.okafor@example.org',
  contactingAs: 'business',
  message: 'We are evaluating CognIX AI for our training team.',
};

describe('contact validation', () => {
  it('accepts the documented example and trims every field', () => {
    const r = validateContactBody({ ...valid, firstName: '  Amara ', message: '\n hi \n', contactingAs: ' business ' });
    expect(r).toEqual({ ok: true, value: { ...valid, firstName: 'Amara', message: 'hi' } });
  });

  it('reports missing, null, blank and wrong-type fields by name', () => {
    const r = validateContactBody({ firstName: null, lastName: '   ', email: 42, contactingAs: 'robot' });
    expect(r.ok).toBe(false);
    expect(!r.ok && Object.keys(r.fieldErrors).sort()).toEqual(['contactingAs', 'email', 'firstName', 'lastName', 'message']);
    expect(!r.ok && r.fieldErrors.contactingAs).toBe('Select a supported contact role.');
  });

  it('counts characters as code points at the limits', () => {
    const emoji = '😀';
    expect(validateContactBody({ ...valid, firstName: emoji.repeat(100), message: emoji.repeat(5000) }).ok).toBe(true);
    const over = validateContactBody({ ...valid, firstName: 'a'.repeat(101), message: 'b'.repeat(5001) });
    expect(!over.ok && Object.keys(over.fieldErrors).sort()).toEqual(['firstName', 'message']);
  });

  it('rejects control characters that would break storage or headers', () => {
    const r = validateContactBody({ ...valid, firstName: 'A\nB', message: 'nul \u0000 here' });
    expect(!r.ok && Object.keys(r.fieldErrors).sort()).toEqual(['firstName', 'message']);
    expect(validateContactBody({ ...valid, message: 'line one\r\nline two\ttab' }).ok).toBe(true);
  });

  it('validates email addresses', () => {
    for (const ok of ['a@b.co', 'first.last+tag@sub.example.org', 'x@xn--80ak6aa92e.com']) expect(isValidEmail(ok)).toBe(true);
    for (const bad of ['a@b', 'a b@c.com', 'a@@c.com', '.a@c.com', 'a..b@c.com', 'a@-c.com', 'a@c.c0m', 'a@c.com\nBcc: x@y.z'])
      expect(isValidEmail(bad)).toBe(false);
    expect(isValidEmail(`${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(58)}.com`)).toBe(false);
  });

  it('accepts only UUID v4 idempotency keys', () => {
    expect(parseIdempotencyKey(' 3F2504E0-4F89-41D3-9A0C-0305E82C3301 ')).toBe('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
    expect(parseIdempotencyKey('3f2504e0-4f89-11d3-9a0c-0305e82c3301')).toBeNull();
    expect(parseIdempotencyKey(undefined)).toBeNull();
    expect(parseIdempotencyKey(['a', 'b'])).toBeNull();
  });

  it('hashes the normalized payload, ignoring email case', () => {
    const a = (validateContactBody(valid) as any).value;
    const b = (validateContactBody({ ...valid, email: ' Amara.Okafor@Example.org ' }) as any).value;
    const c = (validateContactBody({ ...valid, message: 'different' }) as any).value;
    expect(payloadHash(a)).toBe(payloadHash(b));
    expect(payloadHash(a)).not.toBe(payloadHash(c));
  });

  it('mints opaque, sortable receipt ids', () => {
    const a = newContactMessageId(1_700_000_000_000);
    const b = newContactMessageId(1_700_000_000_001);
    expect(a).toMatch(/^cm_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(a.slice(0, 13) < b.slice(0, 13)).toBe(true);
  });

  it('sizes the body limit to fit every field at its limit in the worst JSON encoding', () => {
    const esc = (n: number) => '\\ud83d\\ude00'.repeat(n);
    const body = `{"firstName":"${esc(100)}","lastName":"${esc(100)}","email":"${'a'.repeat(64)}@${'b'.repeat(185)}.com","contactingAs":"individual","message":"${esc(5000)}"}`;
    expect(Buffer.byteLength(body)).toBeLessThan(CONTACT_BODY_LIMIT_BYTES);
    expect(charLength(JSON.parse(body).message)).toBe(5000);
  });
});
