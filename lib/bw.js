// Fallback backend: one `bw` process per operation (~2-3 s each, Node startup).
// Used only if the persistent `bw serve` backend (serve.js) can't start.
//
// The session key is passed through the environment (never argv, which is
// world-readable via /proc) and lives only in memory.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

export class BwError extends Error {}
export class BwNotFoundError extends BwError {}

/** A server round trip took too long (e.g. the server is down and not answering). */
export class BwTimeoutError extends BwError {
    constructor(timeoutMs) {
        super(`No response after ${Math.round(timeoutMs / 1000)} seconds`);
        this.timeoutMs = timeoutMs;
    }
}

// Calls that talk to the Bitwarden server. Without a limit, `bw` waits for
// minutes on a server that accepts no connections.
export const NETWORK_TIMEOUT_MS = 30000;

function cleanError(text) {
    const msg = (text ?? '').trim().split('\n').filter(l => l.trim()).pop();
    return msg || 'Bitwarden CLI failed';
}

function encodeJson(obj) {
    return GLib.base64_encode(new TextEncoder().encode(JSON.stringify(obj)));
}

export class BitwardenCli {
    constructor(settings) {
        this._settings = settings;
        this._session = null;
        this._cancellable = new Gio.Cancellable();
    }

    get isUnlocked() {
        return this._session !== null;
    }

    _binary() {
        const custom = this._settings.get_string('bw-path').trim();
        if (custom)
            return custom;
        return GLib.find_program_in_path('bw');
    }

    /** Resolved path to `bw`; throws BwNotFoundError. */
    binaryPath() {
        const bin = this._binary();
        if (!bin || !GLib.file_test(bin, GLib.FileTest.IS_EXECUTABLE))
            throw new BwNotFoundError('Bitwarden CLI (bw) not found');
        return bin;
    }

    async _run(args, {env = {}, useSession = true, input = null, timeoutMs = 0, cancellable = this._cancellable} = {}) {
        const bin = this.binaryPath();

        const launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDIN_PIPE |
                   Gio.SubprocessFlags.STDOUT_PIPE |
                   Gio.SubprocessFlags.STDERR_PIPE,
        });
        launcher.setenv('BW_NOINTERACTION', 'true', true);
        launcher.setenv('NODE_NO_WARNINGS', '1', true);
        launcher.unsetenv('BW_SESSION');
        if (useSession && this._session)
            launcher.setenv('BW_SESSION', this._session, true);
        for (const [k, v] of Object.entries(env))
            launcher.setenv(k, v, true);

        const proc = launcher.spawnv([bin, ...args]);
        let timedOut = false;
        let timerId = 0;
        if (timeoutMs) {
            timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
                timerId = 0;
                timedOut = true;
                proc.force_exit();
                return GLib.SOURCE_REMOVE;
            });
        }
        let stdout, stderr;
        try {
            [stdout, stderr] = await proc.communicate_utf8_async(input, cancellable);
        } finally {
            if (timerId)
                GLib.source_remove(timerId);
        }
        if (timedOut)
            throw new BwTimeoutError(timeoutMs);
        if (!proc.get_successful())
            throw new BwError(cleanError(stderr || stdout));
        return stdout ?? '';
    }

    /** @returns {Promise<{status: string, userEmail?: string, serverUrl?: string, lastSync?: string}>} */
    async status() {
        const out = await this._run(['status']);
        const status = JSON.parse(out.trim().split('\n').pop());
        if (status.status !== 'unlocked')
            this._session = null;
        return status;
    }

    async unlock(password) {
        const out = await this._run(
            ['unlock', '--raw', '--passwordenv', 'BW_PASSWORD'],
            {env: {BW_PASSWORD: password}, useSession: false});
        const key = out.trim();
        if (!key)
            throw new BwError('Unlock failed');
        this._session = key;
    }

    async lock() {
        const hadSession = this._session !== null;
        this._session = null;
        if (hadSession) {
            try {
                // Not cancellable: this must finish even while the extension is torn down.
                await this._run(['lock'], {useSession: false, cancellable: null});
            } catch (e) {
                // Forgetting the in-memory session key is what matters.
            }
        }
    }

    async sync() {
        await this._run(['sync'], {timeoutMs: NETWORK_TIMEOUT_MS});
    }

    async listItems() {
        return JSON.parse(await this._run(['list', 'items']));
    }

    async listOrganizations() {
        return JSON.parse(await this._run(['list', 'organizations']));
    }

    async listCollections() {
        return JSON.parse(await this._run(['list', 'collections']));
    }

    /** Excludes the pseudo "No Folder" entry (id null). */
    async listFolders() {
        return JSON.parse(await this._run(['list', 'folders'])).filter(f => f.id);
    }

    // Item JSON goes through stdin (base64, as `bw` expects), never argv.
    async createItem(item) {
        return JSON.parse(await this._run(['create', 'item'],
            {input: encodeJson(item), timeoutMs: NETWORK_TIMEOUT_MS}));
    }

    async editItem(id, item) {
        return JSON.parse(await this._run(['edit', 'item', id],
            {input: encodeJson(item), timeoutMs: NETWORK_TIMEOUT_MS}));
    }

    /** Moves the item to the trash. */
    async deleteItem(id) {
        await this._run(['delete', 'item', id], {timeoutMs: NETWORK_TIMEOUT_MS});
    }

    async generate({length, uppercase, lowercase, numbers, special}) {
        const args = ['generate', '--length', String(length)];
        if (uppercase)
            args.push('--uppercase');
        if (lowercase)
            args.push('--lowercase');
        if (numbers)
            args.push('--number');
        if (special)
            args.push('--special');
        return (await this._run(args, {useSession: false})).trim();
    }

    destroy() {
        this._cancellable.cancel();
        this._session = null;
    }
}
