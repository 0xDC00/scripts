// ==UserScript==
// @name         [SLPS-25774] Tales of Fandom Vol. 2 (Luke Version)
// @version      0.1
// @author       kanjieater
// @description  PCSX2 x64
// ==/UserScript==

const { setHookEE, asPsxPtr, asRawPtr } = require('./libPCSX2.js');

const sjis = new TextDecoder('shift_jis');
let lastText = '';

function decodeString(ptr, negated) {
    const bytes = [];
    for (let i = 0; i < 1024; i++) {
        const raw = ptr.add(i).readU8();
        if (raw === 0) break;
        bytes.push(negated ? (-raw) & 0xff : raw);
    }
    if (bytes.length === 0) return '';

    const out = [];
    for (let i = 0; i < bytes.length; i++) {
        const b = bytes[i];
        if (((b >= 0x81 && b <= 0x9f) || (b >= 0xe0 && b <= 0xef)) && i + 1 < bytes.length) {
            out.push(b, bytes[++i]);
        } else if (b === 0xf0 && i + 1 < bytes.length) {
            if (bytes[++i] === 0x40) out.push(0x0a);
        } else {
            out.push(b);
        }
    }

    return sjis
        .decode(new Uint8Array(out))
        .replace(/^[ \u3000]+|[ \u3000]+$/gm, '')
        .trim();
}

const sendText = trans.send((s) => s, '200+');

function msgHandler() {
    if (this.context.a0(asRawPtr).isNull()) return;
    const msg = this.context.a0(asPsxPtr);
    const mem = this.context.mem.readPointer();
    const nameAddr = msg.add(0x38).readU32();
    const textAddr = msg.add(0x3c).readU32();
    if (textAddr === 0) return;

    const speaker = nameAddr !== 0 ? decodeString(mem.add(nameAddr), true) : '';
    const body = decodeString(mem.add(textAddr), true);
    if (!body) return;

    const full = speaker ? `${speaker}\n${body}` : body;
    if (full === lastText) return;
    lastText = full;
    sendText(full);
}

setHookEE({
    0x142d20: msgHandler,
    0x142cb0: msgHandler,
    0x142ce0: msgHandler,
    0x142c40() {
        if (this.context.a2(asRawPtr).isNull()) return;
        const text = decodeString(this.context.a2(asPsxPtr), true);
        if (text) {
            lastText = '';
            sendText(text);
        }
    },
    0x142890() {
        if (this.context.a1(asRawPtr).isNull()) return;
        const negated = !this.context.a2(asRawPtr).isNull();
        const text = decodeString(this.context.a1(asPsxPtr), negated);
        if (text) {
            lastText = '';
            sendText(text);
        }
    },
});
