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
import {Spinner} from 'resource:///org/gnome/shell/ui/animation.js';

import {BwNotFoundError} from './bw.js';
import {BitwardenClient} from './serve.js';
import {describeError, timeAgo} from './errors.js';
import {AutoTypeError, AutoTyper, ENTER, TAB, canType, capsLockOn, waitFor, waitForModifiersReleased} from './autotype.js';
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
// Panel icon per state, so the vault state is visible without opening the popup.
const PANEL_ICONS = {
    unlocked: 'changes-allow-symbolic',
    unauthenticated: 'dialog-warning-symbolic',
    error: 'dialog-warning-symbolic',
};
const PANEL_DESCRIPTIONS = {
    unlocked: 'unlocked',
    unauthenticated: 'not logged in',
    error: 'error',
};

function isCtrlEnter(event) {
    const key = event.get_key_symbol();
    return (key === Clutter.KEY_Return || key === Clutter.KEY_KP_Enter) &&
        (event.get_state() & Clutter.ModifierType.CONTROL_MASK) !== 0;
}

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

function spinner(size) {
    const s = new Spinner(size, {animate: true});
    s.play();
    return s;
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

/** A copy of a vault item without Vaultbar's cached `_` properties, safe to send back to `bw`. */
function cleanItem(item) {
    const copy = {};
    for (const [k, v] of Object.entries(item)) {
        if (!k.startsWith('_'))
            copy[k] = v;
    }
    return JSON.parse(JSON.stringify(copy));
}

// Bitwarden clients store websites with a scheme; add https:// like they do.
function normalizeUri(uri) {
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(uri) ? uri : `https://${uri}`;
}

// ---------------------------------------------------------------- indicator

export const VaultIndicator = GObject.registerClass(
class VaultIndicator extends PanelMenu.Button {
    _init(extension, settings) {
        super._init(0.5, 'Vaultbar', false);

        this._extension = extension;
        this._settings = settings;
        this._bw = new BitwardenClient(settings, {
            // bw serve died while unlocked: its in-memory key is gone. Say
            // so, instead of silently asking for the password again.
            onUnexpectedLock: reason => {
                if (this._state !== 'unlocked')
                    return;
                this._lock();
                const detail = reason ? ` (${this._describe(new Error(reason))})` : '';
                this._showLockView(`The Bitwarden CLI stopped unexpectedly${detail}, so the vault ` +
                    'was locked. Unlock again to continue.');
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
        this._typeTarget = null; // window that had focus when the popup opened
        this._typer = new AutoTyper();
        this._typing = false;
        this._pendingClipboard = null;
        this._draft = null; // unsaved new/edited item; survives closing the popup
        this._saving = false;
        this._pageItem = null;
        this._vaultMeta = {orgs: [], collections: [], folders: []};
        this._sync = {running: false, error: null};
        this._syncBanner = null;
        this._syncButton = null;

        this._clipboardTimeoutId = 0;
        this._lockTimeoutId = 0;
        this._totpTimeoutId = 0;
        this._focusIdleId = 0;
        this._prefetchId = 0;
        this._searchTimeoutId = 0;

        this._panelIcon = new St.Icon({style_class: 'system-status-icon vaultbar-panel-icon'});
        this.add_child(this._panelIcon);
        this._updatePanelIcon();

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

    // Every state change goes through here, so the panel icon always matches.
    get _state() {
        return this._vaultState ?? null;
    }

    set _state(value) {
        this._vaultState = value;
        this._updatePanelIcon();
    }

    _updatePanelIcon() {
        const icon = this._panelIcon;
        if (!icon)
            return;
        const state = this._state;
        icon.icon_name = PANEL_ICONS[state] ?? 'changes-prevent-symbolic';
        if (state === 'unlocked')
            icon.add_style_class_name('vaultbar-panel-unlocked');
        else
            icon.remove_style_class_name('vaultbar-panel-unlocked');
        this.accessible_name = `Vaultbar: ${PANEL_DESCRIPTIONS[state] ?? 'locked'}`;
    }

    // ------------------------------------------------------------ lifecycle

    _onMenuOpened() {
        const focusWindow = global.display.focus_window;
        // From the overview there is no window to type into.
        this._typeTarget = Main.overview.visible ? null : focusWindow ?? null;
        this._focusTitle = (focusWindow?.get_title() ?? '').toLowerCase();
        this._resetLockTimer();

        if (this._busy)
            return;
        if (this._state === 'unlocked') {
            if (this._draft)
                this._showPage('edit');
            else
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

    _serverHost() {
        return hostFromUri(this._account?.serverUrl ?? '') ?? 'bitwarden.com';
    }

    _accountText() {
        const account = this._account?.userEmail;
        const server = this._serverHost();
        return account ? `${account} on ${server}` : server;
    }

    _describe(e) {
        return describeError(e, this._serverHost());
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
     * Fetch items, organizations, collections and folders from the local
     * cache (in parallel; with the one-shot fallback each is a separate
     * multi-second `bw` process). With `silent`, the current view is
     * refreshed in place instead of showing a loading screen.
     */
    async _loadVault({silent = false} = {}) {
        const generation = this._generation;
        if (!silent)
            this._showLoading('Loading vault…');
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
        } else if (this.menu.isOpen && this._page === 'item') {
            // Show the refreshed copy of the open item (or the list if it's gone).
            const item = this._items.find(i => i.id === this._pageItem?.id);
            this._showPage(item ? 'item' : 'vault', {item});
        }
    }

    _setVaultData(items, orgs, collections, folders) {
        this._vaultMeta = {orgs, collections, folders};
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

    /**
     * Pull fresh data from the server without blocking the UI (like the
     * browser extension does on unlock). Progress and failures show in a
     * banner on the vault page; the cached vault stays usable meanwhile.
     */
    async _runSync() {
        if (this._sync.running || this._state !== 'unlocked')
            return;
        const generation = this._generation;
        const stale = () => this._destroyed || generation !== this._generation;
        this._sync = {running: true, error: null};
        this._updateSyncUi();
        try {
            await this._bw.sync();
            if (stale())
                return;
            if (this._account)
                this._account.lastSync = new Date().toISOString();
            this._sync = {running: false, error: null};
            if (!this._busy)
                await this._loadVault({silent: true});
        } catch (e) {
            if (stale())
                return;
            console.warn(`Vaultbar: sync failed: ${e.message}`);
            this._sync = {running: false, error: this._describe(e)};
        }
        if (!stale())
            this._updateSyncUi();
    }

    _updateSyncUi() {
        if (this._syncButton) {
            const running = this._sync.running;
            this._syncButton.child = running
                ? spinner(16)
                : new St.Icon({icon_name: 'view-refresh-symbolic', icon_size: 16});
            this._syncButton.reactive = !running;
            this._syncButton.accessible_name = running ? 'Syncing…' : 'Sync vault';
        }
        if (this._syncBanner)
            this._renderSyncBanner(this._syncBanner);
    }

    _renderSyncBanner(banner) {
        banner.destroy_all_children();
        const {running, error} = this._sync;
        banner.visible = running || !!error;
        banner.remove_style_class_name('vaultbar-banner-warning');
        if (running) {
            const row = hbox({x_expand: true});
            row.add_child(spinner(16));
            row.add_child(label(`Syncing with ${this._serverHost()}…`, 'vaultbar-banner-text',
                {x_expand: true, y_align: CENTER}));
            banner.add_child(row);
            return;
        }
        if (!error)
            return;

        banner.add_style_class_name('vaultbar-banner-warning');
        const row = hbox({x_expand: true});
        row.add_child(new St.Icon({
            icon_name: 'dialog-warning-symbolic', icon_size: 16,
            style_class: 'vaultbar-banner-icon', y_align: Clutter.ActorAlign.START,
        }));
        const text = vbox({x_expand: true});
        text.add_child(label("Couldn't sync your vault", 'vaultbar-banner-title'));
        text.add_child(wrap(label(error, 'vaultbar-banner-text')));
        const ago = timeAgo(this._account?.lastSync);
        text.add_child(wrap(label(ago
            ? `Showing items from the last successful sync (${ago}).`
            : 'Showing the items saved on this computer.', 'vaultbar-banner-note')));
        const actions = hbox({style_class: 'vaultbar-banner-actions'});
        const retry = new St.Button({label: 'Retry', style_class: 'vaultbar-banner-button', can_focus: true});
        retry.connect('clicked', () => this._runSync());
        actions.add_child(retry);
        const dismiss = new St.Button({label: 'Dismiss', style_class: 'vaultbar-banner-button vaultbar-banner-flat', can_focus: true});
        dismiss.connect('clicked', () => {
            this._sync = {running: false, error: null};
            this._updateSyncUi();
            this._searchEntry?.grab_key_focus();
        });
        actions.add_child(dismiss);
        text.add_child(actions);
        row.add_child(text);
        banner.add_child(row);
    }

    _lock() {
        this._generation++;
        this._tree = null;
        this._browseKey = null;
        this._items = [];
        this._visibleItems = [];
        this._searchText = '';
        this._draft = null;
        this._pageItem = null;
        this._vaultMeta = {orgs: [], collections: [], folders: []};
        this._sync = {running: false, error: null};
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
        this._typer.destroy();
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
        // Keep Escape working when the outgoing view owns keyboard focus.
        if (this.menu.isOpen)
            this.menu.actor.grab_key_focus();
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

    _showMessage({icon, title, body = '', actionLabel = null, onAction = null, spinner: showSpinner = false}) {
        const box = vbox({style_class: 'vaultbar-message', x_expand: true, y_expand: true, y_align: CENTER});
        if (showSpinner) {
            const s = spinner(32);
            s.x_align = CENTER;
            s.add_style_class_name('vaultbar-hero-spinner');
            box.add_child(s);
        } else {
            box.add_child(new St.Icon({
                icon_name: icon,
                icon_size: 48,
                style_class: 'vaultbar-hero-icon',
                x_align: CENTER,
            }));
        }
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
        this._showMessage({icon: null, title: text, spinner: true});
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
            body: this._describe(e),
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

        const statusLabel = wrap(label('', 'vaultbar-lock-status', {x_align: CENTER, visible: false}));
        box.add_child(statusLabel);

        const unlock = () => {
            const password = entry.get_text();
            if (!password || this._busy)
                return;
            this._busy = true;

            // Keep the (masked) password visible but locked while it is
            // checked, so it's clear what is happening.
            entry.clutter_text.editable = false;
            entry.reactive = false;
            entry.add_style_pseudo_class('insensitive');
            errorLabel.hide();
            const content = hbox({x_align: CENTER, style_class: 'vaultbar-button-content'});
            content.add_child(spinner(16));
            content.add_child(label('Unlocking…', null, {y_align: CENTER}));
            button.child = content;
            button.reactive = false;
            button.add_style_pseudo_class('insensitive');
            const setStatus = text => {
                statusLabel.text = text;
                statusLabel.show();
            };

            (async () => {
                try {
                    if (!this._bw.isReady) {
                        setStatus('Starting the Bitwarden CLI…');
                        await this._bw.warmUp();
                    }
                    setStatus('Checking your master password…');
                    await this._bw.unlock(password);
                    await this._loadVault();
                    this._runSync();
                } catch (e) {
                    if (this._destroyed)
                        return;
                    if (e instanceof BwNotFoundError)
                        this._showError(e);
                    else
                        this._showLockView(this._describe(e));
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
        if (this._page === 'edit') {
            this._cancelEdit();
            return true;
        }
        if (this._page === 'item' || this._page === 'generator') {
            this._showPage('vault');
            return true;
        }
        if (this._page === 'vault') {
            if (this._openActions) {
                this._closeRowActions({refocus: true});
                return true;
            }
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
        if (this.menu.isOpen)
            this.menu.actor.grab_key_focus();
        this._header.destroy_all_children();
        this._body.destroy_all_children();
        this._page = name;

        for (const [id, btn] of Object.entries(this._navButtons)) {
            if (id === name)
                btn.add_style_pseudo_class('checked');
            else
                btn.remove_style_pseudo_class('checked');
        }
        this._nav.visible = name !== 'item' && name !== 'edit';
        this._pageItem = name === 'item' ? opts.item : null;

        if (name === 'vault')
            this._buildVaultPage(opts);
        else if (name === 'item')
            this._buildItemPage(opts.item);
        else if (name === 'edit')
            this._buildEditPage();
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
        this._header.add_child(iconButton('list-add-symbolic', 'New item', () => this._startNew()));
        const syncButton = iconButton('view-refresh-symbolic', 'Sync vault', () => this._runSync());
        this._syncButton = syncButton;
        syncButton.connect('destroy', () => {
            if (this._syncButton === syncButton)
                this._syncButton = null;
        });
        this._header.add_child(syncButton);
        this._header.add_child(iconButton('changes-prevent-symbolic', 'Lock vault', () => this._lock()));

        const search = new St.Entry({
            style_class: 'vaultbar-search',
            hint_text: node ? `Search in ${node.name}` : 'Search vault',
            text: this._searchText,
            can_focus: true,
            x_expand: true,
            primary_icon: new St.Icon({icon_name: 'edit-find-symbolic', style_class: 'vaultbar-search-icon'}),
        });
        const banner = vbox({style_class: 'vaultbar-banner', x_expand: true});
        this._syncBanner = banner;
        banner.connect('destroy', () => {
            if (this._syncBanner === banner)
                this._syncBanner = null;
        });
        this._body.add_child(banner);
        this._updateSyncUi();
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
            // Ctrl+Enter auto-types the first matching login.
            if (isCtrlEnter(event)) {
                if (this._searchTimeoutId) {
                    this._removeSource('_searchTimeoutId');
                    this._renderList();
                }
                const first = this._visibleItems.find(i => i.type === ItemType.LOGIN);
                if (first)
                    this._autoType(first, 'login');
                return Clutter.EVENT_STOP;
            }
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
        this._openActions = null;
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

            // ▾ opens the full action menu (auto-type and copy) under the row.
            if (username || password) {
                const wrapper = vbox({x_expand: true});
                const toggle = iconButton('pan-down-symbolic', 'More actions',
                    btn => this._toggleRowActions(item, wrapper, btn));
                row.add_child(toggle);
                main.connect('key-press-event', (_a, event) => {
                    if (isCtrlEnter(event)) {
                        this._autoType(item, 'login');
                        return Clutter.EVENT_STOP;
                    }
                    const key = event.get_key_symbol();
                    const shiftF10 = key === Clutter.KEY_F10 &&
                        (event.get_state() & Clutter.ModifierType.SHIFT_MASK) !== 0;
                    if (key === Clutter.KEY_Menu || shiftF10) {
                        this._toggleRowActions(item, wrapper, toggle);
                        return Clutter.EVENT_STOP;
                    }
                    return Clutter.EVENT_PROPAGATE;
                });
                wrapper.add_child(row);
                return wrapper;
            }
        } else if (item.type === ItemType.CARD && item.card?.number) {
            row.add_child(iconButton('edit-copy-symbolic', 'Copy card number',
                () => this._copy(item.card.number, 'Card number')));
        } else if (item.type === ItemType.NOTE && item.notes) {
            row.add_child(iconButton('edit-copy-symbolic', 'Copy note',
                () => this._copy(item.notes, 'Note')));
        }
        return row;
    }

    _closeRowActions({refocus = false} = {}) {
        const open = this._openActions;
        this._openActions = null;
        if (!open)
            return;
        open.panel.destroy();
        open.toggle.child.icon_name = 'pan-down-symbolic';
        open.toggle.accessible_name = 'More actions';
        if (refocus)
            open.toggle.grab_key_focus();
    }

    _toggleRowActions(item, wrapper, toggle) {
        const wasOpen = this._openActions?.wrapper === wrapper;
        this._closeRowActions();
        if (wasOpen) {
            toggle.grab_key_focus();
            return;
        }

        const panel = this._buildRowActions(item);
        wrapper.add_child(panel);
        toggle.child.icon_name = 'pan-up-symbolic';
        toggle.accessible_name = 'Fewer actions';
        this._openActions = {wrapper, panel, toggle};
        panel.connect('destroy', () => {
            if (this._openActions?.panel === panel)
                this._openActions = null;
        });
        this._resetLockTimer();
        // Focus the first enabled action, and scroll the menu into view.
        const first = panel.get_children().find(c => c instanceof St.Button && c.reactive);
        (first ?? toggle).grab_key_focus();
        ensureActorVisibleInScrollView(this._listScroll, panel);
    }

    _buildRowActions(item) {
        const {username, password, totp} = item.login ?? {};
        const hasTotp = !!(totp && parseTotp(totp));
        const canType = !!this._typeTarget;
        const panel = vbox({style_class: 'vaultbar-row-actions', x_expand: true});

        const action = (icon, text, onClick, {enabled = true} = {}) => {
            const content = hbox({x_expand: true});
            content.add_child(new St.Icon({
                icon_name: icon, icon_size: 16, style_class: 'vaultbar-action-icon', y_align: CENTER,
            }));
            content.add_child(label(text, null, {x_expand: true, y_align: CENTER}));
            const btn = new St.Button({
                style_class: 'vaultbar-action-row', child: content, x_expand: true,
                can_focus: enabled, reactive: enabled, accessible_name: text,
            });
            if (!enabled)
                btn.add_style_pseudo_class('insensitive');
            btn.connect('clicked', onClick);
            panel.add_child(btn);
        };
        const separator = () => panel.add_child(new St.Widget({style_class: 'vaultbar-action-separator', x_expand: true}));

        const typeLogin = username && password ? 'Type username and password'
            : password ? 'Type password' : 'Type username';
        action('input-keyboard-symbolic', typeLogin, () => this._autoType(item, 'login'), {enabled: canType});
        if (username && password)
            action('input-keyboard-symbolic', 'Type password', () => this._autoType(item, 'password'), {enabled: canType});
        if (hasTotp)
            action('input-keyboard-symbolic', 'Type verification code', () => this._autoType(item, 'totp'), {enabled: canType});
        separator();
        if (username)
            action('avatar-default-symbolic', 'Copy username', () => this._copy(username, 'Username'));
        if (password)
            action('dialog-password-symbolic', 'Copy password', () => this._copy(password, 'Password'));
        if (hasTotp)
            action('alarm-symbolic', 'Copy verification code', () => this._copy(getTotp(totp).code, 'Verification code'));

        const hint = canType
            ? `Types into “${this._typeTargetTitle()}”`
            : 'To type, open Vaultbar from the window you want to type into.';
        const hintLabel = label(hint, 'vaultbar-autotype-hint vaultbar-action-hint');
        // Shorten long window titles, but let the explanation wrap.
        if (canType)
            hintLabel.clutter_text.ellipsize = Pango.EllipsizeMode.MIDDLE;
        else
            wrap(hintLabel);
        panel.add_child(hintLabel);
        return panel;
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
        this._header.add_child(iconButton(item.favorite ? 'starred-symbolic' : 'non-starred-symbolic',
            item.favorite ? 'Remove from favorites' : 'Add to favorites', () => this._toggleFavorite(item)));
        if (item.edit !== false)
            this._header.add_child(iconButton('document-edit-symbolic', 'Edit item', () => this._startEdit(item)));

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
            if (login.username || login.password)
                box.add_child(this._buildAutoTypeBar(item));
            const card = group('Login credentials');
            field(card, 'Username', login.username, {type: () => this._autoType(item, 'username')});
            field(card, 'Password', login.password, {secret: true, type: () => this._autoType(item, 'password')});
            if (login.totp)
                this._totpField(card, login.totp, () => this._autoType(item, 'totp'));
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
        if (item.edit !== false)
            box.add_child(this._buildDeleteRow(item));

        this._detailScroll = this._scroll(box);
        this._body.add_child(this._detailScroll);
    }

    _field(card, name, value, {secret = false, link = false, multiline = false, type = null} = {}) {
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
        if (type)
            row.add_child(iconButton('input-keyboard-symbolic', `Type ${name.toLowerCase()}`, type));
        row.add_child(iconButton('edit-copy-symbolic', `Copy ${name}`, () => this._copy(value, name)));

        card.add_child(row);
        return {row, valueLabel};
    }

    _totpField(card, raw, onType = null) {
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
        if (onType)
            row.add_child(iconButton('input-keyboard-symbolic', 'Type verification code', onType));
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

    // ------------------------------------------------------------ auto-type

    /**
     * True only if keystrokes would reach `target`: it is the focused window,
     * and the shell itself holds no keyboard focus (no popup, modal dialog,
     * overview or focused shell widget). Otherwise a password could end up
     * in e.g. the overview search box.
     */
    _keysGoTo(target) {
        return !!target && global.display.focus_window === target &&
            global.stage.key_focus === null && !global.stage.get_grab_actor() &&
            Main.modalCount === 0 && !Main.overview.visible;
    }

    _typeTargetTitle() {
        const title = this._typeTarget?.get_title()?.trim();
        return title || this._typeTarget?.get_wm_class() || 'the previous window';
    }

    _buildAutoTypeBar(item) {
        const login = item.login ?? {};
        const bar = vbox({style_class: 'vaultbar-autotype', x_expand: true});
        const content = hbox({x_align: CENTER, style_class: 'vaultbar-button-content'});
        content.add_child(new St.Icon({icon_name: 'input-keyboard-symbolic', icon_size: 16}));
        const text = login.username && login.password ? 'Type username and password'
            : login.password ? 'Type password' : 'Type username';
        content.add_child(label(text, null, {y_align: CENTER}));
        const btn = new St.Button({
            style_class: 'vaultbar-primary-button vaultbar-autotype-button',
            child: content,
            x_expand: true,
            can_focus: true,
            accessible_name: text,
            reactive: !!this._typeTarget,
        });
        btn.connect('clicked', () => this._autoType(item, 'login'));
        bar.add_child(btn);

        const hint = this._typeTarget
            ? `Types into “${this._typeTargetTitle()}”` +
              (this._settings.get_boolean('autotype-press-enter') ? ', then presses Enter' : '')
            : 'Open Vaultbar from the window you want to type into.';
        const hintLabel = label(hint, 'vaultbar-autotype-hint', {x_align: CENTER});
        hintLabel.clutter_text.ellipsize = Pango.EllipsizeMode.MIDDLE;
        bar.add_child(hintLabel);
        if (!this._typeTarget)
            btn.add_style_pseudo_class('insensitive');
        return bar;
    }

    /**
     * Type part of a login into the window that had focus when the popup
     * opened. `what`: 'login' (username, Tab, password), 'username',
     * 'password' or 'totp'.
     */
    async _autoType(item, what) {
        if (this._typing)
            return;
        const fail = message => this._toast('dialog-warning-symbolic', message);
        const target = this._typeTarget;
        if (!target) {
            fail('Open Vaultbar from the window you want to type into.');
            return;
        }

        const login = item.login ?? {};
        const username = login.username ?? '';
        const password = login.password ?? '';
        const enter = this._settings.get_boolean('autotype-press-enter');
        let steps;
        if (what === 'login') {
            steps = username && password ? [username, TAB, password] : [username || password];
            if (enter)
                steps.push(ENTER);
        } else if (what === 'username') {
            steps = [username];
        } else if (what === 'password') {
            steps = enter ? [password, ENTER] : [password];
        } else if (what === 'totp') {
            if (!parseTotp(login.totp)) {
                fail('This item has no valid verification code.');
                return;
            }
            steps = null; // computed right before typing, so the code is fresh
        }

        const texts = (steps ?? []).filter(s => typeof s === 'string');
        if (steps && !texts.some(Boolean)) {
            fail('Nothing to type.');
            return;
        }
        if (!texts.every(canType)) {
            fail("This contains characters auto-type can't type reliably. Copy it instead.");
            return;
        }
        if (capsLockOn()) {
            fail('Caps Lock is on. Turn it off and try again.');
            return;
        }

        this._typing = true;
        const generation = this._generation;
        const title = this._typeTargetTitle();
        this.menu.close();
        try {
            // Keys go to the popup until its grab is released and focus is back.
            const back = await waitFor(() => this._keysGoTo(target), 1500);
            if (!back) {
                console.warn(`Vaultbar: auto-type: keys would not reach the target (focus window ` +
                    `"${global.display.focus_window?.get_title()}", shell focus ${global.stage.key_focus})`);
                throw new AutoTypeError(`Couldn't get back to “${title}”, so nothing was typed.`);
            }
            if (!await waitForModifiersReleased())
                throw new AutoTypeError('Release Ctrl, Shift, Alt and Super, then try again.');
            if (generation !== this._generation)
                throw new AutoTypeError('The vault was locked, so nothing was typed.');

            if (!steps) {
                // Don't type a code that expires before the login is submitted.
                await waitFor(() => getTotp(login.totp).remaining > 2, 4000, 100);
                steps = [getTotp(login.totp).code];
            }
            await this._typer.type(steps, {
                delayMs: this._settings.get_int('autotype-delay-ms'),
                isTargetFocused: () => !this._destroyed && generation === this._generation &&
                    this._keysGoTo(target),
            });
            this._resetLockTimer();
        } catch (e) {
            if (!this._destroyed) {
                console.warn(`Vaultbar: auto-type: ${e.message}`);
                fail(e instanceof AutoTypeError ? e.message : `Auto-type failed: ${e.message}`);
            }
        } finally {
            this._typing = false;
        }
    }

    // ------------------------------------------------------------ add / edit

    _startNew(prefill = {}) {
        // Default to the folder or collection being browsed.
        const node = this._currentNode();
        let location = 'personal';
        if (node?.folderId)
            location = `folder:${node.folderId}`;
        else if (node?.collectionId)
            location = `col:${node.collectionId}`;
        this._draft = {
            id: null, base: null, type: ItemType.LOGIN,
            name: '', username: '', password: '', totp: '', uris: [''], notes: '', favorite: false,
            location, error: null, focus: 'name',
            ...prefill,
        };
        this._showPage('edit');
    }

    _startEdit(item) {
        const login = item.login ?? {};
        const uris = (login.uris ?? []).map(u => u.uri ?? '');
        this._draft = {
            id: item.id, base: cleanItem(item), type: item.type,
            name: item.name ?? '', username: login.username ?? '', password: login.password ?? '',
            totp: login.totp ?? '', uris: uris.length ? uris : [''], notes: item.notes ?? '',
            favorite: !!item.favorite,
            // Moving between personal vault and organizations needs a share, so
            // only personal items get a folder picker.
            location: item.organizationId ? null : item.folderId ? `folder:${item.folderId}` : 'personal',
            error: null, focus: 'name',
        };
        this._showPage('edit');
    }

    _cancelEdit() {
        const id = this._draft?.id;
        this._draft = null;
        const item = id ? this._items.find(i => i.id === id) : null;
        this._showPage(item ? 'item' : 'vault', {item});
    }

    _locationOptions(isNew) {
        const {orgs, collections, folders} = this._vaultMeta;
        const split = name => (name ?? '').split('/').map(x => x.trim()).filter(Boolean);
        const options = [{
            key: 'personal',
            label: isNew && orgs.length ? 'My vault' : 'No folder',
            icon: isNew && orgs.length ? NODE_ICONS.personal : 'folder-symbolic',
            folderId: null, organizationId: null, collectionIds: null,
        }];
        for (const f of [...folders].sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))) {
            options.push({
                key: `folder:${f.id}`, label: split(f.name).join(PATH_SEP), icon: NODE_ICONS.folder,
                folderId: f.id, organizationId: null, collectionIds: null,
            });
        }
        if (isNew) {
            const cols = collections
                .map(c => ({c, org: orgs.find(o => o.id === c.organizationId)}))
                .filter(x => x.org)
                .map(({c, org}) => ({c, org, text: [org.name, ...split(c.name)].join(PATH_SEP)}))
                .sort((a, b) => a.text.localeCompare(b.text));
            for (const {c, org, text} of cols) {
                options.push({
                    key: `col:${c.id}`, label: text, icon: NODE_ICONS.org,
                    folderId: null, organizationId: org.id, collectionIds: [c.id],
                });
            }
        }
        return options;
    }

    /** Turns the draft into the JSON `bw` expects. Throws Error with a user-facing message. */
    _draftPayload(d) {
        const uris = d.uris.map(u => u.trim()).filter(Boolean).map(normalizeUri);
        let name = d.name.trim();
        if (!name && d.type === ItemType.LOGIN && uris.length)
            name = hostFromUri(uris[0]) ?? '';
        if (!name)
            throw new Error('Please enter a name.');

        const totp = d.totp.trim();
        if (d.type === ItemType.LOGIN && totp && !parseTotp(totp))
            throw new Error('The authenticator key is not a valid TOTP secret or otpauth:// URI.');

        const item = d.base ? JSON.parse(JSON.stringify(d.base)) : {
            type: d.type, organizationId: null, collectionIds: null, folderId: null,
            fields: [], reprompt: 0, login: null, secureNote: null, card: null, identity: null,
        };
        item.name = name;
        item.notes = d.notes.trim() ? d.notes : null;
        item.favorite = d.favorite;

        if (item.type === ItemType.LOGIN) {
            const old = item.login ?? {fido2Credentials: []};
            item.login = {
                ...old,
                username: d.username || null,
                password: d.password || null,
                totp: totp || null,
                // Keep each website's match setting if its URI didn't change.
                uris: uris.map(uri => ({match: (old.uris ?? []).find(u => u.uri === uri)?.match ?? null, uri})),
            };
        } else if (item.type === ItemType.NOTE && !item.secureNote) {
            item.secureNote = {type: 0};
        }

        const loc = d.location && this._locationOptions(!d.base).find(o => o.key === d.location);
        if (loc) {
            item.folderId = loc.folderId;
            if (!d.base) {
                item.organizationId = loc.organizationId;
                item.collectionIds = loc.collectionIds;
            }
        }
        return item;
    }

    async _saveDraft() {
        const d = this._draft;
        if (!d || this._saving)
            return;
        let payload;
        try {
            d.error = null;
            payload = this._draftPayload(d);
        } catch (e) {
            d.error = e.message;
            d.focus = 'name';
            this._showPage('edit');
            return;
        }
        const generation = this._generation;
        this._saving = true;
        this._showPage('edit'); // shows "Saving…"
        try {
            const saved = d.id
                ? await this._bw.editItem(d.id, payload)
                : await this._bw.createItem(payload);
            if (this._destroyed || generation !== this._generation)
                return;
            this._saving = false;
            this._draft = null;
            this._upsertItem(saved);
            this._resetLockTimer();
            const item = this._items.find(i => i.id === saved.id);
            this._showPage(item ? 'item' : 'vault', {item});
        } catch (e) {
            if (this._destroyed || generation !== this._generation)
                return;
            this._saving = false;
            console.warn(`Vaultbar: saving item failed: ${e.message}`);
            d.error = this._describe(e);
            if (this._draft === d)
                this._showPage('edit');
        } finally {
            this._saving = false;
        }
    }

    /** Insert or replace an item returned by the server and rebuild the tree. */
    _upsertItem(saved) {
        const items = this._items.filter(i => i.id !== saved.id);
        if (!saved.deletedDate)
            items.push(saved);
        const {orgs, collections, folders} = this._vaultMeta;
        this._setVaultData(items, orgs, collections, folders);
    }

    _removeItem(id) {
        const {orgs, collections, folders} = this._vaultMeta;
        this._setVaultData(this._items.filter(i => i.id !== id), orgs, collections, folders);
    }

    _toast(icon, text) {
        Main.osdWindowManager.showAll(Gio.ThemedIcon.new(icon), text, null, null);
    }

    /** Run a write that doesn't go through the edit form (favorite, trash). */
    async _quickWrite(fn, onDone) {
        if (this._saving)
            return;
        const generation = this._generation;
        this._saving = true;
        try {
            const result = await fn();
            if (!this._destroyed && generation === this._generation)
                onDone(result);
        } catch (e) {
            if (!this._destroyed && generation === this._generation) {
                console.warn(`Vaultbar: ${e.message}`);
                this._toast('dialog-error-symbolic', this._describe(e));
            }
        } finally {
            this._saving = false;
        }
    }

    _toggleFavorite(item) {
        const payload = cleanItem(item);
        payload.favorite = !item.favorite;
        return this._quickWrite(() => this._bw.editItem(item.id, payload), saved => {
            this._upsertItem(saved);
            this._resetLockTimer();
            if (this._page === 'item' && this._pageItem?.id === item.id) {
                const updated = this._items.find(i => i.id === item.id);
                this._showPage(updated ? 'item' : 'vault', {item: updated});
            }
        });
    }

    _deleteItem(item) {
        return this._quickWrite(() => this._bw.deleteItem(item.id), () => {
            this._removeItem(item.id);
            this._resetLockTimer();
            this._toast('user-trash-symbolic', 'Moved to trash');
            if (this._page === 'item' && this._pageItem?.id === item.id)
                this._showPage('vault');
        });
    }

    _buildDeleteRow(item) {
        const box = vbox({style_class: 'vaultbar-danger-zone', x_expand: true});
        let alive = true;
        box.connect('destroy', () => (alive = false));
        const showButton = () => {
            box.destroy_all_children();
            const btn = new St.Button({
                style_class: 'vaultbar-row-main vaultbar-link-row vaultbar-danger',
                label: 'Move to trash',
                can_focus: true,
                x_expand: true,
            });
            btn.connect('clicked', showConfirm);
            box.add_child(btn);
            return btn;
        };
        const showConfirm = () => {
            box.destroy_all_children();
            const card = vbox({style_class: 'vaultbar-card vaultbar-confirm', x_expand: true});
            card.add_child(wrap(label(`Move “${item.name}” to the trash? You can restore it from ` +
                'the Bitwarden web vault or apps.', 'vaultbar-field-value')));
            const buttons = hbox({style_class: 'vaultbar-confirm-buttons', x_align: Clutter.ActorAlign.END});
            const cancel = new St.Button({label: 'Cancel', style_class: 'vaultbar-secondary-button', can_focus: true});
            cancel.connect('clicked', () => showButton().grab_key_focus());
            const del = new St.Button({label: 'Move to trash', style_class: 'vaultbar-danger-button', can_focus: true});
            del.connect('clicked', () => {
                del.label = 'Deleting…';
                del.reactive = cancel.reactive = false;
                // On success the page changes; on failure re-enable the buttons.
                this._deleteItem(item).then(() => {
                    if (alive && del.get_parent()) {
                        del.label = 'Move to trash';
                        del.reactive = cancel.reactive = true;
                    }
                });
            });
            buttons.add_child(cancel);
            buttons.add_child(del);
            card.add_child(buttons);
            box.add_child(card);
            cancel.grab_key_focus();
            ensureActorVisibleInScrollView(this._detailScroll, box);
        };
        showButton();
        return box;
    }

    _generatorOptions() {
        const s = this._settings;
        return {
            length: s.get_int('generator-length'),
            uppercase: s.get_boolean('generator-uppercase'),
            lowercase: s.get_boolean('generator-lowercase'),
            numbers: s.get_boolean('generator-numbers'),
            special: s.get_boolean('generator-special'),
        };
    }

    _buildEditPage() {
        const d = this._draft;
        if (!d) {
            this._showPage('vault');
            return;
        }
        const isNew = !d.id;
        const editable = !this._saving;

        this._header.add_child(iconButton('go-previous-symbolic', 'Cancel', () => this._cancelEdit()));
        this._headerTitle(isNew ? 'New item' : 'Edit item');
        const saveBtn = new St.Button({
            label: this._saving ? 'Saving…' : 'Save',
            style_class: 'vaultbar-primary-button vaultbar-header-button',
            can_focus: true,
            reactive: editable,
            y_align: CENTER,
        });
        saveBtn.connect('clicked', () => this._saveDraft());
        this._header.add_child(saveBtn);

        const box = vbox({style_class: 'vaultbar-detail', x_expand: true});
        const scroll = this._scroll(box);
        this._detailScroll = scroll;
        const group = title => {
            if (title)
                box.add_child(label(title, 'vaultbar-section-title vaultbar-detail-heading'));
            const card = vbox({style_class: 'vaultbar-card vaultbar-form-card', x_expand: true});
            box.add_child(card);
            return card;
        };
        const focusables = new Map();
        const entry = (card, name, key, opts = {}) => {
            const e = this._formEntry(card, name, d[key], v => (d[key] = v), {editable, ...opts});
            focusables.set(key, e);
            return e;
        };

        if (d.error)
            box.add_child(wrap(label(d.error, 'vaultbar-error vaultbar-form-error')));

        if (isNew) {
            const seg = hbox({style_class: 'vaultbar-segmented', x_expand: true});
            for (const [type, text, icon] of [
                [ItemType.LOGIN, 'Login', TYPE_ICONS[ItemType.LOGIN]],
                [ItemType.NOTE, 'Secure note', TYPE_ICONS[ItemType.NOTE]],
            ]) {
                const content = hbox({x_align: CENTER});
                content.add_child(new St.Icon({icon_name: icon, icon_size: 16, style_class: 'vaultbar-seg-icon'}));
                content.add_child(label(text, null, {y_align: CENTER}));
                const btn = new St.Button({
                    style_class: 'vaultbar-seg-button', child: content, x_expand: true,
                    can_focus: true, reactive: editable, accessible_name: text,
                });
                if (d.type === type)
                    btn.add_style_pseudo_class('checked');
                btn.connect('clicked', () => {
                    if (d.type === type)
                        return;
                    d.type = type;
                    d.focus = 'name';
                    this._showPage('edit');
                });
                seg.add_child(btn);
            }
            box.add_child(seg);
        }

        const details = group('Item details');
        entry(details, 'Name', 'name', {hint: d.type === ItemType.LOGIN ? 'e.g. GitHub' : 'e.g. Wi-Fi password'});
        if (d.location !== null)
            this._locationPicker(details, d, isNew, editable);

        if (d.type === ItemType.LOGIN) {
            const cred = group('Login credentials');
            entry(cred, 'Username', 'username', {hint: 'Username or email'});
            entry(cred, 'Password', 'password', {password: true, generate: true});
            entry(cred, 'Authenticator key (TOTP)', 'totp', {hint: 'otpauth://… or secret key'});

            const sites = group('Websites');
            d.uris.forEach((uri, i) => {
                const remove = d.uris.length > 1 || uri ? () => {
                    d.uris.splice(i, 1);
                    if (!d.uris.length)
                        d.uris.push('');
                    d.focus = null;
                    this._showPage('edit');
                } : null;
                const e = this._formEntry(sites, 'Website', uri, v => (d.uris[i] = v),
                    {editable, hint: 'https://example.com', remove});
                focusables.set(`uri:${i}`, e);
            });
            const add = new St.Button({
                style_class: 'vaultbar-row-main vaultbar-link-row vaultbar-add-row',
                label: 'Add website', can_focus: true, reactive: editable, x_align: Clutter.ActorAlign.START,
            });
            add.connect('clicked', () => {
                d.uris.push('');
                d.focus = `uri:${d.uris.length - 1}`;
                this._showPage('edit');
            });
            sites.add_child(add);
        } else if (d.type !== ItemType.NOTE) {
            box.add_child(wrap(label('Vaultbar can edit the name, notes and folder of this item. ' +
                'Change the other fields in a Bitwarden app.', 'vaultbar-footnote')));
        }

        entry(group(d.type === ItemType.NOTE ? 'Note' : 'Notes'), 'Notes', 'notes', {multiline: true});

        const extra = group(null);
        const favRow = hbox({style_class: 'vaultbar-field', x_expand: true});
        favRow.add_child(label('Favorite', 'vaultbar-option-label', {x_expand: true, y_align: CENTER}));
        const sw = new PopupMenu.Switch(d.favorite);
        sw.can_focus = editable;
        sw.reactive = editable;
        sw.connect('notify::state', () => (d.favorite = sw.state));
        favRow.add_child(sw);
        extra.add_child(favRow);

        this._body.add_child(scroll);
        if (editable && d.focus !== null) {
            const target = focusables.get(d.focus) ?? focusables.get('name');
            this._focusLater(target);
        }
    }

    _locationPicker(card, d, isNew, editable) {
        const options = this._locationOptions(isNew);
        if (options.length < 2)
            return;
        let current = options.find(o => o.key === d.location);
        // Folder missing from the list (e.g. deleted elsewhere): leave it alone.
        const unknown = !current;
        current ??= {label: 'Unknown folder', icon: 'folder-symbolic'};

        const wrapper = vbox({style_class: 'vaultbar-form-row', x_expand: true});
        wrapper.add_child(label(isNew ? 'Save to' : 'Folder', 'vaultbar-field-label'));

        const icon = new St.Icon({icon_name: current.icon, icon_size: 16, style_class: 'vaultbar-location-icon', y_align: CENTER});
        const value = label(current.label, 'vaultbar-field-value', {x_expand: true, y_align: CENTER});
        value.clutter_text.ellipsize = Pango.EllipsizeMode.START;
        const chevron = new St.Icon({icon_name: 'pan-down-symbolic', icon_size: 16, style_class: 'vaultbar-chevron', y_align: CENTER});
        const content = hbox({x_expand: true});
        content.add_child(icon);
        content.add_child(value);
        content.add_child(chevron);
        const toggle = new St.Button({
            style_class: 'vaultbar-entry vaultbar-form-entry vaultbar-picker', child: content,
            x_expand: true, can_focus: true, reactive: editable,
            accessible_name: `${isNew ? 'Save to' : 'Folder'}: ${current.label}`,
        });
        wrapper.add_child(toggle);

        const list = vbox({style_class: 'vaultbar-picker-list', x_expand: true, visible: false});
        for (const o of options) {
            const row = hbox({x_expand: true});
            row.add_child(new St.Icon({icon_name: o.icon, icon_size: 16, style_class: 'vaultbar-location-icon', y_align: CENTER}));
            const text = label(o.label, null, {x_expand: true, y_align: CENTER});
            text.clutter_text.ellipsize = Pango.EllipsizeMode.START;
            row.add_child(text);
            if (!unknown && o.key === current.key)
                row.add_child(new St.Icon({icon_name: 'object-select-symbolic', icon_size: 16, y_align: CENTER}));
            const btn = new St.Button({
                style_class: 'vaultbar-location-row', child: row, x_expand: true, can_focus: true,
                accessible_name: o.label,
            });
            btn.connect('clicked', () => {
                d.location = o.key;
                d.focus = null;
                this._showPage('edit');
            });
            list.add_child(btn);
        }
        wrapper.add_child(list);
        toggle.connect('clicked', () => {
            list.visible = !list.visible;
            chevron.icon_name = list.visible ? 'pan-up-symbolic' : 'pan-down-symbolic';
            if (list.visible) {
                list.get_first_child()?.grab_key_focus();
                ensureActorVisibleInScrollView(this._detailScroll, list);
            }
        });
        card.add_child(wrapper);
    }

    _formEntry(card, name, value, onChange, {
        password = false, multiline = false, hint = '', generate = false, remove = null, editable = true,
    } = {}) {
        const row = vbox({style_class: 'vaultbar-form-row', x_expand: true});
        row.add_child(label(name, 'vaultbar-field-label'));
        const line = hbox({x_expand: true, style_class: 'vaultbar-form-line'});
        const Entry = password ? St.PasswordEntry : St.Entry;
        const e = new Entry({
            style_class: multiline ? 'vaultbar-entry vaultbar-form-entry vaultbar-multiline' : 'vaultbar-entry vaultbar-form-entry',
            text: value ?? '',
            hint_text: hint,
            can_focus: true,
            x_expand: true,
            reactive: editable,
            accessible_name: name,
        });
        if (!editable)
            e.clutter_text.editable = false;
        if (multiline) {
            e.clutter_text.single_line_mode = false;
            e.clutter_text.activatable = false;
            e.clutter_text.line_wrap = true;
            e.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
            // Clutter doesn't turn Return into a newline by itself.
            e.clutter_text.connect('key-press-event', (text, event) => {
                const key = event.get_key_symbol();
                if (key !== Clutter.KEY_Return && key !== Clutter.KEY_KP_Enter)
                    return Clutter.EVENT_PROPAGATE;
                text.delete_selection();
                text.insert_text('\n', text.get_cursor_position());
                return Clutter.EVENT_STOP;
            });
        } else {
            e.clutter_text.connect('activate', () => this._saveDraft());
        }
        e.clutter_text.connect('text-changed', () => {
            onChange(e.get_text());
            this._resetLockTimer();
        });
        e.clutter_text.connect('key-focus-in', () => {
            if (this._detailScroll)
                ensureActorVisibleInScrollView(this._detailScroll, row);
        });
        line.add_child(e);

        if (generate && editable) {
            let alive = true;
            e.connect('destroy', () => (alive = false));
            line.add_child(iconButton('view-refresh-symbolic', 'Generate password', async () => {
                try {
                    const pw = await this._bw.generate(this._generatorOptions());
                    if (alive) {
                        e.set_text(pw);
                        e.password_visible = true;
                    }
                } catch (err) {
                    if (alive)
                        this._toast('dialog-error-symbolic', err.message);
                }
            }));
        }
        if (remove && editable)
            line.add_child(iconButton('list-remove-symbolic', `Remove ${name.toLowerCase()}`, remove));

        row.add_child(line);
        card.add_child(row);
        return e;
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
                const pw = await this._bw.generate(this._generatorOptions());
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
        actions.add_child(iconButton('list-add-symbolic', 'Save as new login',
            () => current && this._startNew({password: current})));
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
