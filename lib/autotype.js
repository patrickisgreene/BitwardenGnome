// Auto-type: types text into the focused window through a virtual keyboard,
// the same mechanism GNOME's on-screen keyboard uses. This works on Wayland,
// where tools like xdotool can't, because it runs inside the compositor.
//
// The caller passes `isTargetFocused`, which is checked before every single
// key press: if focus moves to another window mid-sequence, typing stops, so
// a password is never typed into the wrong place.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

export class AutoTypeError extends Error {}

export const TAB = {key: Clutter.KEY_Tab};
export const ENTER = {key: Clutter.KEY_Return};

const MODIFIERS = Clutter.ModifierType.SHIFT_MASK | Clutter.ModifierType.CONTROL_MASK |
    Clutter.ModifierType.MOD1_MASK | Clutter.ModifierType.SUPER_MASK |
    Clutter.ModifierType.HYPER_MASK | Clutter.ModifierType.META_MASK |
    Clutter.ModifierType.MOD4_MASK;

function seat() {
    return global.stage.context.get_backend().get_default_seat();
}

function sleep(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(ms, 1), () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

/**
 * Only printable ASCII is typed: the virtual keyboard can only press keys
 * that exist in the current layout, and a character it can't find is
 * silently dropped, which would type a wrong password.
 *
 * @returns {boolean}
 */
export function canType(text) {
    return /^[\x20-\x7e]*$/.test(text);
}

export function capsLockOn() {
    return seat().get_keymap().get_caps_lock_state();
}

function modifiersHeld() {
    const [, , mods] = global.get_pointer();
    return (mods & MODIFIERS) !== 0;
}

/** Resolves true once `test()` holds, false after `timeoutMs`. */
export async function waitFor(test, timeoutMs, stepMs = 25) {
    const deadline = GLib.get_monotonic_time() + timeoutMs * 1000;
    while (!test()) {
        if (GLib.get_monotonic_time() > deadline)
            return false;
        await sleep(stepMs);
    }
    return true;
}

/** Wait for the user to let go of Ctrl/Shift/Alt/Super (e.g. after Ctrl+Enter). */
export function waitForModifiersReleased(timeoutMs = 2000) {
    return waitFor(() => !modifiersHeld(), timeoutMs);
}

export class AutoTyper {
    constructor() {
        this._device = null;
    }

    _keyboard() {
        if (!this._device) {
            this._device = seat().create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        }
        return this._device;
    }

    async _press(keyval, delayMs) {
        const device = this._keyboard();
        const time = GLib.get_monotonic_time();
        device.notify_keyval(time, keyval, Clutter.KeyState.PRESSED);
        device.notify_keyval(time + 1000, keyval, Clutter.KeyState.RELEASED);
        await sleep(delayMs);
    }

    /**
     * @param {Array<string|{key: number}>} steps  text to type, or special keys (TAB, ENTER)
     * @param {object} opts
     * @param {() => boolean} opts.isTargetFocused  checked before every key
     * @param {number} [opts.delayMs]  pause after each key
     */
    async type(steps, {isTargetFocused, delayMs = 15}) {
        for (const step of steps) {
            const keyvals = typeof step === 'string'
                ? [...step].map(ch => Clutter.unicode_to_keysym(ch.codePointAt(0)))
                : [step.key];
            for (const keyval of keyvals) {
                if (!isTargetFocused())
                    throw new AutoTypeError('The window changed, so auto-type stopped.');
                await this._press(keyval, delayMs);
            }
        }
    }

    destroy() {
        this._device?.run_dispose();
        this._device = null;
    }
}
