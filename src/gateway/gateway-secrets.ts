import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

/** Crockford base32 without I, L, O and U, so codes survive being read aloud or retyped. */
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const INVITE_CODE_LENGTH = 8;
const DEVICE_TOKEN_PREFIX = 'tars_dev_';
const DEVICE_TOKEN_PATTERN = /^tars_dev_[A-Za-z0-9_-]{43}$/;

export function sha256Hex(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function hmacHex(key: string, value: string): string {
    return createHmac('sha256', key).update(value, 'utf8').digest('hex');
}

/** Constant-time comparison of two hex digests of equal length. */
export function digestsEqual(left: string, right: string): boolean {
    const a = Buffer.from(left, 'hex');
    const b = Buffer.from(right, 'hex');
    return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

export function randomKey(): string {
    return randomBytes(32).toString('base64url');
}

/**
 * Lets a paired phone recognise its host after the TLS key changes, without sending its token first.
 * Both sides derive the key from the token; the host only ever stored that digest.
 */
export function deviceLookup(tokenHash: string): string {
    return hmacHex(tokenHash, 'tars-device-lookup:v1');
}
export function hostProof(tokenHash: string, nonce: string): string {
    return hmacHex(tokenHash, `tars-host-proof:v1:${nonce}`);
}

/** Opaque identifier: prefix plus 128 random bits. */
export function randomId(prefix: string): string {
    return `${prefix}_${randomBytes(16).toString('base64url')}`;
}

/** Long-lived device bearer token. Only its SHA-256 digest is stored. */
export function createDeviceToken(): string {
    return DEVICE_TOKEN_PREFIX + randomBytes(32).toString('base64url');
}

export function isDeviceTokenShape(value: string): boolean {
    return DEVICE_TOKEN_PATTERN.test(value);
}

/** Pairing claim secret returned once to the enrolling client. Only its digest is stored. */
export function createPairingSecret(): string {
    return randomBytes(32).toString('base64url');
}

/** Short manual code with 40 random bits, displayed as `XXXX-XXXX`. */
export function createInviteCode(): string {
    let code = '';
    for (let index = 0; index < INVITE_CODE_LENGTH; index += 1)
        code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/**
 * Canonical form of a typed invite code: case, spaces and dashes are ignored and the usual
 * look-alike letters map to digits. Returns null when the input cannot be an invite code.
 */
export function normalizeInviteCode(input: string): string | null {
    const compact = input
        .toUpperCase()
        .replace(/[\s-]/g, '')
        .replace(/O/g, '0')
        .replace(/[IL]/g, '1');
    if (compact.length !== INVITE_CODE_LENGTH) return null;
    for (const char of compact) if (!CODE_ALPHABET.includes(char)) return null;
    return compact;
}

/** Human-comparable host fingerprint derived from the persistent host key. */
export function formatFingerprint(hostKey: string): string {
    const digest = sha256Hex(`tars-gateway-host:${hostKey}`).slice(0, 20).toUpperCase();
    return digest.match(/.{4}/g)?.join('-') ?? digest;
}
