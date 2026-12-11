// ==UserScript==
// @name         [01008B7005B64000] Hakuouki Shinkai: Fuukaden (薄桜鬼 真改 風華伝 for Nintendo Switch)
// @version      1.0.0
// @author       kanjieater
// @description  Yuzu/Eden/Sudachi
// * Design Factory Co., Ltd. & Otomate
// * Idea Factory Co., Ltd.
// ==/UserScript==
const gameVer = '1.0.0';

const { setHook } = require('./libYuzu.js');

const mainHandler = trans.send(handler, '200+');
const choiceHandler = trans.send(handler, '200+');

const dict = { word: '', meaning: '' };
let lastDict = '';

const flushDict = trans.send(() => {
    const text = [dict.word, dict.meaning].filter(Boolean).join('\n');
    dict.word = '';
    dict.meaning = '';
    if (!text || text === lastDict) return null;
    lastDict = text;
    return text;
}, 200);

function dictHandler(regs, index, key) {
    const text = handler(regs, index, key);
    if (text) {
        dict[key] = text;
        flushDict();
    }
}

setHook({
    '1.0.0': {
        [0x8003f59c - 0x80004000]: mainHandler.bind_(null, 22, 'text'),           // advTalkMsg (main story dialogue & narration)
        [0x80029d74 - 0x80004000]: mainHandler.bind_(null, 22, 'novel text'),     // ADV_NOVEL_TEXT (full-screen novel text)
        // [0x800401e8 - 0x80004000]: mainHandler.bind_(null, 23, 'name'),        // advTalkName (speaker name)
        [0x8003ec38 - 0x80004000]: choiceHandler.bind_(null, 21, 'choice'),       // AdvUiSelect (choices)
        [0x80044cfc - 0x80004000]: dictHandler.bind_(null, 21, 'word'),           // AdvUiDictionaryDetail / PopUp word
        [0x80044db8 - 0x80004000]: dictHandler.bind_(null, 0, 'meaning'),         // AdvUiDictionaryDetail / PopUp explanation
    }
}[globalThis.gameVer = globalThis.gameVer ?? gameVer]);

function clean(s) {
    return s
        .replace(/#Ruby\[([^,]+),(?:#\w+\[[^\]]*\])?[^\]]*\]/g, '$1')
        .replace(/#n\u3000?/g, '')
        .replace(/#\w+(?:\[[^\]]*\])?/g, '')
        .trim();
}

function handler(regs, index, hookname) {
    const address = regs[index].value;
    // console.log('onEnter: ' + hookname);
    // console.log(hexdump(address, { header: false, ansi: false, length: 0x50 }));
    if (address.isNull() || address.readU8() === 0) return null;
    const s = clean(address.readUtf8String());
    if (!s) return null;
    if (hookname !== 'word' && hookname !== 'meaning') lastDict = '';
    return s;
}
