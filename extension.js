import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {VaultIndicator} from './lib/indicator.js';

export default class VaultbarExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._indicator = new VaultIndicator(this, this._settings);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
        // Keep the standard modal grab without switching to neighboring
        // panel menus when the pointer crosses their icons.
        Main.panel.menuManager.removeMenu(this._indicator.menu);
        this._menuManager = new PopupMenu.PopupMenuManager(this._indicator);
        this._menuManager.addMenu(this._indicator.menu);

        Main.wm.addKeybinding(
            'toggle-shortcut',
            this._settings,
            Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            () => this._indicator?.menu.toggle());
    }

    // The extension is disabled when the screen locks (no 'unlock-dialog'
    // session mode), so destroying the indicator also locks the vault.
    disable() {
        Main.wm.removeKeybinding('toggle-shortcut');
        this._indicator?.destroy();
        this._indicator = null;
        this._menuManager = null;
        this._settings = null;
    }
}
