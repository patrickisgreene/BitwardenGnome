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

            // --- Logged-out fallback should switch back to bw serve once logged in
            const client = ind._bw;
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
