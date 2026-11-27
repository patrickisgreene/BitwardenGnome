import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {ensureActorVisibleInScrollView} from 'resource:///org/gnome/shell/misc/animationUtils.js';

import {BwNotFoundError} from './bw.js';
import {BitwardenClient} from './serve.js';
import {IconCache, hostFromUri} from './icons.js';
import {getTotp, parseTotp} from './totp.js';
import {PATH_SEP, buildTree, locationLabel, locationSearchText, nodePath} from './tree.js';

const VERTICAL = Clutter.Orientation.VERTICAL;
const CENTER = Clutter.ActorAlign.CENTER;
const MAX_ROWS = 200;
const MASK = '•'.repeat(10);

const ItemType = {LOGIN: 1, NOTE: 2, CARD: 3, IDENTITY: 4, SSH_KEY: 5};
const NODE_ICONS = {
    personal: 'avatar-default-symbolic',
    org: 'network-workgroup-symbolic',
    collection: 'folder-symbolic',
    folder: 'folder-symbolic',
};
const TYPE_ICONS = {
    [ItemType.LOGIN]: 'web-browser-symbolic',
    [ItemType.NOTE]: 'text-x-generic-symbolic',
    [ItemType.CARD]: 'auth-smartcard-symbolic',
    [ItemType.IDENTITY]: 'avatar-default-symbolic',
    [ItemType.SSH_KEY]: 'utilities-terminal-symbolic',
};

// ---------------------------------------------------------------- helpers

function vbox(params = {}) {
    return new St.BoxLayout({orientation: VERTICAL, ...params});
}

function hbox(params = {}) {
    return new St.BoxLayout(params);
}

function label(text, styleClass, params = {}) {
    return new St.Label({text: text ?? '', style_class: styleClass, ...params});
}

function wrap(lbl) {
    lbl.clutter_text.line_wrap = true;
    lbl.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
    lbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
    return lbl;
}

function iconButton(iconName, accessibleName, onClick) {
    const btn = new St.Button({
        style_class: 'vaultbar-icon-button',
        child: new St.Icon({icon_name: iconName, icon_size: 16}),
        can_focus: true,
        accessible_name: accessibleName,
        y_align: CENTER,
    });
    btn.connect('clicked', () => onClick(btn));
    return btn;
}

function itemHosts(item) {
    return (item.login?.uris ?? []).map(u => hostFromUri(u.uri)).filter(Boolean);
}

function itemSubtitle(item) {
    switch (item.type) {
    case ItemType.LOGIN:
        return item.login?.username ?? '';
    case ItemType.CARD: {
        const num = item.card?.number ?? '';
        return [item.card?.brand, num ? `*${num.slice(-4)}` : ''].filter(Boolean).join(', ');
    }
    case ItemType.IDENTITY:
        return [item.identity?.firstName, item.identity?.lastName].filter(Boolean).join(' ');
    default:
        return '';
    }
}

// "accounts.google.com" -> "google", "bbc.co.uk" -> "bbc"
function siteLabel(host) {
    const parts = host.split('.');
    const n = parts.length;
    if (n >= 3 && parts[n - 2].length <= 3 && parts[n - 1].length === 2)
        return parts[n - 3];
    return parts[n - 2] ?? parts[0];
}

function formatTotp(code) {
    return code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}

function passwordMarkup(pw) {
    let out = '';
    for (const ch of pw) {
        const esc = GLib.markup_escape_text(ch, -1);
        if (/[0-9]/.test(ch))
            out += `<span foreground="#62a0ea">${esc}</span>`;
        else if (/[^A-Za-z]/.test(ch))
            out += `<span foreground="#f66151">${esc}</span>`;
        else
            out += esc;
    }
    return out;
}

// ---------------------------------------------------------------- indicator

export const VaultIndicator = GObject.registerClass(
class VaultIndicator extends PanelMenu.Button {
    _init(extension, settings) {
        super._init(0.5, 'Vaultbar', false);

        this._extension = extension;
        this._settings = settings;
        this._bw = new BitwardenClient(settings, {
            // bw serve died while unlocked: its in-memory key is gone.
            onUnexpectedLock: () => {
                if (this._state === 'unlocked')
                    this._lock();
            },
        });
        this._icons = new IconCache(extension.uuid);

        this._state = null; // null | 'locked' | 'unlocked' | 'unauthenticated' | 'error'
        this._account = null;
        this._items = [];
        this._tree = null;
        this._browseKey = null; // key of the tree node being browsed, null = top level
        this._generation = 0; // bumped on lock so stale async loads are dropped
        this._statusPromise = null;
        this._lockAccountLabel = null;
        this._searchText = '';
        this._visibleItems = [];
        this._busy = false;
        this._destroyed = false;
        this._mainView = null;
        this._focusTarget = null;
        this._focusTitle = '';
        this._pendingClipboard = null;

        this._clipboardTimeoutId = 0;
        this._lockTimeoutId = 0;
        this._totpTimeoutId = 0;
        this._focusIdleId = 0;
        this._prefetchId = 0;
        this._searchTimeoutId = 0;

        this.add_child(new St.Icon({
            icon_name: 'dialog-password-symbolic',
            style_class: 'system-status-icon',
        }));

        this.menu.box.add_style_class_name('vaultbar-menu');
        this._root = vbox({style_class: 'vaultbar-root'});
        this.menu.box.add_child(this._root);

        // Escape steps back a level (item -> list, collection -> parent,
        // generator -> vault, search -> cleared) and only closes the popup
        // from the top level. Added once here, so it runs before the
        // PopupMenuManager's controller, which is attached on each open.
        this._escapeController = new Clutter.KeyController();
        this._escapeController.connect('key-press', controller => {
            const [, symbol] = controller.get_key();
            if (symbol === Clutter.KEY_Escape && this._goBack())
                return Clutter.EVENT_STOP;
            return Clutter.EVENT_PROPAGATE;
        });
        this.menu.actor.add_action_full('vaultbar-escape', Clutter.EventPhase.CAPTURE,
            this._escapeController);

        this.menu.connect('open-state-changed', (_menu, open) => {
            if (open)
                this._onMenuOpened();
            else
                this._stopTotpTimer();
        });

        this._settingsChangedId = settings.connect(
            'changed::lock-timeout-minutes', () => this._resetLockTimer());

        this._showMessage({icon: 'dialog-password-symbolic', title: 'Vaultbar'});

        // Start the bw serve process (~1-3 s of Node startup) and learn the
        // login state in the background, so the first open is instant.
        this._prefetchId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 5, () => {
            this._prefetchId = 0;
            this._checkStatus().then(status => {
                if (this._state === null)
                    this._state = status.status === 'unauthenticated' ? 'unauthenticated' : 'locked';
            }).catch(() => {});
            return GLib.SOURCE_REMOVE;
        });
    }

    // ------------------------------------------------------------ lifecycle

    _onMenuOpened() {
        this._focusTitle = (global.display.focus_window?.get_title() ?? '').toLowerCase();
        this._resetLockTimer();

        if (this._busy)
            return;
        if (this._state === 'unlocked') {
            this._showPage('vault', {resetSearch: true});
        } else if (this._state === 'locked') {
            this._showLockView();
        } else if (this._state === null) {
            // Optimistic: show the unlock form right away and confirm the
            // login state in the background.
            this._showLockView();
            this._checkStatus().then(status => {
                if (this._destroyed || this._busy || this._state !== 'locked')
                    return;
                if (status.status === 'unauthenticated')
                    this._showLoggedOut();
            }).catch(e => {
                if (!this._destroyed && !this._busy && this._state === 'locked')
                    this._showError(e);
            });
        } else {
            this._refreshStatus();
        }
    }

    /** Shared, de-duplicated `bw status` call; also refreshes the account label. */
    _checkStatus() {
        if (!this._statusPromise) {
            this._statusPromise = this._bw.status()
                .then(status => {
                    this._account = status;
                    if (this._lockAccountLabel)
                        this._lockAccountLabel.text = this._accountText();
                    return status;
                })
                .finally(() => (this._statusPromise = null));
        }
        return this._statusPromise;
    }

    _accountText() {
        const account = this._account?.userEmail;
        const server = hostFromUri(this._account?.serverUrl ?? '') ?? 'bitwarden.com';
        return account ? `${account} on ${server}` : server;
    }

    async _guard(fn) {
        if (this._busy)
            return;
        this._busy = true;
        try {
            await fn();
        } catch (e) {
            if (!this._destroyed)
                this._showError(e);
        } finally {
            this._busy = false;
        }
    }

    _refreshStatus() {
        return this._guard(async () => {
            this._showLoading('Checking vault…');
            const status = await this._checkStatus();
            if (this._destroyed)
                return;
            if (status.status === 'unauthenticated')
                this._showLoggedOut();
            else if (status.status === 'unlocked' && this._bw.isUnlocked)
                await this._loadVault();
            else
                this._showLockView();
        });
    }

    /**
     * Fetch items, organizations, collections and folders (in parallel; each
     * is a separate multi-second `bw` process). With `silent`, the current
     * view is refreshed in place instead of showing a loading screen.
     */
    async _loadVault({sync = false, silent = false} = {}) {
        const generation = this._generation;
        if (!silent)
            this._showLoading(sync ? 'Syncing…' : 'Loading vault…');
        if (sync)
            await this._bw.sync();
        const optional = p => p.catch(e => {
            console.warn(`Vaultbar: ${e.message}`);
            return [];
        });
        const [items, orgs, collections, folders] = await Promise.all([
            this._bw.listItems(),
            optional(this._bw.listOrganizations()),
            optional(this._bw.listCollections()),
            optional(this._bw.listFolders()),
        ]);
        if (this._destroyed || generation !== this._generation)
            return;

        this._setVaultData(items, orgs, collections, folders);

        if (!silent) {
            this._resetLockTimer();
            this._showPage('vault', {resetSearch: true});
        } else if (this.menu.isOpen && this._page === 'vault') {
            this._showPage('vault');
        }
    }

    _setVaultData(items, orgs, collections, folders) {
        this._items = items
            .filter(i => !i.deletedDate)
            .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''));
        this._tree = buildTree(this._items, orgs, collections, folders);
        for (const item of this._items) {
            item._hosts = itemHosts(item);
            item._location = locationLabel(item);
            item._hay = [item.name, itemSubtitle(item), ...item._hosts, locationSearchText(item)]
                .join('\n').toLowerCase();
        }
        this._state = 'unlocked';
    }

    /** Pull fresh data from the server without blocking the UI (like the browser extension does on unlock). */
    _backgroundSync() {
        const generation = this._generation;
        this._bw.sync().then(() => {
            if (this._destroyed || generation !== this._generation || this._busy)
                return null;
            return this._loadVault({silent: true});
        }).catch(e => console.warn(`Vaultbar: background sync failed: ${e.message}`));
    }

    _lock() {
        this._generation++;
        this._tree = null;
        this._browseKey = null;
        this._items = [];
        this._visibleItems = [];
        this._searchText = '';
        this._state = 'locked';
        this._stopTotpTimer();
        this._removeSource('_lockTimeoutId');
        this._bw.lock();
        this._showLockView();
    }

    destroy() {
        this._destroyed = true;
        this._settings.disconnect(this._settingsChangedId);
        this._removeSource('_prefetchId');
        this._removeSource('_searchTimeoutId');
        this._removeSource('_lockTimeoutId');
        this._removeSource('_totpTimeoutId');
        this._removeSource('_focusIdleId');
        this._removeSource('_clipboardTimeoutId');
        this._clearClipboardIfOurs();
        this._items = [];
        this._bw.lock();
        this._bw.destroy();
        this._icons.destroy();
        super.destroy();
    }

    _removeSource(prop) {
        if (this[prop]) {
            GLib.source_remove(this[prop]);
            this[prop] = 0;
        }
    }

    _resetLockTimer() {
        this._removeSource('_lockTimeoutId');
        const minutes = this._settings.get_int('lock-timeout-minutes');
        if (this._state !== 'unlocked' || minutes <= 0)
            return;
        this._lockTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, minutes * 60, () => {
            this._lockTimeoutId = 0;
            this._lock();
            return GLib.SOURCE_REMOVE;
        });
    }

    // ------------------------------------------------------------ clipboard

    _copy(text, what) {
        if (!text)
            return;
        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
        Main.osdWindowManager.showAll(
            Gio.ThemedIcon.new('edit-copy-symbolic'), `${what} copied`, null, null);
        this._scheduleClipboardClear(text);
        this._resetLockTimer();
        this.menu.close();
    }

    _scheduleClipboardClear(text) {
        this._removeSource('_clipboardTimeoutId');
        this._pendingClipboard = null;
        const seconds = this._settings.get_int('clipboard-clear-seconds');
        if (seconds <= 0)
            return;
        this._pendingClipboard = text;
        this._clipboardTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            this._clipboardTimeoutId = 0;
            this._clearClipboardIfOurs();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Only clear if the clipboard still holds what we put there.
    _clearClipboardIfOurs() {
        const expected = this._pendingClipboard;
        this._pendingClipboard = null;
        if (!expected)
            return;
        const clipboard = St.Clipboard.get_default();
        clipboard.get_text(St.ClipboardType.CLIPBOARD, (_c, current) => {
            if (current === expected)
                clipboard.set_text(St.ClipboardType.CLIPBOARD, '');
        });
    }

    // ------------------------------------------------------------ view plumbing

    _setView(actor) {
        this._focusTarget = null;
        if (actor !== this._mainView)
            this._mainView = null;
        this._root.destroy_all_children();
        this._root.add_child(actor);
    }

    _focusLater(actor) {
        this._focusTarget = actor;
        this._removeSource('_focusIdleId');
        this._focusIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._focusIdleId = 0;
            if (this._focusTarget === actor && this.menu.isOpen)
                actor.grab_key_focus();
            return GLib.SOURCE_REMOVE;
        });
    }

    _showMessage({icon, title, body = '', actionLabel = null, onAction = null, spinner = false}) {
        const box = vbox({style_class: 'vaultbar-message', x_expand: true, y_expand: true, y_align: CENTER});
        box.add_child(new St.Icon({
            icon_name: icon,
            icon_size: 48,
            style_class: spinner ? 'vaultbar-hero-icon vaultbar-dim' : 'vaultbar-hero-icon',
            x_align: CENTER,
        }));
        box.add_child(label(title, 'vaultbar-hero-title', {x_align: CENTER}));
        if (body)
            box.add_child(wrap(label(body, 'vaultbar-hero-body', {x_align: CENTER})));
        if (actionLabel) {
            const btn = new St.Button({
                label: actionLabel,
                style_class: 'vaultbar-primary-button',
                can_focus: true,
                x_align: CENTER,
            });
            btn.connect('clicked', () => onAction());
            box.add_child(btn);
            this._setView(box);
            this._focusLater(btn);
            return;
        }
        this._setView(box);
    }

    _showLoading(text) {
        this._showMessage({icon: 'view-refresh-symbolic', title: text, spinner: true});
    }

    _showLoggedOut() {
        this._state = 'unauthenticated';
        this._showMessage({
            icon: 'avatar-default-symbolic',
            title: 'Not logged in',
            body: 'Run "bw login" in a terminal (and "bw config server <url>" first if you ' +
                  'self-host), then press Retry.',
            actionLabel: 'Retry',
            onAction: () => {
                // Restart bw serve so it picks up a `bw login` done in a terminal.
                this._bw.restart();
                this._refreshStatus();
            },
        });
    }

    _showError(e) {
        this._state = 'error';
        if (e instanceof BwNotFoundError) {
            this._showMessage({
                icon: 'dialog-error-symbolic',
                title: 'Bitwarden CLI not found',
                body: 'Install bitwarden-cli, or set the path to "bw" in Settings.',
                actionLabel: 'Open Settings',
                onAction: () => this._openSettings(),
            });
            return;
        }
        console.error(`Vaultbar: ${e.message}`);
        this._showMessage({
            icon: 'dialog-error-symbolic',
            title: 'Something went wrong',
            body: e.message,
            actionLabel: 'Retry',
            onAction: () => {
                // Restart bw serve so it picks up a `bw login` done in a terminal.
                this._bw.restart();
                this._refreshStatus();
            },
        });
    }

    _openSettings() {
        this.menu.close();
        this._extension.openPreferences();
    }

    // ------------------------------------------------------------ lock screen

    _showLockView(error = null) {
        this._state = 'locked';
        const box = vbox({style_class: 'vaultbar-lock', x_expand: true, y_expand: true, y_align: CENTER});

        box.add_child(new St.Icon({
            icon_name: 'changes-prevent-symbolic',
            icon_size: 48,
            style_class: 'vaultbar-hero-icon',
            x_align: CENTER,
        }));
        box.add_child(label('Your vault is locked', 'vaultbar-hero-title', {x_align: CENTER}));

        const accountLabel = label(this._accountText(), 'vaultbar-hero-body', {x_align: CENTER});
        this._lockAccountLabel = accountLabel;
        accountLabel.connect('destroy', () => {
            if (this._lockAccountLabel === accountLabel)
                this._lockAccountLabel = null;
        });
        box.add_child(accountLabel);

        const entry = new St.PasswordEntry({
            style_class: 'vaultbar-entry',
            hint_text: 'Master password',
            can_focus: true,
            x_expand: true,
        });
        box.add_child(entry);

        const errorLabel = wrap(label(error ?? '', 'vaultbar-error', {visible: !!error}));
        box.add_child(errorLabel);

        const button = new St.Button({
            label: 'Unlock',
            style_class: 'vaultbar-primary-button',
            can_focus: true,
            x_expand: true,
        });
        box.add_child(button);

        const unlock = () => {
            const password = entry.get_text();
            if (!password || this._busy)
                return;
            entry.set_text('');
            this._busy = true;
            button.label = 'Unlocking…';
            button.reactive = false;
            entry.reactive = false;
            (async () => {
                try {
                    await this._bw.unlock(password);
                    await this._loadVault();
                    this._backgroundSync();
                } catch (e) {
                    if (this._destroyed)
                        return;
                    if (e instanceof BwNotFoundError)
                        this._showError(e);
                    else
                        this._showLockView(e.message);
                } finally {
                    this._busy = false;
                }
            })();
        };
        entry.clutter_text.connect('activate', unlock);
        button.connect('clicked', unlock);

        this._setView(box);
        this._focusLater(entry);
    }

    // ------------------------------------------------------------ main view

    _buildMainView() {
        const main = vbox({style_class: 'vaultbar-main', x_expand: true, y_expand: true});
        this._header = hbox({style_class: 'vaultbar-header', x_expand: true});
        this._body = vbox({style_class: 'vaultbar-body', x_expand: true, y_expand: true});
        this._nav = hbox({style_class: 'vaultbar-nav', x_expand: true});
        this._navButtons = {};

        const tabs = [
            ['vault', 'Vault', 'view-list-bullet-symbolic'],
            ['generator', 'Generator', 'view-refresh-symbolic'],
            ['settings', 'Settings', 'preferences-system-symbolic'],
        ];
        for (const [id, text, icon] of tabs) {
            const content = vbox({x_align: CENTER});
            content.add_child(new St.Icon({icon_name: icon, icon_size: 18, x_align: CENTER}));
            content.add_child(label(text, 'vaultbar-nav-label', {x_align: CENTER}));
            const btn = new St.Button({
                child: content,
                style_class: 'vaultbar-nav-button',
                x_expand: true,
                can_focus: true,
                accessible_name: text,
            });
            btn.connect('clicked', () => {
                if (id === 'settings')
                    this._openSettings();
                else
                    this._showPage(id);
            });
            this._nav.add_child(btn);
            this._navButtons[id] = btn;
        }

        main.add_child(this._header);
        main.add_child(this._body);
        main.add_child(this._nav);
        return main;
    }

    /** Handles Escape. Returns true if it navigated, false to let the popup close. */
    _goBack() {
        if (!this.menu.isOpen || this._state !== 'unlocked' || !this._mainView)
            return false;
        if (this._page === 'item' || this._page === 'generator') {
            this._showPage('vault');
            return true;
        }
        if (this._page === 'vault') {
            if (this._searchText) {
                this._searchEntry?.set_text('');
                return true;
            }
            if (this._currentNode()) {
                this._browseUp();
                return true;
            }
        }
        return false;
    }

    _showPage(name, opts = {}) {
        this._removeSource('_searchTimeoutId');
        this._searchEntry = null;
        if (!this._mainView) {
            const view = this._buildMainView();
            this._mainView = view;
            this._setView(view);
        }
        this._stopTotpTimer();
        this._focusTarget = null;
        this._header.destroy_all_children();
        this._body.destroy_all_children();
        this._page = name;

        for (const [id, btn] of Object.entries(this._navButtons)) {
            if (id === name)
                btn.add_style_pseudo_class('checked');
            else
                btn.remove_style_pseudo_class('checked');
        }
        this._nav.visible = name !== 'item';

        if (name === 'vault')
            this._buildVaultPage(opts);
        else if (name === 'item')
            this._buildItemPage(opts.item);
        else if (name === 'generator')
            this._buildGeneratorPage();
    }

    _headerTitle(text) {
        this._header.add_child(label(text, 'vaultbar-title', {x_expand: true, y_align: CENTER}));
    }

    _scroll(child) {
        const scroll = new St.ScrollView({
            style_class: 'vaultbar-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
            y_expand: true,
        });
        scroll.set_child(child);
        return scroll;
    }

    // ------------------------------------------------------------ vault page

    _currentNode() {
        return (this._browseKey && this._tree?.nodes.get(this._browseKey)) || null;
    }

    _browseTo(node, {keepSearch = false} = {}) {
        this._browseKey = node?.key ?? null;
        if (!keepSearch)
            this._searchText = '';
        this._showPage('vault');
    }

    _browseUp() {
        const parent = this._currentNode()?.parent;
        // Without organizations the top level lists folders directly, so
        // "My vault" is never shown as its own level.
        const skip = !parent || parent.kind === 'root' ||
            (parent.kind === 'personal' && !this._tree.hasOrgs);
        this._browseTo(skip ? null : parent);
    }

    /** What the top-level "Browse" section lists. */
    _browseRoots() {
        if (!this._tree)
            return [];
        if (this._tree.hasOrgs)
            return this._tree.root.children;
        return this._tree.nodes.get('personal')?.children ?? [];
    }

    _buildVaultPage({resetSearch = false}) {
        if (resetSearch) {
            this._searchText = '';
            this._browseKey = null;
        }
        const node = this._currentNode();
        if (!node)
            this._browseKey = null;

        if (node) {
            this._header.add_child(iconButton('go-previous-symbolic', 'Back', () => this._browseUp()));
            const title = label(nodePath(node).join(PATH_SEP), 'vaultbar-title vaultbar-path',
                {x_expand: true, y_align: CENTER});
            title.clutter_text.ellipsize = Pango.EllipsizeMode.START;
            this._header.add_child(title);
        } else {
            this._headerTitle('Vault');
        }
        this._header.add_child(iconButton('view-refresh-symbolic', 'Sync vault',
            () => this._guard(() => this._loadVault({sync: true}))));
        this._header.add_child(iconButton('changes-prevent-symbolic', 'Lock vault', () => this._lock()));

        const search = new St.Entry({
            style_class: 'vaultbar-search',
            hint_text: node ? `Search in ${node.name}` : 'Search vault',
            text: this._searchText,
            can_focus: true,
            x_expand: true,
            primary_icon: new St.Icon({icon_name: 'edit-find-symbolic', style_class: 'vaultbar-search-icon'}),
        });
        this._body.add_child(search);

        this._list = vbox({style_class: 'vaultbar-list', x_expand: true});
        this._listScroll = this._scroll(this._list);
        this._body.add_child(this._listScroll);

        this._searchEntry = search;
        // Re-rendering up to MAX_ROWS rows per keystroke is noticeable on big
        // vaults, so render once typing pauses.
        search.clutter_text.connect('text-changed', () => {
            this._searchText = search.get_text();
            this._removeSource('_searchTimeoutId');
            this._searchTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
                this._searchTimeoutId = 0;
                this._renderList();
                return GLib.SOURCE_REMOVE;
            });
        });
        search.clutter_text.connect('activate', () => {
            if (this._searchTimeoutId) {
                this._removeSource('_searchTimeoutId');
                this._renderList();
            }
            const first = this._visibleItems[0];
            if (first)
                this._showPage('item', {item: first});
        });
        search.clutter_text.connect('key-press-event', (_a, event) => {
            const key = event.get_key_symbol();
            if (key === Clutter.KEY_Down) {
                this._list.navigate_focus(null, St.DirectionType.TAB_FORWARD, false);
                return Clutter.EVENT_STOP;
            }
            // Backspace in an empty search box goes up one level.
            if (key === Clutter.KEY_BackSpace && !search.get_text() && this._currentNode()) {
                this._browseUp();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._renderList();
        this._focusLater(search);
    }

    _suggestions() {
        const title = this._focusTitle;
        if (!title)
            return [];
        return this._items.filter(item => item.type === ItemType.LOGIN && item._hosts.some(h => {
            const site = siteLabel(h);
            return site.length >= 3 && title.includes(site);
        })).slice(0, 5);
    }

    _renderList() {
        const list = this._list;
        list.destroy_all_children();
        this._visibleItems = [];

        const node = this._currentNode();
        const showLocation = !node; // inside a collection the location is implied
        const words = this._searchText.trim().toLowerCase().split(/\s+/).filter(Boolean);
        let shown = 0, truncated = false;

        const sectionHeader = (title, count) => {
            const head = hbox({style_class: 'vaultbar-section-header'});
            head.add_child(label(title, 'vaultbar-section-title', {x_expand: true}));
            head.add_child(label(String(count), 'vaultbar-section-count'));
            list.add_child(head);
        };
        const section = (title, items) => {
            if (!items.length)
                return;
            sectionHeader(title, items.length);
            for (const item of items) {
                if (shown >= MAX_ROWS) {
                    truncated = true;
                    break;
                }
                list.add_child(this._buildRow(item, {showLocation}));
                this._visibleItems.push(item);
                shown++;
            }
        };
        const nodeSection = (title, nodes) => {
            if (!nodes.length)
                return;
            sectionHeader(title, nodes.length);
            for (const child of nodes)
                list.add_child(this._buildNodeRow(child));
            shown++;
        };

        if (words.length) {
            const pool = node ? this._items.filter(i => node.ids.has(i.id)) : this._items;
            section('Results', pool.filter(i => words.every(w => i._hay.includes(w))));
            if (node)
                list.add_child(this._buildLinkRow('Search all items instead',
                    () => this._browseTo(null, {keepSearch: true})));
        } else if (node) {
            const childTitle = node.kind === 'org' || node.kind === 'collection' ? 'Collections' : 'Folders';
            nodeSection(childTitle, node.children);
            section('Items', node.items);
        } else {
            section('Suggestions', this._suggestions());
            section('Favorites', this._items.filter(i => i.favorite));
            nodeSection(this._tree?.hasOrgs ? 'Browse' : 'Folders', this._browseRoots());
            section('All items', this._items);
        }

        if (!shown) {
            let text = 'Your vault is empty';
            if (words.length)
                text = 'No matching items';
            else if (node)
                text = `${node.name} is empty`;
            list.insert_child_at_index(label(text, 'vaultbar-empty', {x_align: CENTER}), 0);
        }
        if (truncated)
            list.add_child(label(`Showing the first ${MAX_ROWS} items. Refine your search.`, 'vaultbar-footnote'));
    }

    _buildNodeRow(node) {
        const content = hbox({x_expand: true});
        content.add_child(new St.Bin({
            style_class: 'vaultbar-item-icon',
            child: new St.Icon({icon_name: NODE_ICONS[node.kind] ?? 'folder-symbolic', icon_size: 18}),
            y_align: CENTER,
        }));
        content.add_child(label(node.name, 'vaultbar-row-title', {x_expand: true, y_align: CENTER}));
        content.add_child(label(String(node.count), 'vaultbar-section-count', {y_align: CENTER}));
        content.add_child(new St.Icon({
            icon_name: 'go-next-symbolic',
            icon_size: 16,
            style_class: 'vaultbar-chevron',
            y_align: CENTER,
        }));

        const btn = new St.Button({
            style_class: 'vaultbar-row vaultbar-row-main vaultbar-node-row',
            child: content,
            x_expand: true,
            can_focus: true,
            accessible_name: node.name,
        });
        btn.connect('clicked', () => this._browseTo(node));
        btn.connect('key-focus-in', () => ensureActorVisibleInScrollView(this._listScroll, btn));
        return btn;
    }

    _buildLinkRow(text, onClick) {
        const btn = new St.Button({
            style_class: 'vaultbar-row vaultbar-row-main vaultbar-link-row',
            label: text,
            x_expand: true,
            can_focus: true,
        });
        btn.connect('clicked', onClick);
        return btn;
    }

    _buildRow(item, {showLocation = false} = {}) {
        const row = hbox({style_class: 'vaultbar-row', x_expand: true, track_hover: true, reactive: true});

        const content = hbox({x_expand: true});
        content.add_child(this._itemIcon(item));
        const text = vbox({x_expand: true, y_align: CENTER, style_class: 'vaultbar-row-text'});
        text.add_child(label(item.name, 'vaultbar-row-title'));
        const sub = [itemSubtitle(item), showLocation ? item._location : '']
            .filter(Boolean).join(' · ');
        if (sub)
            text.add_child(label(sub, 'vaultbar-row-subtitle'));
        content.add_child(text);

        const main = new St.Button({
            style_class: 'vaultbar-row-main',
            child: content,
            x_expand: true,
            can_focus: true,
            accessible_name: item.name,
        });
        main.connect('clicked', () => this._showPage('item', {item}));
        main.connect('key-focus-in', () => ensureActorVisibleInScrollView(this._listScroll, row));
        row.add_child(main);

        if (item.type === ItemType.LOGIN) {
            const {username, password, totp} = item.login ?? {};
            if (username)
                row.add_child(iconButton('avatar-default-symbolic', 'Copy username',
                    () => this._copy(username, 'Username')));
            if (password)
                row.add_child(iconButton('dialog-password-symbolic', 'Copy password',
                    () => this._copy(password, 'Password')));
            if (totp && parseTotp(totp))
                row.add_child(iconButton('alarm-symbolic', 'Copy verification code',
                    () => this._copy(getTotp(totp).code, 'Verification code')));
        } else if (item.type === ItemType.CARD && item.card?.number) {
            row.add_child(iconButton('edit-copy-symbolic', 'Copy card number',
                () => this._copy(item.card.number, 'Card number')));
        } else if (item.type === ItemType.NOTE && item.notes) {
            row.add_child(iconButton('edit-copy-symbolic', 'Copy note',
                () => this._copy(item.notes, 'Note')));
        }
        return row;
    }

    _itemIcon(item) {
        const icon = new St.Icon({
            icon_name: TYPE_ICONS[item.type] ?? 'text-x-generic-symbolic',
            icon_size: 20,
        });
        const bin = new St.Bin({style_class: 'vaultbar-item-icon', child: icon, y_align: CENTER});

        const host = item.type === ItemType.LOGIN && this._settings.get_boolean('show-favicons')
            ? item._hosts?.[0] : null;
        if (host) {
            const cached = this._icons.lookup(host);
            if (cached) {
                icon.gicon = cached;
            } else {
                let alive = true;
                icon.connect('destroy', () => (alive = false));
                this._icons.fetch(host).then(gicon => {
                    if (alive && gicon)
                        icon.gicon = gicon;
                });
            }
        }
        return bin;
    }

    // ------------------------------------------------------------ item page

    _buildItemPage(item) {
        this._header.add_child(iconButton('go-previous-symbolic', 'Back', () => this._showPage('vault')));
        this._headerTitle(item.name);
        if (item.favorite)
            this._header.add_child(new St.Icon({icon_name: 'starred-symbolic', icon_size: 16, y_align: CENTER}));

        const box = vbox({style_class: 'vaultbar-detail', x_expand: true});
        const group = title => {
            const card = vbox({style_class: 'vaultbar-card', x_expand: true});
            if (title)
                box.add_child(label(title, 'vaultbar-section-title vaultbar-detail-heading'));
            box.add_child(card);
            return card;
        };
        const field = (card, name, value, opts) => this._field(card, name, value, opts);

        switch (item.type) {
        case ItemType.LOGIN: {
            const login = item.login ?? {};
            const card = group('Login credentials');
            field(card, 'Username', login.username);
            field(card, 'Password', login.password, {secret: true});
            if (login.totp)
                this._totpField(card, login.totp);
            if (login.uris?.length) {
                const sites = group('Websites');
                for (const u of login.uris)
                    field(sites, 'Website', u.uri, {link: true});
            }
            break;
        }
        case ItemType.CARD: {
            const c = item.card ?? {};
            const card = group('Card details');
            field(card, 'Cardholder name', c.cardholderName);
            field(card, 'Number', c.number, {secret: true});
            field(card, 'Brand', c.brand);
            if (c.expMonth || c.expYear)
                field(card, 'Expiration', `${c.expMonth ?? '--'} / ${c.expYear ?? '----'}`);
            field(card, 'Security code', c.code, {secret: true});
            break;
        }
        case ItemType.IDENTITY: {
            const id = item.identity ?? {};
            const personal = group('Personal details');
            field(personal, 'Name', [id.title, id.firstName, id.middleName, id.lastName].filter(Boolean).join(' '));
            field(personal, 'Username', id.username);
            field(personal, 'Company', id.company);
            const ident = group('Identification');
            field(ident, 'Social security number', id.ssn, {secret: true});
            field(ident, 'Passport number', id.passportNumber, {secret: true});
            field(ident, 'License number', id.licenseNumber);
            const contact = group('Contact info');
            field(contact, 'Email', id.email);
            field(contact, 'Phone', id.phone);
            const address = [id.address1, id.address2, id.address3,
                [id.city, id.state, id.postalCode].filter(Boolean).join(', '), id.country]
                .filter(Boolean).join('\n');
            field(contact, 'Address', address, {multiline: true});
            break;
        }
        case ItemType.SSH_KEY: {
            const k = item.sshKey ?? {};
            const card = group('SSH key');
            field(card, 'Private key', k.privateKey, {secret: true});
            field(card, 'Public key', k.publicKey, {multiline: true});
            field(card, 'Fingerprint', k.keyFingerprint);
            break;
        }
        }

        if (item.notes)
            field(group('Notes'), 'Notes', item.notes, {multiline: true});

        const custom = (item.fields ?? []).filter(f => f.type !== 3);
        if (custom.length) {
            const card = group('Custom fields');
            for (const f of custom)
                field(card, f.name || 'Field', f.value, {secret: f.type === 1});
        }

        // Hide groups that ended up empty.
        for (const child of box.get_children()) {
            if (child.has_style_class_name?.('vaultbar-card') && child.get_n_children() === 0) {
                const heading = box.get_child_at_index(box.get_children().indexOf(child) - 1);
                child.hide();
                heading?.hide();
            }
        }

        const locations = (item._locations ?? []).filter(n => n.kind !== 'personal');
        if (locations.length) {
            box.add_child(label('Location', 'vaultbar-section-title vaultbar-detail-heading'));
            const card = vbox({style_class: 'vaultbar-card vaultbar-location-card', x_expand: true});
            for (const node of locations) {
                const content = hbox({x_expand: true});
                content.add_child(new St.Icon({
                    icon_name: NODE_ICONS[node.kind] ?? 'folder-symbolic',
                    icon_size: 16,
                    style_class: 'vaultbar-location-icon',
                    y_align: CENTER,
                }));
                content.add_child(label(nodePath(node).join(PATH_SEP), 'vaultbar-field-value',
                    {x_expand: true, y_align: CENTER}));
                content.add_child(new St.Icon({
                    icon_name: 'go-next-symbolic', icon_size: 16, style_class: 'vaultbar-chevron', y_align: CENTER,
                }));
                const btn = new St.Button({
                    style_class: 'vaultbar-location-row', child: content, x_expand: true, can_focus: true,
                });
                btn.connect('clicked', () => this._browseTo(node));
                card.add_child(btn);
            }
            box.add_child(card);
        }

        if (item.revisionDate) {
            const date = new Date(item.revisionDate).toLocaleString();
            box.add_child(label(`Last edited: ${date}`, 'vaultbar-footnote'));
        }

        this._body.add_child(this._scroll(box));
    }

    _field(card, name, value, {secret = false, link = false, multiline = false} = {}) {
        if (value === null || value === undefined || value === '')
            return null;

        const row = hbox({style_class: 'vaultbar-field', x_expand: true});
        const text = vbox({x_expand: true, y_align: CENTER});
        text.add_child(label(name, 'vaultbar-field-label'));
        const valueLabel = label(secret ? MASK : value, 'vaultbar-field-value');
        if (multiline)
            wrap(valueLabel);
        text.add_child(valueLabel);
        row.add_child(text);

        if (secret) {
            let shown = false;
            row.add_child(iconButton('view-reveal-symbolic', `Show ${name}`, btn => {
                shown = !shown;
                valueLabel.text = shown ? value : MASK;
                if (shown)
                    valueLabel.add_style_class_name('vaultbar-mono');
                else
                    valueLabel.remove_style_class_name('vaultbar-mono');
                btn.child.icon_name = shown ? 'view-conceal-symbolic' : 'view-reveal-symbolic';
            }));
        }
        if (link)
            row.add_child(iconButton('web-browser-symbolic', 'Open website', () => this._openUri(value)));
        row.add_child(iconButton('edit-copy-symbolic', `Copy ${name}`, () => this._copy(value, name)));

        card.add_child(row);
        return {row, valueLabel};
    }

    _totpField(card, raw) {
        const params = parseTotp(raw);
        if (!params)
            return;

        const row = hbox({style_class: 'vaultbar-field', x_expand: true});
        const text = vbox({x_expand: true, y_align: CENTER});
        text.add_child(label('Verification code (TOTP)', 'vaultbar-field-label'));
        const codeLabel = label('', 'vaultbar-field-value vaultbar-mono vaultbar-totp');
        text.add_child(codeLabel);
        row.add_child(text);
        const timer = label('', 'vaultbar-totp-timer', {y_align: CENTER});
        row.add_child(timer);
        row.add_child(iconButton('edit-copy-symbolic', 'Copy verification code',
            () => this._copy(getTotp(params).code, 'Verification code')));
        card.add_child(row);

        const update = () => {
            const {code, remaining} = getTotp(params);
            codeLabel.text = formatTotp(code);
            timer.text = `${remaining}s`;
            if (remaining <= 5)
                timer.add_style_class_name('vaultbar-totp-expiring');
            else
                timer.remove_style_class_name('vaultbar-totp-expiring');
        };
        update();
        this._totpTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            update();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopTotpTimer() {
        this._removeSource('_totpTimeoutId');
    }

    _openUri(raw) {
        let uri = raw.trim();
        if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(uri))
            uri = `https://${uri}`;
        if (!/^https?:\/\//i.test(uri))
            return;
        this.menu.close();
        try {
            Gio.AppInfo.launch_default_for_uri(uri, global.create_app_launch_context(0, -1));
        } catch (e) {
            console.error(`Vaultbar: failed to open ${uri}: ${e.message}`);
        }
    }

    // ------------------------------------------------------------ generator page

    _buildGeneratorPage() {
        this._headerTitle('Generator');

        const box = vbox({style_class: 'vaultbar-detail', x_expand: true});
        const s = this._settings;

        const out = vbox({style_class: 'vaultbar-card', x_expand: true});
        const pwLabel = wrap(label('…', 'vaultbar-generated'));
        out.add_child(pwLabel);
        const actions = hbox({x_align: Clutter.ActorAlign.END});
        let current = '';
        let token = 0;
        const regenerate = async () => {
            const mine = ++token;
            try {
                const pw = await this._bw.generate({
                    length: s.get_int('generator-length'),
                    uppercase: s.get_boolean('generator-uppercase'),
                    lowercase: s.get_boolean('generator-lowercase'),
                    numbers: s.get_boolean('generator-numbers'),
                    special: s.get_boolean('generator-special'),
                });
                if (this._destroyed || mine !== token || this._page !== 'generator')
                    return;
                current = pw;
                pwLabel.clutter_text.set_markup(passwordMarkup(pw));
            } catch (e) {
                if (!this._destroyed && mine === token && this._page === 'generator')
                    pwLabel.text = e.message;
            }
        };
        actions.add_child(iconButton('view-refresh-symbolic', 'Generate new password', () => regenerate()));
        actions.add_child(iconButton('edit-copy-symbolic', 'Copy password', () => this._copy(current, 'Password')));
        out.add_child(actions);
        box.add_child(out);

        box.add_child(label('Options', 'vaultbar-section-title vaultbar-detail-heading'));
        const opts = vbox({style_class: 'vaultbar-card', x_expand: true});

        // Length stepper
        const lenRow = hbox({style_class: 'vaultbar-field', x_expand: true});
        lenRow.add_child(label('Length', 'vaultbar-option-label', {x_expand: true, y_align: CENTER}));
        const lenValue = label(String(s.get_int('generator-length')), 'vaultbar-length', {y_align: CENTER});
        const step = delta => {
            const len = Math.max(5, Math.min(128, s.get_int('generator-length') + delta));
            s.set_int('generator-length', len);
            lenValue.text = String(len);
            regenerate();
        };
        lenRow.add_child(iconButton('list-remove-symbolic', 'Shorter', () => step(-1)));
        lenRow.add_child(lenValue);
        lenRow.add_child(iconButton('list-add-symbolic', 'Longer', () => step(1)));
        opts.add_child(lenRow);

        const toggles = [
            ['generator-uppercase', 'A-Z'],
            ['generator-lowercase', 'a-z'],
            ['generator-numbers', '0-9'],
            ['generator-special', '!@#$%^&*'],
        ];
        const switches = [];
        for (const [key, text] of toggles) {
            const row = hbox({style_class: 'vaultbar-field', x_expand: true});
            row.add_child(label(text, 'vaultbar-option-label', {x_expand: true, y_align: CENTER}));
            const sw = new PopupMenu.Switch(s.get_boolean(key));
            sw.can_focus = true;
            sw.connect('notify::state', () => {
                // Keep at least one character set enabled.
                if (!sw.state && switches.every(o => o === sw || !o.state)) {
                    sw.state = true;
                    return;
                }
                if (s.get_boolean(key) !== sw.state) {
                    s.set_boolean(key, sw.state);
                    regenerate();
                }
            });
            switches.push(sw);
            row.add_child(sw);
            opts.add_child(row);
        }
        box.add_child(opts);

        this._body.add_child(this._scroll(box));
        regenerate();
    }
});
