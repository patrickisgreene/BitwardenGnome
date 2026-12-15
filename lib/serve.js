// Fast backend: one long-lived `bw serve` process, spoken to over HTTP on a
// private Unix socket. Requests take milliseconds instead of the ~2-3 s Node
// startup that every one-shot `bw` command costs.
//
// Security: the socket lives in a fresh 0700 directory under
// $XDG_RUNTIME_DIR (itself 0700), so only this user can connect. That is the
// same boundary as the one-shot CLI, whose session key a same-user process
// could already read from /proc. No TCP port is opened, and bw serve rejects
// requests carrying an Origin header, which blocks browser CSRF.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

import {BitwardenCli, BwError, BwNotFoundError, BwTimeoutError, NETWORK_TIMEOUT_MS} from './bw.js';

Gio._promisify(Soup.Session.prototype, 'send_and_read_async');
Gio._promisify(Gio.Subprocess.prototype, 'wait_async');
Gio._promisify(Gio.DataInputStream.prototype, 'read_line_async');

const STARTUP_TIMEOUT_MS = 30000;

// bw serve is started through this wrapper so it can never outlive GNOME
// Shell. Extensions aren't disabled when the shell exits or crashes, and an
// orphaned bw serve would keep an unlocked vault open on its socket. The
// wrapper's stdin is a pipe from the shell: when the shell closes it (on
// stop) or the kernel does (on exit or crash), the watcher kills bw serve.
// The wrapper itself exits with bw serve's status.
const SERVE_WRAPPER = `
exec 3<&0
"$@" </dev/null 3<&- &
child=$!
trap 'kill "$child" 2>/dev/null; exit 143' TERM INT HUP
( cat <&3 >/dev/null; kill "$child" ) >/dev/null 2>&1 &
exec 3<&-
wait "$child"
`;

/** Spawn `bin args…` so that it dies with this process. Exported for tests. */
export function spawnTied(launcher, argv) {
    return launcher.spawnv(['/bin/sh', '-c', SERVE_WRAPPER, 'vaultbar-bw-serve', ...argv]);
}

/** Stop a process started with spawnTied(). */
export function stopTied(proc) {
    try {
        proc.get_stdin_pipe()?.close(null);
    } catch (e) {
        // Already closed.
    }
    proc.send_signal(15);
}

function delay(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

class BitwardenServe {
    constructor(cli, onExit) {
        this._cli = cli;
        this._onExit = onExit;
        this._proc = null;
        this._http = null;
        this._dir = null;
        this._ready = null;
        this._unlocked = false;
        this._started = false;
        this._lastError = '';
        this._stderrTail = [];
        this._cancellable = new Gio.Cancellable();
    }

    get isUnlocked() {
        return this._unlocked;
    }

    get isRunning() {
        return this._proc !== null;
    }

    /** Running and answering requests. */
    get isStarted() {
        return this._started;
    }

    /** Starts the server once; concurrent callers share the same promise. */
    start() {
        if (!this._ready) {
            this._ready = this._start().catch(e => {
                this._stop();
                throw e;
            });
        }
        return this._ready;
    }

    async _start() {
        const bin = this._cli.binaryPath();

        this._dir = GLib.build_filenamev([GLib.get_user_runtime_dir(), `vaultbar-${GLib.uuid_string_random()}`]);
        if (GLib.mkdir_with_parents(this._dir, 0o700) !== 0)
            throw new BwError(`Cannot create ${this._dir}`);
        const socketPath = GLib.build_filenamev([this._dir, 'bw.sock']);

        const launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_SILENCE |
                   Gio.SubprocessFlags.STDERR_PIPE,
        });
        launcher.setenv('BW_NOINTERACTION', 'true', true);
        launcher.setenv('NODE_NO_WARNINGS', '1', true);
        // Node ends the process on an unhandled promise rejection, and bw has
        // some (e.g. a failed network call while the server is unreachable).
        // That would throw away the unlocked vault, so only log them.
        const nodeOptions = GLib.getenv('NODE_OPTIONS') ?? '';
        launcher.setenv('NODE_OPTIONS', `${nodeOptions} --unhandled-rejections=warn`.trim(), true);
        launcher.unsetenv('BW_SESSION');
        const proc = spawnTied(launcher, [bin, 'serve', '--hostname', `unix://${socketPath}`]);
        this._proc = proc;
        this._lastError = '';
        this._stderrTail = [];
        this._drainStderr(proc);

        proc.wait_async(null).catch(() => {}).finally(() => {
            if (this._proc !== proc)
                return;
            const wasUnlocked = this._unlocked;
            const status = proc.get_if_exited() ? `exit status ${proc.get_exit_status()}`
                : `signal ${proc.get_term_sig()}`;
            if (this._started) {
                console.warn(`Vaultbar: bw serve stopped unexpectedly (${status}, vault was ` +
                    `${wasUnlocked ? 'unlocked' : 'locked'}). Last output:\n  ${this._stderrTail.join('\n  ')}`);
            }
            const reason = this._lastError;
            this._stop();
            this._onExit?.(wasUnlocked, reason);
        });

        this._http = new Soup.Session({
            remote_connectable: Gio.UnixSocketAddress.new(socketPath),
            timeout: 120,
        });

        const deadline = GLib.get_monotonic_time() + STARTUP_TIMEOUT_MS * 1000;
        for (;;) {
            if (this._proc !== proc)
                throw new BwError(this._lastError || 'bw serve exited during startup');
            if (GLib.file_test(socketPath, GLib.FileTest.EXISTS)) {
                try {
                    const status = await this._raw('GET', '/status');
                    this._unlocked = status.template?.status === 'unlocked';
                    this._started = true;
                    return;
                } catch (e) {
                    if (e instanceof BwError)
                        throw e;
                    // Socket exists but not accepting yet; retry.
                }
            }
            if (GLib.get_monotonic_time() > deadline)
                throw new BwError('bw serve did not start');
            await delay(100);
        }
    }

    // Keep reading stderr so the pipe never fills up; remember the last line
    // for error messages (e.g. "You are not logged in.").
    async _drainStderr(proc) {
        const stream = new Gio.DataInputStream({base_stream: proc.get_stderr_pipe()});
        try {
            for (;;) {
                const [line] = await stream.read_line_async(GLib.PRIORITY_LOW, null);
                if (line === null)
                    break;
                const text = new TextDecoder().decode(line).trim();
                if (text) {
                    this._lastError = text;
                    this._stderrTail.push(text);
                    if (this._stderrTail.length > 8)
                        this._stderrTail.shift();
                }
            }
        } catch (e) {
            // Process gone.
        }
    }

    _stop() {
        const proc = this._proc;
        this._proc = null;
        this._ready = null;
        this._unlocked = false;
        this._started = false;
        this._http?.abort();
        this._http = null;
        if (proc)
            stopTied(proc);
        if (this._dir) {
            GLib.unlink(GLib.build_filenamev([this._dir, 'bw.sock']));
            GLib.rmdir(this._dir);
            this._dir = null;
        }
    }

    /** Low-level request. Throws BwError for API errors, other errors for transport problems. */
    async _raw(method, path, body = null, {timeoutMs = 0} = {}) {
        const msg = Soup.Message.new(method, `http://localhost${path}`);
        if (body !== null) {
            const bytes = new TextEncoder().encode(JSON.stringify(body));
            msg.set_request_body_from_bytes('application/json', new GLib.Bytes(bytes));
        }
        // A timed request gets its own cancellable; destroy() still ends it,
        // because _stop() aborts the whole session.
        let cancellable = this._cancellable;
        let timedOut = false;
        let timerId = 0;
        if (timeoutMs) {
            cancellable = new Gio.Cancellable();
            timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
                timerId = 0;
                timedOut = true;
                cancellable.cancel();
                return GLib.SOURCE_REMOVE;
            });
        }
        let bytes;
        try {
            bytes = await this._http.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, cancellable);
        } catch (e) {
            if (timedOut)
                throw new BwTimeoutError(timeoutMs);
            throw e;
        } finally {
            if (timerId)
                GLib.source_remove(timerId);
        }
        const text = new TextDecoder().decode(bytes.toArray());
        let json;
        try {
            json = JSON.parse(text);
        } catch (e) {
            throw new BwError(`bw serve: HTTP ${msg.get_status()} ${text.slice(0, 80)}`);
        }
        if (!json.success)
            throw new BwError(json.message || 'Bitwarden request failed');
        return json.data;
    }

    async request(method, path, body = null, opts = {}) {
        await this.start();
        return this._raw(method, path, body, opts);
    }

    async status() {
        const status = (await this.request('GET', '/status')).template;
        this._unlocked = status.status === 'unlocked';
        return status;
    }

    async unlock(password) {
        // The server keeps the unlocked key in its own memory; the returned
        // session key isn't needed, so it is dropped right away.
        try {
            await this.request('POST', '/unlock', {password});
        } catch (e) {
            // bw serve reports a wrong password as a key-type/decryption error.
            if (e instanceof BwError && /expected type|invalid master password|decrypt/i.test(e.message))
                throw new BwError('Invalid master password.');
            throw e;
        }
        this._unlocked = true;
    }

    async lock() {
        this._unlocked = false;
        if (this.isRunning)
            await this.request('POST', '/lock');
    }

    async sync() {
        await this.request('POST', '/sync', null, {timeoutMs: NETWORK_TIMEOUT_MS});
    }

    async list(object) {
        return (await this.request('GET', `/list/object/${object}`)).data;
    }

    createItem(item) {
        return this.request('POST', '/object/item', item, {timeoutMs: NETWORK_TIMEOUT_MS});
    }

    editItem(id, item) {
        return this.request('PUT', `/object/item/${encodeURIComponent(id)}`, item, {timeoutMs: NETWORK_TIMEOUT_MS});
    }

    async deleteItem(id) {
        await this.request('DELETE', `/object/item/${encodeURIComponent(id)}`, null, {timeoutMs: NETWORK_TIMEOUT_MS});
    }

    async generate({length, uppercase, lowercase, numbers, special}) {
        const params = [`length=${length}`];
        if (uppercase)
            params.push('uppercase=true');
        if (lowercase)
            params.push('lowercase=true');
        if (numbers)
            params.push('number=true');
        if (special)
            params.push('special=true');
        return (await this.request('GET', `/generate?${params.join('&')}`)).data;
    }

    destroy() {
        this._onExit = null;
        this._cancellable.cancel();
        // Killing the process discards the in-memory key: the vault is locked.
        this._stop();
    }
}

/**
 * The backend used by the UI. Prefers the persistent `bw serve` process and
 * falls back to one-shot `bw` commands if it can't start (e.g. an old CLI
 * without Unix socket support).
 *
 * `onUnexpectedLock(reason)` is called if the server dies while the vault was
 * unlocked; `reason` is its last error output, if any.
 */
export class BitwardenClient {
    constructor(settings, {onUnexpectedLock = null} = {}) {
        this._cli = new BitwardenCli(settings);
        this._serve = new BitwardenServe(this._cli, (wasUnlocked, reason) => {
            if (wasUnlocked)
                onUnexpectedLock?.(reason);
        });
        this._useServe = true;
        this._loggedOutFallback = false;
    }

    get isUnlocked() {
        return this._useServe ? this._serve.isUnlocked : this._cli.isUnlocked;
    }

    get usingServe() {
        return this._useServe;
    }

    /** False while `bw serve` still has to be started (the first request then takes a few seconds). */
    get isReady() {
        return !this._useServe || this._serve.isStarted;
    }

    async _backend() {
        if (this._useServe) {
            try {
                await this._serve.start();
                return this._serve;
            } catch (e) {
                if (e instanceof BwNotFoundError)
                    throw e;
                // bw serve refuses to start while logged out. Use one-shot
                // commands until restart() (the Retry button) tries again.
                console.warn(`Vaultbar: bw serve unavailable (${e.message}); using one-shot bw commands`);
                this._useServe = false;
                this._loggedOutFallback = /not logged in/i.test(e.message);
            }
        }
        return this._cli;
    }

    /**
     * Restart the server so it re-reads state changed elsewhere (e.g. `bw
     * login` in a terminal), and give bw serve another chance if we fell back.
     */
    restart() {
        this._serve._stop();
        this._useServe = true;
        this._loggedOutFallback = false;
    }

    /**
     * If we fell back only because the CLI was logged out, switch back to
     * bw serve. Never while a one-shot session is unlocked: that session key
     * would be lost.
     */
    _retryServeIfLoggedIn() {
        if (this._useServe || !this._loggedOutFallback || this._cli.isUnlocked)
            return false;
        this._useServe = true;
        this._loggedOutFallback = false;
        return true;
    }

    /** Start the server ahead of time; errors are ignored here and surface on first real use. */
    warmUp() {
        return this._backend().catch(() => {});
    }

    async status() {
        const status = await (await this._backend()).status();
        // Logged in since we fell back (e.g. `bw login` in a terminal)?
        if (status.status !== 'unauthenticated' && this._retryServeIfLoggedIn())
            return (await this._backend()).status();
        return status;
    }

    async unlock(password) {
        this._retryServeIfLoggedIn();
        return (await this._backend()).unlock(password);
    }

    async lock() {
        try {
            if (this._useServe)
                await this._serve.lock();
            else
                await this._cli.lock();
        } catch (e) {
            // If the request failed, kill the server so no unlocked process remains.
            this._serve._stop();
        }
    }

    async sync() {
        return (await this._backend()).sync();
    }

    async listItems() {
        const b = await this._backend();
        return b === this._serve ? b.list('items') : b.listItems();
    }

    async listOrganizations() {
        const b = await this._backend();
        return b === this._serve ? b.list('organizations') : b.listOrganizations();
    }

    async listCollections() {
        const b = await this._backend();
        return b === this._serve ? b.list('collections') : b.listCollections();
    }

    async listFolders() {
        const b = await this._backend();
        return b === this._serve
            ? (await b.list('folders')).filter(f => f.id)
            : b.listFolders();
    }

    async generate(opts) {
        return (await this._backend()).generate(opts);
    }

    /** @returns {Promise<object>} the saved item as the server returned it */
    async createItem(item) {
        return (await this._backend()).createItem(item);
    }

    async editItem(id, item) {
        return (await this._backend()).editItem(id, item);
    }

    async deleteItem(id) {
        return (await this._backend()).deleteItem(id);
    }

    destroy() {
        this._serve.destroy();
        this._cli.destroy();
    }
}
