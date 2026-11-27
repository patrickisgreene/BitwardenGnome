import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class VaultbarPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings;

        const page = new Adw.PreferencesPage({
            title: 'General',
            icon_name: 'dialog-password-symbolic',
        });
        window.add(page);

        // --- Bitwarden CLI
        const cli = new Adw.PreferencesGroup({
            title: 'Bitwarden CLI',
            description: 'Log in once from a terminal with "bw login". For self-hosted or ' +
                         'EU servers, run "bw config server <url>" before logging in.',
        });
        page.add(cli);

        const pathRow = new Adw.EntryRow({title: 'Path to bw (empty = search PATH)'});
        settings.bind('bw-path', pathRow, 'text', Gio.SettingsBindFlags.DEFAULT);
        cli.add(pathRow);

        const detected = new Adw.ActionRow({title: 'Detected'});
        const updateDetected = () => {
            const custom = settings.get_string('bw-path').trim();
            const bin = custom || GLib.find_program_in_path('bw');
            const ok = bin && GLib.file_test(bin, GLib.FileTest.IS_EXECUTABLE);
            detected.subtitle = ok ? bin : 'bw not found. Install bitwarden-cli.';
        };
        settings.connect('changed::bw-path', updateDetected);
        updateDetected();
        cli.add(detected);

        // --- Security
        const security = new Adw.PreferencesGroup({title: 'Security'});
        page.add(security);

        const clipRow = new Adw.SpinRow({
            title: 'Clear clipboard',
            subtitle: 'Seconds after copying (0 = never)',
            adjustment: new Gtk.Adjustment({lower: 0, upper: 3600, step_increment: 5}),
        });
        settings.bind('clipboard-clear-seconds', clipRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        security.add(clipRow);

        const lockRow = new Adw.SpinRow({
            title: 'Vault timeout',
            subtitle: 'Lock after this many minutes without use (0 = only when the screen locks)',
            adjustment: new Gtk.Adjustment({lower: 0, upper: 1440, step_increment: 1}),
        });
        settings.bind('lock-timeout-minutes', lockRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        security.add(lockRow);

        // --- Appearance
        const appearance = new Adw.PreferencesGroup({title: 'Appearance'});
        page.add(appearance);

        const iconsRow = new Adw.SwitchRow({
            title: 'Show website icons',
            subtitle: 'Fetched from icons.bitwarden.net, which sees the domains of your saved logins',
        });
        settings.bind('show-favicons', iconsRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        appearance.add(iconsRow);

        const shortcut = new Adw.ActionRow({
            title: 'Keyboard shortcut',
            subtitle: settings.get_strv('toggle-shortcut').join(', ') || 'None',
        });
        settings.connect('changed::toggle-shortcut', () => {
            shortcut.subtitle = settings.get_strv('toggle-shortcut').join(', ') || 'None';
        });
        appearance.add(shortcut);
    }
}
