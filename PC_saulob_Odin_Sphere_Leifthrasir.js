// ==UserScript==
// @name         Odin Sphere Leifthrasir (saulob PC port) [JP]
// @version      0.1.0
// @author       kanjieater
// @description  saulob's native PC port (tested 0.2.1 / 0.3.0), Japanese PS4 1.00 / 1.02
// * developer   Vanillaware
// * publisher   ATLUS
//
// https://github.com/saulob/odin-sphere-leifthrasir-pc
// ==/UserScript==

// Original PS4 code is privately mapped outside the launcher PE module (System V AMD64: text = RSI).
// Covers both the Refine UI/text engine (FnText::UpdateText, FnText::SetRawText) and the
// Classic/drama cutscene Shift-JIS text engine (OsUi_Text::SetSjisText).
const testedVersion = 'Japanese 1.00 / 1.02, saulob PC port 0.2.1 / 0.3.0';
const patterns = [
    // FnText::UpdateText (UTF-8 / macro-expanded UI, menus, lore, skills, items, NPC bubbles)
    "55 48 89 e5 41 57 41 56 41 55 41 54 53 48 83 ec 38 4c 8b 2d ?? ?? ?? ?? 49 89 fc 49 89 f6 49 8b 45 00 48 89 45 d0 41 8b 84 24 00 01 00 00 83 f8 01",
    // FnText::SetRawText (VM / raw FnText setter)
    "55 48 89 e5 41 57 41 56 41 55 41 54 53 50 49 89 fc 49 89 f6 48 8d 35 ?? ?? ?? ?? 4d 8d 7c 24 08 4c 89 ff e8 ?? ?? ?? ?? 49 c7 84 24 d8 00 00 00 00 00 00 00 49 8b 44 24 58",
    // OsUi_Text::SetSjisText (drama/story cutscene speech bubbles & Classic Mode text)
    "55 48 89 e5 41 57 41 56 41 55 41 54 53 48 83 e4 e0 48 81 ec ?? 01 00 00 48 8b 05 ?? ?? ?? ?? 49 89 f5 49 89 fc 44 89 84 24 ?? 01 00 00 c5 fa 11 8c 24 ?? 00 00 00 c5 fa 11 84 24 ?? 00 00 00 89"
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

function onText() {
    try {
        const raw = readText(this.context.rsi);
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
        console.error('[Odin Sphere] Text functions not found; tested on ' + testedVersion + '.');
        return;
    }
    const hits = patterns.map(() => []);
    try {
        for (const range of Process.enumerateRanges({ protection: 'r-x', coalesce: false })) {
            if (range.size < 4096 || Process.findModuleByAddress(range.base)) continue;
            for (let i = 0; i < patterns.length; ++i) {
                for (const match of Memory.scanSync(range.base, range.size, patterns[i])) hits[i].push(match.address);
            }
        }
        if (hits.some(found => found.length === 0)) return;
        if (hits.some(found => found.length !== 1)) {
            clearInterval(timer);
            console.error('[Odin Sphere] Ambiguous text signatures; no hooks installed.');
            return;
        }
        clearInterval(timer);
        const handles = [];
        try {
            for (const found of hits) handles.push(Interceptor.attach(found[0], { onEnter: onText }));
        } catch (error) {
            handles.forEach(handle => handle.detach());
            throw error;
        }
        console.log('[Odin Sphere] Text hooks attached; tested on ' + testedVersion + '.');
    } catch (error) {
        console.error('[Odin Sphere] ' + error);
    }
}

timer = setInterval(poll, 1000);
poll();
