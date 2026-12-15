// Drives Vaultbar's UI with fake vault data inside a headless test shell.
// Used by tests/smoke-test.sh; never install this in a real session.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';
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
