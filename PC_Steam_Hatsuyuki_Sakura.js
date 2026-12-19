// ==UserScript==
// @name         Hatsuyuki Sakura / はつゆきさくら
// @version      0.1.1
// @author       Jiro3000
// @description  NekoNyan PC release, Artemis Rev.3179 (x64)
//
// Tested release: https://vndb.org/r125882
// ==/UserScript==

// Confirmed working with Agent's remote Frida connection in CrossOver.
// Tested hatsuyuki.exe SHA-256:
// 8953562b80608046662bd8c89015d04236b0ba3afee10c36469c11403de3ebaf
// Patterns allow relocated code and changed call/RIP displacements. Other builds
// still need the same register, stack and Artemis object layouts.

// Includes text-based choices and menus. Set false for the main message windows only.
const CAPTURE_UI = true;
const sendText = trans.send(s => s);
const states = new Map();
let readErrorReported = false;

(function () {
    const game = Process.findModuleByName('hatsuyuki.exe');
    if (game === null) throw new Error('Attach to hatsuyuki.exe.');

    const hooks = [
        // print, after CLinkableTextLayer::insert returns: RSI=input, EAX=result,
        // [RSP+0x30]=first unconsumed byte. Only capture the consumed prefix.
        ['print', 'e8 ?? ?? ?? ?? 48 8b f0 48 83 78 18 10 72 ?? 48 8b 30 48 8d 4c 24 48 e8 ?? ?? ?? ?? 45 33 ed 4c 89 6c 24 30 48 8b 4f 20 48 8b 89 a0 00 00 00 48 8b 01 4c 8d 44 24 30 48 8b d6 ff 90 90 01 00 00 83 f8 ff 75 ??', 0x40, function () {
            const c = this.context;
            if ((c.r14.toInt32() & 0xff) !== 0 || c.rdi.add(0x3520).readS32() !== 0) return;
            const result = c.rax.toInt32();
            if (result === -1) return;
            let text;
            if (result === -2) {
                const count = c.rsp.add(0x30).readPointer().sub(c.rsi).toInt32();
                if (count <= 0 || count > 0x100000) return;
                text = c.rsi.readUtf8String(count);
            } else {
                text = c.rsi.readUtf8String();
            }
            append(c.rdi, text);
        }],
        // print inside ruby: RDX is the base text, before std::string::append.
        // The annotation is supplied by the separate ruby command, so is excluded.
        ['ruby print', '48 8d 4b 28 48 8d 54 24 48 e8 ?? ?? ?? ?? 48 8b d0 48 83 78 18 10 72 ?? 48 8b 10 48 8d 8f 78 37 00 00 4c 8b 40 10 e8 ?? ?? ?? ?? 90 48 8d 4c 24 48 e8 ?? ?? ?? ?? 45 84 f6', 0x26, function () {
            const c = this.context;
            if ((c.r14.toInt32() & 0xff) === 0 && c.rdi.add(0x3520).readS32() === 0) {
                append(c.rdi, c.rdx.readUtf8String());
            }
        }],
        ['rt', '40 55 56 57 41 56 41 57 48 81 ec 80 00 00 00 48 c7 44 24 28 fe ff ff ff 48 89 9c 24 c0 00 00 00 48 8b 05 ?? ?? ?? ?? 48 33 c4 48 89 44 24 70 45 0f b6 f8 48 8b f2 48 8b f9', 0, function () {
            if ((this.context.r8.toInt32() & 0xff) === 0) append(this.context.rcx, '\n');
        }],
        ['rp', '40 55 56 57 41 56 41 57 48 81 ec e0 00 00 00 48 c7 44 24 40 fe ff ff ff 48 89 9c 24 20 01 00 00 48 8b 05 ?? ?? ?? ?? 48 33 c4 48 89 84 24 d0 00 00 00 48 8b f2 48 8b e9 45 84 c0 0f 85 ?? ?? ?? ?? 0f b6 b9 f0 37 00 00', 0, function () {
            if ((this.context.r8.toInt32() & 0xff) !== 0) return;
            const script = this.context.rcx;
            const state = stateFor(script);
            const id = readString(script.add(0x35e0));
            const layer = state.layers.get(id);
            if (layer === undefined) return;
            // rp clears only the selected layer. A cleared name means narration.
            if (isName(id)) layer.text = '';
            else flush(state, id);
        }],
        // @ starts a click/auto/skip wait after the whole message has been inserted.
        ['@', '40 57 48 83 ec 60 48 c7 44 24 30 fe ff ff ff 48 89 5c 24 78 48 89 b4 24 80 00 00 00 48 8b f1 80 79 48 00 74 ?? 80 79 49 00 75 ?? 80 79 4a 00 75 ?? 83 b9 20 35 00 00 00 75 ??', 0, function () {
            flush(stateFor(this.context.rcx));
        }],
        // stop also publishes text-only choice windows without an @ command.
        ['stop', '40 57 48 83 ec 50 48 c7 44 24 20 fe ff ff ff 48 89 5c 24 68 48 89 74 24 70 48 8b f1 80 79 48 00 74 ?? 80 79 49 00 75 ?? 80 79 4a 00 75 ?? 83 b9 20 35 00 00 00 75 ??', 0, function () {
            flush(stateFor(this.context.rcx));
        }],
        ['reset', '40 53 48 83 ec 40 48 8b d9 48 c7 44 24 30 00 00 00 00 48 8d 4c 24 20 48 c7 44 24 38 0f 00 00 00 45 33 c0 c6 44 24 20 00 48 8d 15 ?? ?? ?? ?? e8 ?? ?? ?? ?? 48 8b 8b d0 00 00 00', 0, function () {
            // Agent may still have a pending debounce; empty its source state.
            for (const state of states.values()) state.layers.clear();
            states.clear();
        }],
    ];

    // Resolve every signature before attaching anything; ambiguous matches are unsafe.
    const resolved = hooks.map(([name, pattern, offset, callback]) => {
        const matches = Memory.scanSync(game.base, game.size, pattern);
        if (matches.length !== 1) {
            throw new Error('Hatsuyuki Sakura: ' + name + ' pattern matched ' + matches.length + ' locations (expected 1).');
        }
        return [matches[0].address.add(offset), callback];
    });
    const listeners = [];
    try {
        for (const [address, callback] of resolved) {
            listeners.push(Interceptor.attach(address, function () {
                try { callback.call(this); }
                catch (error) {
                    if (!readErrorReported) {
                        readErrorReported = true;
                        console.error('Hatsuyuki Sakura text read failed: ' + error);
                    }
                }
            }));
        }
    } catch (error) {
        for (const listener of listeners) listener.detach();
        throw error;
    }
    console.log('Hatsuyuki Sakura: attached Artemis Rev.3179 text hooks.');
})();

// MSVC x64 std::string: inline storage up to 15 bytes, size+0x10, capacity+0x18.
function readString(address) {
    const size = address.add(0x10).readU64().toNumber();
    if (size > 0x100000) throw new Error('Invalid native string length');
    if (size === 0) return '';
    const data = address.add(0x18).readU64().compare(15) > 0 ? address.readPointer() : address;
    return data.readUtf8String(size).split('\0')[0];
}

function stateFor(script) {
    const key = script.toString();
    if (!states.has(key)) {
        const state = { layers: new Map() };
        // Debounce UI delivery in Agent; keep layer assembly separate from timing.
        state.sendUi = trans.send(() => takeText(state, undefined, true), 250);
        states.set(key, state);
    }
    return states.get(key);
}

function isStory(id) { return /\.mw\.adv_(adv|sub|name)$/.test(id); }
function isName(id) { return id.endsWith('.mw.adv_name'); }

function append(script, text) {
    if (!text) return;
    const id = readString(script.add(0x35e0));
    if (!isStory(id) && !CAPTURE_UI) return;
    const state = stateFor(script);
    if (!state.layers.has(id)) state.layers.set(id, { text: '' });
    const layer = state.layers.get(id);
    layer.text += text;
    if (layer.text.length > 0x100000) {
        layer.text = '';
        throw new Error('Text buffer exceeded limit');
    }
    // UI text has no consistent @ boundary. Dialogue stays buffered across timed
    // waits, font changes and ruby fragments until @, rp or stop.
    if (!isStory(id)) state.sendUi();
}

function flush(state, selected, uiOnly = false) {
    sendText(takeText(state, selected, uiOnly));
}

// These are semantic fragments, not timed output: ruby/style chunks concatenate
// within a layer, and the current name survives until rp clears its own layer.
// Agent's '200+' would instead insert newlines and deduplicate repeated chunks.
function takeText(state, selected, uiOnly = false) {
    const output = [];
    for (const [id, layer] of state.layers) {
        if (isName(id) || (selected !== undefined && selected !== id) || (uiOnly && isStory(id))) continue;
        const text = layer.text.trim();
        if (text) {
            const nameId = id.replace(/\.mw\.adv_(adv|sub)$/, '.mw.adv_name');
            const name = isStory(id) ? state.layers.get(nameId)?.text.trim() : '';
            output.push(name ? name + '\n' + text : text);
        }
        state.layers.delete(id);
    }
    return output.length !== 0 ? output.join('\n') : null;
}
