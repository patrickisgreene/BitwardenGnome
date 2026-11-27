// Website icon cache backed by the Bitwarden icon service (the same one the
// browser extension uses). Icons are cached on disk under ~/.cache.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

Gio._promisify(Soup.Session.prototype, 'send_and_read_async');
Gio._promisify(Gio.File.prototype, 'replace_contents_bytes_async', 'replace_contents_finish');

const ICON_URL = 'https://icons.bitwarden.net/%s/icon.png';
const HOST_RE = /^[a-z0-9.-]+$/i;

export function hostFromUri(uri) {
    if (!uri)
        return null;
    let text = uri.trim();
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text))
        text = `https://${text}`;
    try {
        const host = GLib.Uri.parse(text, GLib.UriFlags.NONE).get_host();
        return host && HOST_RE.test(host) && host.includes('.') ? host.toLowerCase() : null;
    } catch (e) {
        return null;
    }
}

export class IconCache {
    constructor(uuid) {
        this._dir = GLib.build_filenamev([GLib.get_user_cache_dir(), uuid, 'icons']);
        GLib.mkdir_with_parents(this._dir, 0o700);
        this._session = new Soup.Session({timeout: 10, max_conns_per_host: 6});
        this._cancellable = new Gio.Cancellable();
        this._pending = new Map();
        this._failed = new Set();
        this._memo = new Map();
    }

    _file(host) {
        return Gio.File.new_for_path(GLib.build_filenamev([this._dir, `${host}.png`]));
    }

    /** Returns a cached icon synchronously, or null. */
    lookup(host) {
        if (this._memo.has(host))
            return this._memo.get(host);
        const file = this._file(host);
        if (!file.query_exists(null))
            return null;
        const icon = new Gio.FileIcon({file});
        this._memo.set(host, icon);
        return icon;
    }

    /** Fetches (once) and returns a Gio.FileIcon, or null on failure. */
    fetch(host) {
        if (this._failed.has(host))
            return Promise.resolve(null);
        if (!this._pending.has(host))
            this._pending.set(host, this._download(host).finally(() => this._pending.delete(host)));
        return this._pending.get(host);
    }

    async _download(host) {
        try {
            const msg = Soup.Message.new('GET', ICON_URL.replace('%s', host));
            const bytes = await this._session.send_and_read_async(
                msg, GLib.PRIORITY_LOW, this._cancellable);
            if (msg.get_status() !== Soup.Status.OK || bytes.get_size() === 0)
                throw new Error(`HTTP ${msg.get_status()}`);
            const file = this._file(host);
            await file.replace_contents_bytes_async(
                bytes, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, this._cancellable);
            const icon = new Gio.FileIcon({file});
            this._memo.set(host, icon);
            return icon;
        } catch (e) {
            this._failed.add(host);
            return null;
        }
    }

    destroy() {
        this._cancellable.cancel();
        this._session.abort();
    }
}
