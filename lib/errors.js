// Turns the raw errors `bw` reports (Node fetch errors, HTTP statuses) into
// sentences a person can act on. Kept free of GNOME imports so it is easy to
// test.

import {BwTimeoutError} from './bw.js';

const RULES = [
    [/ENOTFOUND|EAI_AGAIN|getaddrinfo/i,
        host => `Can't find ${host}. Check your internet connection and the server address.`],
    [/ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EPIPE|socket hang up|fetch failed|network error|Failed to fetch/i,
        host => `Can't reach ${host}. The server may be down, or you may be offline.`],
    [/certificate|CERT_|self[- ]signed|SSL|TLS/i,
        host => `Couldn't open a secure connection to ${host} (certificate problem).`],
    [/\b50[234]\b|Bad Gateway|Service Unavailable|Gateway Time-?out/i,
        host => `${host} is having problems right now. Try again later.`],
];

/**
 * @param {Error} error
 * @param {string} host  server host name for the message, e.g. "vault.example.com"
 * @returns {string}
 */
export function describeError(error, host = 'the Bitwarden server') {
    if (error instanceof BwTimeoutError)
        return `${host} didn't respond within ${Math.round(error.timeoutMs / 1000)} seconds. The server may be down.`;
    const message = error?.message ?? String(error);
    for (const [pattern, text] of RULES) {
        if (pattern.test(message))
            return text(host);
    }
    return message;
}

/** True if the error means the server couldn't be reached (as opposed to e.g. a rejected request). */
export function isNetworkError(error) {
    if (error instanceof BwTimeoutError)
        return true;
    const message = error?.message ?? '';
    return RULES.some(([pattern]) => pattern.test(message));
}

/** "just now", "5 minutes ago", "yesterday", or a date. */
export function timeAgo(iso, now = Date.now()) {
    const then = Date.parse(iso ?? '');
    if (Number.isNaN(then))
        return null;
    const minutes = Math.round((now - then) / 60000);
    if (minutes < 1)
        return 'just now';
    if (minutes < 60)
        return minutes === 1 ? '1 minute ago' : `${minutes} minutes ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24)
        return hours === 1 ? '1 hour ago' : `${hours} hours ago`;
    const days = Math.round(hours / 24);
    if (days === 1)
        return 'yesterday';
    if (days < 7)
        return `${days} days ago`;
    return `on ${new Date(then).toLocaleDateString()}`;
}
