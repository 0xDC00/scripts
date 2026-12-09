// ==UserScript==
// @name         13 Sentinels: Aegis Rim (saulob PC port) [JP]
// @version      0.1.0
// @author       kanjieater
// @description  saulob's native PC port (tested 0.1.0), Japanese PS4 1.00 / 1.03 / 1.04
// * developer   Vanillaware
// * publisher   ATLUS
//
// https://github.com/saulob/13-sentinels-aegis-rim-pc
// ==/UserScript==

// Original PS4 code is privately mapped outside the launcher PE module (System V AMD64).
// Hooks FnText::UpdateText past its equality guard (R14 = const char*) and FnText::ForceSetText
// (RSI = const char*) so unchanged per-frame UI/world labels do not re-emit, while covering
// cutscenes, speech bubbles, Thought Cloud, prompts, notifications, menus, Mystery Files,
// help overlays, and combat dialogue.
const testedVersion = 'Japanese 1.00 / 1.03 / 1.04, saulob PC port 0.1.0';
const hookGroups = [
    {
        // FnText::UpdateText post-equality block (R14 = const char* text) across JP 1.00 / 1.03 / 1.04
        reg: 'r14',
        patterns: [
            "4c 89 e7 49 8d 5c 24 08 e8 ?? ?? ?? ?? 41 80 3e 00 74 ?? 4c 89 f7 e8 ?? ?? ?? ?? 48 89 c2 eb ?? 48 83 c4 08 5b 41 5c 41 5d 41 5e 41 5f 5d c3 31 d2 48 89 df 4c 89 f6 e8",
            "4c 89 ff 49 8d 5f 08 e8 ?? ?? ?? ?? 41 80 3e 00 74 ?? 4c 89 f7 e8 ?? ?? ?? ?? 48 89 c2 eb ?? 48 83 c4 08 5b 41 5c 41 5d 41 5e 41 5f 5d c3 31 d2 48 89 df 4c 89 f6 e8",
            "49 8b 45 00 4c 89 ef 4d 8d 7d 08 ff 50 30 48 8d 35 ?? ?? ?? ?? 4c 89 ff e8 ?? ?? ?? ?? 49 c7 85 d8 00 00 00 00 00 00 00"
        ]
    },
    {
        // FnText::ForceSetText prologue (RSI = const char* text) across JP 1.00 / 1.03 / 1.04
        reg: 'rsi',
        patterns: [
            "55 48 89 e5 41 57 41 56 53 50 49 89 f6 48 89 fb e8 ?? ?? ?? ?? 4d 85 f6 74 ?? 41 80 3e 00 4c 8d 7b 08 74 ?? 4c 89 f7 e8 ?? ?? ?? ?? 48 89 c2 eb",
            "55 48 89 e5 41 57 41 56 41 55 41 54 53 50 48 8b 07 49 89 f6 49 89 fc ff 50 30 4d 8d 7c 24 08 48 8d 35 ?? ?? ?? ?? 4c 89 ff e8 ?? ?? ?? ?? 49 c7 84 24 d8 00 00 00 00 00 00 00"
        ]
    }
];

const output = trans.send(s => s, '200+');
const recent = new Map();
let timer = null;
const started = Date.now();

function clean(text) {
    return text
        .replace(/\r\n?/g, '\n')
        .replace(/##\(([^)]+)\)/g, '')
        .replace(/@\/?[a-zA-Z#](?:\([-+\d.,\s]*\))?/g, '')
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
        .trim();
}

function readText(pointer) {
    if (pointer.isNull()) return null;
    const range = Process.findRangeByAddress(pointer);
    if (!range || range.protection[0] !== 'r') return null;
    const size = Math.min(8192, range.base.add(range.size).sub(pointer).toUInt32());
    const bytes = new Uint8Array(pointer.readByteArray(size));
    const end = bytes.indexOf(0);
    if (end <= 0) return null;
    try {
        return pointer.readUtf8String(end);
    } catch (_) {
        return pointer.readShiftJisString(end);
    }
}

function emitPointer(pointer) {
    try {
        const raw = readText(pointer);
        if (!raw) return;
        const text = clean(raw);
        if (!/[\u3040-\u30ff\u3400-\u9fff]/u.test(text)) return;
        const now = Date.now();
        const prev = recent.get(text);
        recent.set(text, now);
        if (recent.size > 512) recent.delete(recent.keys().next().value);
        if (prev && now - prev < 1500) return;
        output(text);
    } catch (_) { /* Ignore transient or non-string pointers. */ }
}

function poll() {
    if (Date.now() - started > 120000) {
        clearInterval(timer);
        console.error('[13 Sentinels] Text functions not found; tested on ' + testedVersion + '.');
        return;
    }
    const hits = hookGroups.map(() => new Map());
    try {
        for (const range of Process.enumerateRanges({ protection: 'r-x', coalesce: false })) {
            if (range.size < 4096 || Process.findModuleByAddress(range.base)) continue;
            for (let i = 0; i < hookGroups.length; ++i) {
                for (const pattern of hookGroups[i].patterns) {
                    for (const match of Memory.scanSync(range.base, range.size, pattern)) {
                        hits[i].set(match.address.toString(), match.address);
                    }
                }
            }
        }
        if (hits.some(found => found.size === 0)) return;
        if (hits.some(found => found.size !== 1)) {
            clearInterval(timer);
            console.error('[13 Sentinels] Ambiguous text signatures; no hooks installed.');
            return;
        }
        clearInterval(timer);
        const handles = [];
        try {
            for (let i = 0; i < hookGroups.length; ++i) {
                const reg = hookGroups[i].reg;
                const address = hits[i].values().next().value;
                handles.push(Interceptor.attach(address, {
                    onEnter() {
                        emitPointer(this.context[reg]);
                    }
                }));
            }
        } catch (error) {
            handles.forEach(handle => handle.detach());
            throw error;
        }
        console.log('[13 Sentinels] Text hooks attached; tested on ' + testedVersion + '.');
    } catch (error) {
        console.error('[13 Sentinels] ' + error);
    }
}

timer = setInterval(poll, 1000);
poll();
