// Auto-type target for tests/smoke-test.sh: a window with a username and a
// password field that writes their contents to a JSON file on every change,
// so the tester can check exactly what was typed and into which window.
//
// Usage: gjs -m tests/autotype-target.js <window title> <output file>

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';

const [title, outFile] = ARGV;

const app = new Gtk.Application({flags: Gio.ApplicationFlags.NON_UNIQUE});
app.connect('activate', () => {
    const win = new Gtk.ApplicationWindow({application: app, title, default_width: 420, default_height: 160});
    const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 8,
        margin_top: 12, margin_bottom: 12, margin_start: 12, margin_end: 12});
    const user = new Gtk.Entry({placeholder_text: 'username'});
    const pass = new Gtk.Entry({placeholder_text: 'password'});
    let submitted = 0;
    const dump = () => GLib.file_set_contents(outFile,
        JSON.stringify({user: user.get_text(), pass: pass.get_text(), submitted}));
    for (const entry of [user, pass]) {
        entry.connect('changed', dump);
        entry.connect('activate', () => {
            submitted++;
            dump();
        });
        box.append(entry);
    }
    win.set_child(box);
    win.present();
    user.grab_focus();
    dump();
});
app.run([]);
