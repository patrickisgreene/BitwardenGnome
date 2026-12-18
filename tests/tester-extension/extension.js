// Drives Vaultbar's UI with fake vault data inside a headless test shell.
// Used by tests/smoke-test.sh; never install this in a real session.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

Gio._promisify(Shell.Screenshot.prototype, 'screenshot_area');

const log = m => console.log(`VBTEST ${m}`);
const sleep = ms => new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    r();
    return GLib.SOURCE_REMOVE;
}));

async function shot(ind, name) {
    const [x, y] = ind.menu.actor.get_transformed_position();
    const [w, h] = ind.menu.actor.get_transformed_size();
    const f = Gio.File.new_for_path(`/tmp/vaultbar-shot-${name}.png`);
    const stream = f.replace(null, false, Gio.FileCreateFlags.NONE, null);
    await new Shell.Screenshot().screenshot_area(Math.floor(x), Math.floor(y), Math.ceil(w), Math.ceil(h), stream);
    stream.close(null);
    log(`shot ${name}`);
}

const TOTP = 'otpauth://totp/x?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
// RFC 6238 test secret ("12345678901234567890"); recomputed here to check typed codes.
let getTotpCode = () => '';
const orgs = [{id: 'o1', name: 'Acme Corp'}, {id: 'o2', name: 'Family'}];
const collections = [
    {id: 'c1', organizationId: 'o1', name: 'IT/Servers'},
    {id: 'c2', organizationId: 'o1', name: 'IT/Network'},
    {id: 'c3', organizationId: 'o1', name: 'Marketing'},
    {id: 'c4', organizationId: 'o2', name: 'Streaming'},
];
const folders = [{id: 'f1', name: 'Banking'}, {id: 'f2', name: 'Work/Clients'}];
const items = [
    {id: '1', type: 1, name: 'GitHub', favorite: true, notes: 'some note', revisionDate: '2026-01-01T00:00:00Z',
        login: {username: 'me', password: 'hunter2', totp: TOTP, uris: [{uri: 'https://github.com/login'}]},
        fields: [{name: 'pin', value: '1234', type: 1}, {name: 'flag', value: 'true', type: 2}]},
    {id: '2', type: 2, name: 'Secret note', notes: 'line1\nline2'},
    {id: '3', type: 3, name: 'Visa', folderId: 'f1',
        card: {cardholderName: 'Me', number: '4111111111111111', brand: 'Visa', expMonth: '1', expYear: '2030', code: '123'}},
    {id: '4', type: 4, name: 'Me', identity: {firstName: 'A', lastName: 'B', email: 'a@b.c'}},
    {id: '5', type: 5, name: 'Server key', organizationId: 'o1', collectionIds: ['c1'],
        sshKey: {privateKey: '-----BEGIN-----', publicKey: 'ssh-ed25519 AAA', keyFingerprint: 'SHA256:x'}},
    {id: '6', type: 1, name: 'Prod DB', organizationId: 'o1', collectionIds: ['c1', 'c3'],
        login: {username: 'postgres', password: 'x', uris: [{uri: 'db.acme.example'}]}},
    {id: '7', type: 1, name: 'Core switch', organizationId: 'o1', collectionIds: ['c2'],
        login: {username: 'admin', password: 'x'}},
    {id: '8', type: 1, name: 'Netflix', organizationId: 'o2', collectionIds: ['c4'],
        login: {username: 'family@example.com', password: 'x', uris: [{uri: 'netflix.com'}]}},
    {id: '9', type: 1, name: 'Client portal', folderId: 'f2', login: {username: 'me@work', password: 'x'}},
];

export default class Tester {
    enable() {
        this._run();
    }

    disable() {}

    async _run() {
        await sleep(4000);
        const ind = Main.panel.statusArea['vaultbar@bitwardengnome'];
        const totpMod = await import(`file://${ind._extension.path}/lib/totp.js`);
        getTotpCode = () => totpMod.getTotp(TOTP).code;
        if (!ind) {
            log('FAIL no indicator');
            return;
        }
        try {
            ind.menu.open();
            log('opened');
            await sleep(500);
            log(`immediate view: state=${ind._state} view=${ind._root.get_first_child()?.style_class}`);
            await sleep(4000);
            log(`after status: state=${ind._state} view=${ind._root.get_first_child()?.style_class}`);

            const t0 = GLib.get_monotonic_time();
            const st = await ind._bw.status();
            const t1 = GLib.get_monotonic_time();
            await ind._bw.status();
            const t2 = GLib.get_monotonic_time();
            log(`backend: serve=${ind._bw.usingServe} status=${st.status} first=${(t1 - t0) / 1000}ms second=${(t2 - t1) / 1000}ms`);
            if (ind._bw._serve.isRunning) {
                // The real bw serve runs under the tie-to-shell wrapper with Node's crash-on-rejection off.
                const [, out] = GLib.spawn_command_line_sync(`pgrep -f "^node .*bw serve --hostname unix://${ind._bw._serve._dir}"`);
                const pid = new TextDecoder().decode(out).trim().split('\n')[0];
                const env = pid ? new TextDecoder().decode(GLib.file_get_contents(`/proc/${pid}/environ`)[1]).split('\0') : [];
                const [, ppidOut] = pid ? GLib.spawn_command_line_sync(`ps -o args= -p $(ps -o ppid= -p ${pid})`) : [null, new Uint8Array()];
                log(`serve process: pid=${pid || 'none'} NODE_OPTIONS="${env.find(e => e.startsWith('NODE_OPTIONS='))?.slice(13) ?? ''}" parent="${new TextDecoder().decode(ppidOut).trim().slice(0, 40)}"`);
            }
            try {
                await ind._bw.unlock('wrong');
                log('FAIL unlock should have failed');
            } catch (e) {
                log(`unlock while logged out -> ${e.message}`);
            }
            const t3 = GLib.get_monotonic_time();
            const pw = await ind._bw.generate({length: 16, uppercase: true, lowercase: true, numbers: true, special: false});
            log(`generate: ${pw.length} chars in ${(GLib.get_monotonic_time() - t3) / 1000}ms`);

            ind._showLockView('bad pw');
            await sleep(500);
            await shot(ind, 'lock');

            // --- Unlock progress, sync failures and timeouts (mocked backend)
            {
                const c = ind._bw;
                const saved = {};
                for (const k of ['unlock', 'warmUp', 'sync', 'listItems', 'listOrganizations', 'listCollections', 'listFolders'])
                    saved[k] = c[k];
                const savedReady = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(c), 'isReady');
                let ready = false;
                Object.defineProperty(c, 'isReady', {get: () => ready, configurable: true});
                c.warmUp = async () => {
                    await sleep(700);
                    ready = true;
                };
                c.unlock = async pw => {
                    await sleep(1200);
                    if (pw !== 'correct')
                        throw new Error('Invalid master password.');
                };
                c.listItems = async () => {
                    await sleep(300);
                    return items.map(i => ({...i}));
                };
                c.listOrganizations = async () => orgs;
                c.listCollections = async () => collections;
                c.listFolders = async () => folders;
                let syncImpl = async () => {
                    await sleep(1500);
                    throw new Error('FetchError: request to https://vault.example.com/api/sync failed, reason: getaddrinfo ENOTFOUND vault.example.com');
                };
                c.sync = () => syncImpl();
                ind._account = {status: 'locked', userEmail: 'me@example.com', serverUrl: 'https://vault.example.com',
                    lastSync: new Date(Date.now() - 3 * 3600 * 1000).toISOString()};

                const lockPage = async pw => {
                    ind._showLockView();
                    await sleep(300);
                    const entry = global.stage.get_key_focus()?.get_parent?.();
                    entry.set_text(pw);
                    entry.clutter_text.emit('activate');
                    return entry;
                };
                const statusText = () => {
                    const texts = [];
                    const walk = a => {
                        if (a.style_class?.includes?.('vaultbar-lock-status') && a.visible)
                            texts.push(a.text);
                        a.get_children().forEach(walk);
                    };
                    walk(ind._root);
                    return texts.join('|');
                };

                let entry = await lockPage('wrong');
                await sleep(300);
                log(`unlock phase1: status="${statusText()}" entryText=${entry.get_text().length}chars editable=${entry.clutter_text.editable} busy=${ind._busy}`);
                await shot(ind, 'unlocking');
                await sleep(800);
                log(`unlock phase2: status="${statusText()}"`);
                await sleep(1200);
                log(`wrong pw -> state=${ind._state} busy=${ind._busy} error=${ind._root.get_first_child().get_children().find(a => a.style_class === 'vaultbar-error')?.text}`);

                entry = await lockPage('correct');
                await sleep(1350);
                log(`after unlock: title=${ind._root.get_first_child()?.get_children?.()[1]?.text}`);
                await shot(ind, 'loading-vault');
                await sleep(600);
                log(`vault: state=${ind._state} page=${ind._page} syncRunning=${ind._sync.running} bannerVisible=${ind._syncBanner?.visible} syncBtn=${ind._syncButton?.accessible_name}`);
                await shot(ind, 'syncing');
                await sleep(1500);
                log(`sync failed: running=${ind._sync.running} error="${ind._sync.error}" bannerVisible=${ind._syncBanner?.visible} items=${ind._items.length} page=${ind._page}`);
                await shot(ind, 'sync-error');

                // Retry -> connection refused; then success clears the banner.
                syncImpl = async () => {
                    await sleep(200);
                    throw new Error('request to https://vault.example.com/api/sync failed, reason: connect ECONNREFUSED 1.2.3.4:443');
                };
                await ind._runSync();
                log(`retry refused: "${ind._sync.error}"`);
                syncImpl = async () => {
                    await sleep(200);
                };
                await ind._runSync();
                log(`retry ok: error=${ind._sync.error} bannerVisible=${ind._syncBanner?.visible} lastSync=${ind._account.lastSync ? 'set' : 'unset'}`);

                // Error mapping
                const errs = await import(`file://${ind._extension.path}/lib/errors.js`);
                const bwmod = await import(`file://${ind._extension.path}/lib/bw.js`);
                const h = 'vault.example.com';
                for (const m of ['Invalid master password.', 'socket hang up', 'unable to verify the first certificate',
                    'Bad Gateway', 'getaddrinfo EAI_AGAIN vault.example.com'])
                    log(`describe "${m}" -> ${errs.describeError(new Error(m), h)}`);
                log(`describe timeout -> ${errs.describeError(new bwmod.BwTimeoutError(30000), h)}`);
                log(`timeAgo: ${errs.timeAgo(new Date(Date.now() - 90e3).toISOString())}, ${errs.timeAgo(new Date(Date.now() - 26 * 3600e3).toISOString())}, ${errs.timeAgo(null)}`);

                // Real timeout, one-shot CLI: a process that never finishes is killed.
                const oldPath = ind._settings.get_string('bw-path');
                ind._settings.set_string('bw-path', '/usr/bin/sleep');
                let t = GLib.get_monotonic_time();
                try {
                    await c._cli._run(['20'], {timeoutMs: 1000});
                    log('cli timeout: FAIL no error');
                } catch (e) {
                    log(`cli timeout: ${e.constructor.name} "${e.message}" after ${Math.round((GLib.get_monotonic_time() - t) / 1000)}ms`);
                }
                ind._settings.set_string('bw-path', oldPath);

                // Real timeout, bw serve: a socket that accepts but never answers.
                const Soup = (await import('gi://Soup?version=3.0')).default;
                const sockPath = `${GLib.get_user_runtime_dir()}/vb-hang.sock`;
                GLib.unlink(sockPath);
                const service = new Gio.SocketService();
                const held = [];
                service.add_address(Gio.UnixSocketAddress.new(sockPath), Gio.SocketType.STREAM, Gio.SocketProtocol.DEFAULT, null);
                service.connect('incoming', (_s, conn) => {
                    held.push(conn);
                    return true;
                });
                service.start();
                const serve = c._serve;
                const oldHttp = serve._http;
                serve._http = new Soup.Session({remote_connectable: Gio.UnixSocketAddress.new(sockPath)});
                t = GLib.get_monotonic_time();
                try {
                    await serve._raw('POST', '/sync', null, {timeoutMs: 1000});
                    log('serve timeout: FAIL no error');
                } catch (e) {
                    log(`serve timeout: ${e.constructor.name} "${e.message}" after ${Math.round((GLib.get_monotonic_time() - t) / 1000)}ms`);
                }
                serve._http.abort();
                serve._http = oldHttp;
                service.stop();
                held.forEach(x => x.close(null));
                GLib.unlink(sockPath);

                for (const [k, v] of Object.entries(saved))
                    c[k] = v;
                delete c.isReady;
                void savedReady;
                ind._lock();
                ind._account = null;
            }


            ind._setVaultData(items.map(i => ({...i})), orgs, collections, folders);
            ind._focusTitle = 'github - mozilla firefox';
            ind._showPage('vault', {resetSearch: true});
            await sleep(800);
            await shot(ind, 'vault');
            log(`root visible=${ind._visibleItems.length}`);

            const acme = ind._tree.nodes.get('org:o1');
            ind._browseTo(acme);
            await sleep(500);
            await shot(ind, 'browse-org');
            log(`acme: key=${ind._browseKey} count=${acme.count} visible=${ind._visibleItems.map(i => i.name)}`);

            ind._browseTo(ind._tree.nodes.get('col:org:o1:IT'));
            await sleep(300);
            ind._browseTo(ind._tree.nodes.get('col:org:o1:IT/Servers'));
            await sleep(500);
            await shot(ind, 'browse-collection');
            log(`servers: visible=${ind._visibleItems.map(i => i.name)}`);

            ind._searchText = 'prod';
            ind._renderList();
            log(`scoped search: ${ind._visibleItems.map(i => i.name)}`);
            ind._browseTo(null, {keepSearch: true});
            log(`global search: key=${ind._browseKey} ${ind._visibleItems.map(i => `${i.name}[${i._location}]`)}`);
            ind._searchText = 'acme';
            ind._renderList();
            await sleep(300);
            await shot(ind, 'search');
            log(`search by org name: ${ind._visibleItems.map(i => i.name)}`);

            ind._browseTo(ind._tree.nodes.get('col:org:o1:IT/Servers'));
            ind._browseUp();
            log(`up -> ${ind._browseKey}`);
            ind._browseUp();
            log(`up -> ${ind._browseKey}`);
            ind._browseUp();
            log(`up -> ${ind._browseKey}`);

            for (const it of ind._items) {
                ind._showPage('item', {item: it});
                await sleep(100);
            }
            log('all item pages ok');
            ind._showPage('item', {item: ind._items.find(i => i.name === 'Prod DB')});
            await sleep(500);
            await shot(ind, 'item-location');
            ind._showPage('item', {item: ind._items[0]});
            await sleep(1500);
            await shot(ind, 'item');

            ind._showPage('generator');
            await sleep(4000);
            await shot(ind, 'generator');

            // Crossing another panel button must leave Vaultbar in control.
            const pointer = global.stage.context.get_backend().get_default_seat()
                .create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
            const moveTo = async actor => {
                const [x, y] = actor.get_transformed_position();
                const [w, h] = actor.get_transformed_size();
                pointer.notify_absolute_motion(GLib.get_monotonic_time(), x + w / 2, y + h / 2);
                await sleep(300);
            };
            await moveTo(ind._root);
            await moveTo(Main.panel.statusArea.quickSettings);
            if (!ind.menu.isOpen || !global.stage.get_key_focus() ||
                (global.stage.get_key_focus() !== ind.menu.actor &&
                    !ind.menu.actor.contains(global.stage.get_key_focus())))
                throw new Error('Vaultbar lost focus while hovering Quick Settings');
            log('panel hover retained focus');
            await moveTo(ind._root);

            // --- Escape navigation, with real key events
            const kbd = global.stage.context.get_backend().get_default_seat()
                .create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
            const escape = async () => {
                const t = GLib.get_monotonic_time();
                kbd.notify_keyval(t, Clutter.KEY_Escape, Clutter.KeyState.PRESSED);
                kbd.notify_keyval(t + 1000, Clutter.KEY_Escape, Clutter.KeyState.RELEASED);
                await sleep(300);
            };
            const where = () => `page=${ind._page} node=${ind._browseKey} search="${ind._searchText}" open=${ind.menu.isOpen}`;

            ind._showPage('generator');
            await escape();
            log(`esc from generator -> ${where()}`);

            ind._browseTo(ind._tree.nodes.get('col:org:o1:IT/Servers'));
            ind._showPage('item', {item: ind._items.find(i => i.name === 'Prod DB')});
            await escape();
            log(`esc from item -> ${where()}`);
            ind._searchEntry.set_text('db');
            await sleep(200);
            await escape();
            log(`esc with search -> ${where()}`);
            await escape();
            log(`esc in collection -> ${where()}`);
            await escape();
            await escape();
            log(`esc up to root -> ${where()}`);
            await escape();
            log(`esc at root -> ${where()}`);
            ind.menu.open();
            await sleep(500);

            // --- Debounced search
            ind._showPage('vault', {resetSearch: true});
            const before = ind._visibleItems.length;
            ind._searchEntry.set_text('netflix');
            const immediate = ind._visibleItems.length;
            await sleep(60);
            const mid = ind._visibleItems.length;
            await sleep(150);
            log(`debounce: before=${before} immediate=${immediate} at60ms=${mid} after=${ind._visibleItems.map(i => i.name)}`);
            ind._searchEntry.set_text('core');
            ind._searchEntry.clutter_text.emit('activate');
            log(`enter flushes search -> page=${ind._page} item=${ind._page === 'item' ? 'opened' : '-'}`);

            const client = ind._bw;
            // --- Add / edit / favorite / trash, against a mocked backend
            const calls = [];
            const realBw = {create: client.createItem, edit: client.editItem, del: client.deleteItem};
            let nextId = 100;
            client.createItem = async item => {
                calls.push(['create', item]);
                await sleep(50);
                return {...item, id: `n${nextId++}`, object: 'item', revisionDate: '2026-11-29T00:00:00Z'};
            };
            client.editItem = async (id, item) => {
                calls.push(['edit', id, item]);
                await sleep(50);
                if (item.name === 'FAILME')
                    throw new Error('Server says no');
                return {...item, id, revisionDate: '2026-11-29T01:00:00Z'};
            };
            client.deleteItem = async id => {
                calls.push(['delete', id]);
                await sleep(50);
            };
            const typeText = async text => {
                for (const ch of text) {
                    const t = GLib.get_monotonic_time();
                    const keyval = ch === '\n' ? Clutter.KEY_Return : Clutter.unicode_to_keysym(ch.codePointAt(0));
                    kbd.notify_keyval(t, keyval, Clutter.KeyState.PRESSED);
                    kbd.notify_keyval(t + 500, keyval, Clutter.KeyState.RELEASED);
                    await sleep(20);
                }
                await sleep(100);
            };
            const hasUnderscore = o => Object.keys(o).some(k => k.startsWith('_'));

            // Baseline: does typing into the existing search box log the same Clutter criticals?
            ind._showPage('vault', {resetSearch: true});
            await sleep(300);
            log('typing into search (baseline)');
            await typeText('git');
            log('typing into search done');

            // New login inside a folder: defaults to that folder, typed text lands in the draft.
            ind._showPage('vault', {resetSearch: true});
            ind._browseTo(ind._tree.nodes.get('folder:Banking'));
            ind._startNew();
            await sleep(400);
            log(`new: page=${ind._page} loc=${ind._draft.location} nav=${ind._nav.visible}`);
            await typeText('My Bank');
            log(`typed name -> "${ind._draft.name}"`);
            ind._draft.username = 'alice';
            ind._draft.uris = ['bank.example.com'];
            ind._showPage('edit');
            await sleep(300);
            await shot(ind, 'new-login');

            // Generate fills the password field.
            ind._draft.focus = null;
            const findButtons = (actor, name, out = []) => {
                if (actor.accessible_name === name)
                    out.push(actor);
                for (const c of actor.get_children())
                    findButtons(c, name, out);
                return out;
            };
            findButtons(ind._body, 'Generate password')[0]?.emit('clicked', 1);
            await sleep(4000);
            log(`generated pw length=${ind._draft.password.length}`);

            // Draft survives closing/reopening the popup.
            ind.menu.close();
            await sleep(300);
            ind.menu.open();
            await sleep(400);
            log(`reopen keeps draft: page=${ind._page} name="${ind._draft?.name}"`);

            // Enter in a field saves.
            ind._draft.focus = 'name';
            ind._showPage('edit');
            await sleep(300);
            await typeText('\n');
            await sleep(300);
            const [, created] = calls.find(c => c[0] === 'create') ?? [];
            log(`create payload: name=${created?.name} user=${created?.login?.username} uri=${created?.login?.uris?.[0]?.uri} folder=${created?.folderId} org=${created?.organizationId} pwlen=${created?.login?.password?.length}`);
            log(`after create: page=${ind._page} item=${ind._pageItem?.name} draft=${ind._draft} inBanking=${ind._tree.nodes.get('folder:Banking').items.map(i => i.name)}`);
            await shot(ind, 'created-item');

            // Validation errors stay on the form.
            ind._showPage('vault', {resetSearch: true});
            ind._startNew();
            await ind._saveDraft();
            log(`empty name -> page=${ind._page} error="${ind._draft.error}"`);
            ind._draft.name = 'x';
            ind._draft.totp = 'not a secret!!';
            await ind._saveDraft();
            log(`bad totp -> error="${ind._draft.error}"`);
            await sleep(200);
            await shot(ind, 'form-error');
            ind._draft.totp = '';
            ind._draft.name = '';
            ind._draft.uris = ['https://accounts.example.org/login'];
            const n0 = calls.length;
            await ind._saveDraft();
            log(`name from website -> ${calls[n0]?.[1]?.name}`);

            // Secure note in a collection; Enter in notes inserts a newline.
            ind._browseTo(ind._tree.nodes.get('col:org:o1:IT/Servers'));
            ind._startNew();
            await sleep(200);
            findButtons(ind._body, 'Secure note')[0]?.emit('clicked', 1);
            await sleep(300);
            ind._draft.name = 'Rack codes';
            ind._draft.focus = 'notes';
            ind._showPage('edit');
            await sleep(300);
            await typeText('a\nb');
            log(`notes multiline -> ${JSON.stringify(ind._draft.notes)} page=${ind._page}`);
            await shot(ind, 'new-note');
            const n1 = calls.length;
            await ind._saveDraft();
            const note = calls[n1]?.[1];
            log(`note payload: type=${note?.type} org=${note?.organizationId} cols=${note?.collectionIds} secureNote=${JSON.stringify(note?.secureNote)} login=${note?.login}`);

            // Location picker lists personal, folders and collections for new items.
            ind._browseTo(null);
            ind._startNew();
            log(`new-item locations: ${ind._locationOptions(true).map(o => o.label).join(' | ')}`);
            log(`edit-item locations: ${ind._locationOptions(false).map(o => o.label).join(' | ')}`);
            findButtons(ind._body, 'Save to: My vault')[0]?.emit('clicked', 1);
            await sleep(300);
            await shot(ind, 'location-picker');
            await escape();
            log(`esc on new form -> ${where()} draft=${ind._draft}`);

            // Edit an existing login: keeps other data, strips cached props.
            const gh = ind._items.find(i => i.name === 'GitHub');
            ind._showPage('item', {item: gh});
            await sleep(200);
            await shot(ind, 'item-actions');
            ind._showPage('item', {item: ind._items.find(i => i.name === 'Prod DB')});
            await sleep(200);
            ind._body.get_first_child().get_child()?.get_last_child()?.get_first_child()?.emit('clicked', 1);
            await sleep(300);
            await shot(ind, 'trash-confirm');
            ind._startEdit(gh);
            await sleep(300);
            await shot(ind, 'edit-login');
            ind._draft.password = 'new-secret';
            ind._draft.uris.push('github.io');
            const n2 = calls.length;
            await ind._saveDraft();
            const [, editId, edited] = calls[n2] ?? [];
            log(`edit payload: id=${editId} underscore=${hasUnderscore(edited)} pw=${edited?.login?.password} totpKept=${edited?.login?.totp === TOTP} fields=${edited?.fields?.length} uris=${edited?.login?.uris?.map(u => u.uri)}`);
            log(`after edit: page=${ind._page} pw=${ind._items.find(i => i.id === '1').login.password}`);

            // Server errors are shown on the form and keep the draft.
            ind._startEdit(ind._items.find(i => i.id === '1'));
            ind._draft.name = 'FAILME';
            await ind._saveDraft();
            log(`server error -> page=${ind._page} error="${ind._draft?.error}" saving=${ind._saving}`);
            ind._cancelEdit();

            // Favorite toggle and trash.
            const nf = ind._items.find(i => i.name === 'Netflix');
            ind._showPage('item', {item: nf});
            await ind._toggleFavorite(nf);
            log(`favorite -> ${ind._items.find(i => i.id === '8').favorite} inFavs=${ind._items.filter(i => i.favorite).map(i => i.name)} page=${ind._page}`);
            const nf2 = ind._items.find(i => i.id === '8');
            await ind._deleteItem(nf2);
            log(`delete -> calls=${JSON.stringify(calls.at(-1))} still=${ind._items.some(i => i.id === '8')} page=${ind._page} streaming=${ind._tree.nodes.get('col:org:o2:Streaming').count}`);

            // Generator "Save as new login".
            ind._showPage('generator');
            await sleep(4000);
            findButtons(ind._body, 'Save as new login')[0]?.emit('clicked', 1);
            await sleep(200);
            log(`generator -> page=${ind._page} pwlen=${ind._draft?.password?.length}`);
            ind._cancelEdit();

            client.createItem = realBw.create;
            client.editItem = realBw.edit;
            client.deleteItem = realBw.del;

            // --- bw serve dies while unlocked: lock, and say why on the lock screen
            {
                ind._setVaultData(items.map(i => ({...i})), orgs, collections, folders);
                ind._account = {serverUrl: 'https://vault.example.com'};
                ind._showPage('vault', {resetSearch: true});
                ind._bw._serve._onExit(true, 'FetchError: request to https://vault.example.com/api/config failed, reason: getaddrinfo EAI_AGAIN vault.example.com');
                await sleep(300);
                const err = ind._root.get_first_child().get_children().find(a => a.style_class === 'vaultbar-error');
                log(`serve died while unlocked: state=${ind._state} icon=${ind._panelIcon.icon_name} message="${err?.visible ? err.text : ''}"`);
                await shot(ind, 'serve-died');
                ind._account = null;
            }

            // --- Auto-type into real Wayland windows, and the panel icon
            {
                const src = ind._extension.path;
                const tmp = GLib.get_tmp_dir();
                const procs = [];
                const spawnTarget = (title, file) => {
                    GLib.unlink(file);
                    const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.STDERR_SILENCE});
                    launcher.setenv('WAYLAND_DISPLAY', 'vaultbar-test-0', true);
                    launcher.setenv('GDK_BACKEND', 'wayland', true);
                    procs.push(launcher.spawnv(['gjs', '-m', `${src}/tests/autotype-target.js`, title, file]));
                };
                const readOut = file => {
                    try {
                        return JSON.parse(new TextDecoder().decode(GLib.file_get_contents(file)[1]));
                    } catch (e) {
                        return null;
                    }
                };
                const findWin = title => global.display.list_all_windows().find(w => w.get_title() === title);
                const until = async (test, ms) => {
                    const end = GLib.get_monotonic_time() + ms * 1000;
                    while (!test() && GLib.get_monotonic_time() < end)
                        await sleep(50);
                    return test();
                };
                const focus = async win => {
                    if (ind.menu.isOpen) {
                        ind.menu.close();
                        await sleep(300);
                    }
                    // The headless shell starts in the overview; let it close fully
                    // first, or it hands key focus back to its controls afterwards.
                    if (Main.overview.visible)
                        Main.overview.hide();
                    await until(() => !Main.overview.visible && !Main.overview.animationInProgress, 3000);
                    Main.activateWindow(win);
                    await sleep(200);
                    global.stage.set_key_focus(null); // what clicking into the window does
                    return until(() => global.display.focus_window === win && global.stage.key_focus === null, 2000);
                };
                const shotActor = async (actor, name) => {
                    const [x, y] = actor.get_transformed_position();
                    const [w, h] = actor.get_transformed_size();
                    const f = Gio.File.new_for_path(`/tmp/vaultbar-shot-${name}.png`);
                    const stream = f.replace(null, false, Gio.FileCreateFlags.NONE, null);
                    await new Shell.Screenshot().screenshot_area(Math.floor(x) - 8, Math.floor(y), Math.ceil(w) + 16, Math.ceil(h), stream);
                    stream.close(null);
                };

                const tricky = 'Aa1 !@#$%^&*()_+-=[]{};:\'",.<>/?`~\\|Zz';
                const vault = [...items.map(i => ({...i})),
                    {id: 'at1', type: 1, name: 'Tricky', login: {username: 'User.Name+tag@example.com', password: tricky, totp: TOTP}},
                    {id: 'at2', type: 1, name: 'Longpass', login: {password: 'abcdefghij'.repeat(4)}},
                    {id: 'at3', type: 1, name: 'Unicode', login: {username: 'me', password: 'pässwörd'}}];

                // Panel icon follows the state.
                ind._lock();
                const iconLocked = ind._panelIcon.icon_name;
                await shotActor(ind, 'panel-locked');
                ind._setVaultData(vault, orgs, collections, folders);
                ind._showPage('vault', {resetSearch: true});
                await sleep(200);
                const iconUnlocked = ind._panelIcon.icon_name;
                await shotActor(ind, 'panel-unlocked');
                log(`panel icon: locked=${iconLocked} unlocked=${iconUnlocked} tinted=${ind._panelIcon.has_style_class_name('vaultbar-panel-unlocked')} a11y="${ind.accessible_name}"`);

                const fileA = `${tmp}/vb-at-a.json`;
                spawnTarget('Target A', fileA);
                const okA = await until(() => findWin('Target A') && readOut(fileA), 15000);
                if (!okA) {
                    log('autotype: SKIP (could not start GTK test window)');
                } else {
                    const winA = findWin('Target A');
                    log(`target A focused=${await focus(winA)}`);
                    const tr = ind._items.find(i => i.id === 'at1');

                    ind.menu.open();
                    await sleep(400);
                    log(`typeTarget="${ind._typeTarget?.get_title()}"`);
                    ind._showPage('item', {item: tr});
                    await sleep(300);
                    await shot(ind, 'autotype-item');
                    let t = GLib.get_monotonic_time();
                    await ind._autoType(tr, 'login');
                    await sleep(300);
                    let out = readOut(fileA);
                    log(`login: userOk=${out.user === tr.login.username} passOk=${out.pass === tricky} submitted=${out.submitted} popupOpen=${ind.menu.isOpen} took=${Math.round((GLib.get_monotonic_time() - t) / 1000)}ms`);
                    if (out.pass !== tricky || out.user !== tr.login.username)
                        log(`  got ${JSON.stringify(out)}`);

                    // Password + Enter (focus is now in the password field).
                    ind._settings.set_boolean('autotype-press-enter', true);
                    ind.menu.open();
                    await sleep(300);
                    await ind._autoType(tr, 'password');
                    await sleep(300);
                    out = readOut(fileA);
                    log(`password+enter: appended=${out.pass === tricky + tricky} submitted=${out.submitted}`);
                    ind._settings.reset('autotype-press-enter');

                    // TOTP code
                    ind.menu.open();
                    await sleep(300);
                    const before = getTotpCode();
                    await ind._autoType(tr, 'totp');
                    await sleep(300);
                    out = readOut(fileA);
                    const typedCode = out.pass.slice(tricky.length * 2);
                    log(`totp: typed=${/^\d{6}$/.test(typedCode)} matches=${typedCode === before || typedCode === getTotpCode()}`);

                    // Refusals: non-ASCII, no target window. Nothing may be typed.
                    const snapshot = JSON.stringify(readOut(fileA));
                    ind.menu.open();
                    await sleep(300);
                    await ind._autoType(ind._items.find(i => i.id === 'at3'), 'login');
                    log(`unicode refused: popupOpen=${ind.menu.isOpen} unchanged=${JSON.stringify(readOut(fileA)) === snapshot}`);
                    ind._typeTarget = null;
                    await ind._autoType(tr, 'login');
                    ind._showPage('item', {item: tr});
                    await sleep(200);
                    await shot(ind, 'autotype-no-target');
                    log(`no target refused: unchanged=${JSON.stringify(readOut(fileA)) === snapshot}`);
                    ind.menu.close();
                    await sleep(300);

                    // The window is focused, but a shell widget holds key focus (what made the
                    // first version type into the overview): must refuse.
                    await focus(winA);
                    global.stage.set_key_focus(Main.panel);
                    ind.menu.open();
                    await sleep(300);
                    await ind._autoType(tr, 'login');
                    log(`shell has key focus -> refused: unchanged=${JSON.stringify(readOut(fileA)) === snapshot} keyFocus=${global.stage.key_focus?.constructor?.name}`);
                    global.stage.set_key_focus(null);

                    // Opened from the overview: no target.
                    await focus(winA);
                    Main.overview.show();
                    await until(() => Main.overview.visible, 2000);
                    ind.menu.open();
                    await sleep(300);
                    log(`opened from overview: target=${ind._typeTarget}`);
                    ind.menu.close();
                    Main.overview.hide();
                    await until(() => !Main.overview.visible && !Main.overview.animationInProgress, 3000);
                    await sleep(300);

                    // Switching windows mid-typing stops it; nothing reaches the other window.
                    const fileB = `${tmp}/vb-at-b.json`;
                    spawnTarget('Target B', fileB);
                    await until(() => findWin('Target B') && readOut(fileB), 15000);
                    await sleep(1500); // let B finish activating before focusing A again
                    const winB = findWin('Target B');
                    await focus(winA);
                    const lenOf = o => o.user.length + o.pass.length;
                    const lenBefore = lenOf(readOut(fileA));
                    ind._settings.set_int('autotype-delay-ms', 60);
                    ind.menu.open();
                    await sleep(300);
                    const typing = ind._autoType(ind._items.find(i => i.id === 'at2'), 'password');
                    await sleep(900);
                    Main.activateWindow(winB);
                    await typing;
                    await sleep(300);
                    ind._settings.reset('autotype-delay-ms');
                    const typedA = lenOf(readOut(fileA)) - lenBefore;
                    const outB = readOut(fileB);
                    log(`focus switch: typedIntoA=${typedA}/40 typedIntoB=${JSON.stringify(outB.user + outB.pass)} focusIsB=${global.display.focus_window === winB}`);

                    // Ctrl+Enter from search, with Ctrl still held for a moment.
                    const fileC = `${tmp}/vb-at-c.json`;
                    spawnTarget('Target C', fileC);
                    await until(() => findWin('Target C') && readOut(fileC), 15000);
                    const winC = findWin('Target C');
                    await sleep(1500);
                    await focus(winC);
                    ind.menu.open();
                    await sleep(400);
                    ind._showPage('vault', {resetSearch: true});
                    await sleep(300);
                    ind._searchEntry.set_text('tricky');
                    await sleep(300);
                    const now = GLib.get_monotonic_time();
                    kbd.notify_keyval(now, Clutter.KEY_Control_L, Clutter.KeyState.PRESSED);
                    kbd.notify_keyval(now + 1000, Clutter.KEY_Return, Clutter.KeyState.PRESSED);
                    kbd.notify_keyval(now + 2000, Clutter.KEY_Return, Clutter.KeyState.RELEASED);
                    await sleep(500);
                    const midC = readOut(fileC);
                    kbd.notify_keyval(GLib.get_monotonic_time(), Clutter.KEY_Control_L, Clutter.KeyState.RELEASED);
                    await until(() => readOut(fileC)?.pass === tricky, 4000);
                    out = readOut(fileC);
                    log(`ctrl+enter: waitedForCtrl=${midC.user === ''} userOk=${out.user === tr.login.username} passOk=${out.pass === tricky}`);

                    // Row ▾ menu: open it on a list row, check its options, type from it.
                    const fileD = `${tmp}/vb-at-d.json`;
                    spawnTarget('Target D', fileD);
                    await until(() => findWin('Target D') && readOut(fileD), 15000);
                    await sleep(1500);
                    const winD = findWin('Target D');
                    await focus(winD);
                    ind.menu.open();
                    await sleep(400);
                    ind._showPage('vault', {resetSearch: true});
                    ind._searchEntry.set_text('tricky');
                    await sleep(300);
                    const toggle = findButtons(ind._list, 'More actions')[0];
                    toggle.emit('clicked', 1);
                    await sleep(300);
                    const panel = ind._openActions?.panel;
                    const labels = panel ? panel.get_children().filter(c => c.accessible_name)
                        .map(c => `${c.accessible_name}${c.reactive ? '' : ' (disabled)'}`) : [];
                    log(`row menu: open=${!!panel} focus="${global.stage.key_focus?.accessible_name}" options=${labels.join(' | ')}`);
                    await shot(ind, 'row-menu');
                    await escape();
                    log(`row menu escape: closed=${!ind._openActions} focus="${global.stage.key_focus?.accessible_name}" search="${ind._searchText}" open=${ind.menu.isOpen}`);
                    // Menu key on the row opens it again.
                    findButtons(ind._list, 'Tricky')[0].grab_key_focus();
                    const tk = GLib.get_monotonic_time();
                    kbd.notify_keyval(tk, Clutter.KEY_Menu, Clutter.KeyState.PRESSED);
                    kbd.notify_keyval(tk + 1000, Clutter.KEY_Menu, Clutter.KeyState.RELEASED);
                    await sleep(300);
                    log(`menu key: open=${!!ind._openActions}`);
                    findButtons(ind._openActions.panel, 'Type username and password')[0].emit('clicked', 1);
                    await until(() => readOut(fileD)?.pass === tricky, 5000);
                    out = readOut(fileD);
                    log(`typed from row menu: userOk=${out.user === tr.login.username} passOk=${out.pass === tricky} popupOpen=${ind.menu.isOpen}`);

                    // Without a target window, typing options are disabled but copying works.
                    ind.menu.open();
                    await sleep(300);
                    ind._typeTarget = null;
                    ind._showPage('vault', {resetSearch: true});
                    ind._searchEntry.set_text('tricky');
                    await sleep(300);
                    findButtons(ind._list, 'More actions')[0].emit('clicked', 1);
                    await sleep(200);
                    const p2 = ind._openActions.panel;
                    const typeBtn = findButtons(p2, 'Type username and password')[0];
                    const copyBtn = findButtons(p2, 'Copy password')[0];
                    await shot(ind, 'row-menu-no-target');
                    log(`no target: typeEnabled=${typeBtn.reactive} copyEnabled=${copyBtn.reactive}`);
                    copyBtn.emit('clicked', 1);
                    await sleep(200);
                    const clip = await new Promise(r => St.Clipboard.get_default().get_text(St.ClipboardType.CLIPBOARD, (_c, t) => r(t)));
                    log(`copy from row menu: ok=${clip === tricky} popupOpen=${ind.menu.isOpen}`);
                }
                for (const p of procs)
                    p.force_exit();
                for (const f of ['a', 'b', 'c', 'd'])
                    GLib.unlink(`${tmp}/vb-at-${f}.json`);
                await sleep(300);
            }

            // --- Logged-out fallback should switch back to bw serve once logged in
            if (client._serve.isRunning || client.usingServe) {
                client._serve._stop();
                client._useServe = false;
                client._loggedOutFallback = true;
                const st = await client.status();
                log(`retry-after-login: status=${st.status} serve=${client.usingServe} running=${client._serve.isRunning}`);
            } else {
                log('retry-after-login: skipped (no logged-in profile; run with VAULTBAR_TEST_REAL_BW=1)');
            }

            // Data without organizations: top level should list folders.
            ind._setVaultData(items.filter(i => !i.organizationId).map(i => ({...i})), [], [], folders);
            ind._showPage('vault', {resetSearch: true});
            await sleep(300);
            ind._browseTo(ind._tree.nodes.get('folder:Work/Clients'));
            ind._browseUp();
            log(`no-org up -> ${ind._browseKey}`);
            ind._browseUp();
            log(`no-org up -> ${ind._browseKey}`);

            ind._showPage('vault');
            ind._copy('xyz', 'Password');
            ind._lock();
            log(`locked: ${ind._state} tree=${ind._tree}`);
            log('DONE');
        } catch (e) {
            log(`FAIL ${e}\n${e.stack}`);
        }
    }
}
