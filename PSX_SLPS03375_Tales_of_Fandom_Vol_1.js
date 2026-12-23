// ==UserScript==
// @name         [SLPS-03375] Tales of Fandom Vol. 1 (Cless Version)
// @version      0.1
// @author       kanjieater
// @description  RetroArch (SwanStation) x64
// ==/UserScript==

const { setHook, asPsxPtr } = require('./libSwanStation.js');

const sjis = new TextDecoder('shift_jis');
let lastText = '';

function readShiftJis(ptr) {
    if (ptr.isNull()) return '';
    const bytes = [];
    for (let i = 0; i < 1024; i++) {
        const b = ptr.add(i).readU8();
        if (b === 0) break;
        bytes.push(b);
    }
    if (bytes.length === 0) return '';
    return sjis
        .decode(new Uint8Array(bytes))
        .replace(/^[ \u3000]+|[ \u3000]+$/gm, '')
        .trim();
}

const sendText = trans.send((s) => s, '200+');

setHook({
    0x80049e84() {
        const text = readShiftJis(this.context.a0(asPsxPtr));
        if (!text || text === lastText) return;
        lastText = text;
        sendText(text);
    },
});
