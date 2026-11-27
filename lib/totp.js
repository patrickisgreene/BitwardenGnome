// RFC 6238 TOTP (plus Steam Guard codes), computed locally from the item's
// stored secret so no extra `bw` call is needed.

import GLib from 'gi://GLib';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEAM_CHARS = '23456789BCDFGHJKMNPQRTVWXY';

function base32Decode(input) {
    const s = input.toUpperCase().replace(/[\s=-]/g, '');
    const out = [];
    let bits = 0, value = 0;
    for (const c of s) {
        const idx = B32.indexOf(c);
        if (idx < 0)
            throw new Error('Invalid TOTP secret');
        value = (value << 5) | idx;
        bits += 5;
        if (bits >= 8) {
            bits -= 8;
            out.push((value >>> bits) & 0xff);
            value &= (1 << bits) - 1;
        }
    }
    return new Uint8Array(out);
}

/** Parse a Bitwarden TOTP field: otpauth:// URI, steam:// or a bare base32 secret. */
export function parseTotp(raw) {
    const text = (raw ?? '').trim();
    if (!text)
        return null;

    const params = {secret: text, algorithm: 'SHA1', digits: 6, period: 30, steam: false};

    if (/^steam:\/\//i.test(text)) {
        params.secret = text.slice('steam://'.length);
        params.steam = true;
        params.digits = 5;
    } else if (/^otpauth:\/\//i.test(text)) {
        const query = text.includes('?') ? text.slice(text.indexOf('?') + 1) : '';
        for (const pair of query.split('&')) {
            const [k, v = ''] = pair.split('=');
            const key = decodeURIComponent(k).toLowerCase();
            const val = decodeURIComponent(v);
            if (key === 'secret')
                params.secret = val;
            else if (key === 'algorithm')
                params.algorithm = val.toUpperCase();
            else if (key === 'digits')
                params.digits = parseInt(val) || 6;
            else if (key === 'period')
                params.period = parseInt(val) || 30;
            else if (key === 'encoder' && val.toLowerCase() === 'steam')
                params.steam = true;
        }
        if (params.secret === text)
            return null;
        if (params.steam)
            params.digits = 5;
    }

    try {
        params.key = base32Decode(params.secret);
    } catch (e) {
        return null;
    }
    return params.key.length ? params : null;
}

function hexToBytes(hex) {
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++)
        out[i] = parseInt(hex.substr(i * 2, 2), 16);
    return out;
}

/**
 * @returns {{code: string, remaining: number, period: number} | null}
 */
export function getTotp(raw, nowMs = Date.now()) {
    const p = typeof raw === 'string' ? parseTotp(raw) : raw;
    if (!p)
        return null;

    const checksum = {
        SHA1: GLib.ChecksumType.SHA1,
        SHA256: GLib.ChecksumType.SHA256,
        SHA512: GLib.ChecksumType.SHA512,
    }[p.algorithm] ?? GLib.ChecksumType.SHA1;

    const seconds = Math.floor(nowMs / 1000);
    let counter = Math.floor(seconds / p.period);
    const msg = new Uint8Array(8);
    for (let i = 7; i >= 0; i--) {
        msg[i] = counter % 256;
        counter = Math.floor(counter / 256);
    }

    const hash = hexToBytes(GLib.compute_hmac_for_bytes(
        checksum, new GLib.Bytes(p.key), new GLib.Bytes(msg)));
    const o = hash[hash.length - 1] & 0xf;
    let bin = ((hash[o] & 0x7f) << 24) | (hash[o + 1] << 16) |
              (hash[o + 2] << 8) | hash[o + 3];

    let code;
    if (p.steam) {
        code = '';
        for (let i = 0; i < 5; i++) {
            code += STEAM_CHARS[bin % STEAM_CHARS.length];
            bin = Math.floor(bin / STEAM_CHARS.length);
        }
    } else {
        code = String(bin % 10 ** p.digits).padStart(p.digits, '0');
    }

    return {code, remaining: p.period - (seconds % p.period), period: p.period};
}
