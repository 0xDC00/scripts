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

function makeBatchHandler(delay) {
    const send = trans.send((s) => s, delay);
    return function (regs, index, hookname) {
        const text = handler(regs, index, hookname);
        if (text) send(text);
    };
}

const mainHandler = makeBatchHandler('200+');
const choiceHandler = makeBatchHandler('200+');

const dict = { word: '', meaning: '' };
let lastDict = '';
let lastDictTime = 0;

const flushDict = trans.send(() => {
    const text = [dict.word, dict.meaning].filter(Boolean).join('\n');
    dict.word = '';
    dict.meaning = '';
    if (!text) return null;
    const now = Date.now();
    if (text === lastDict && now - lastDictTime < 1500) return null;
    lastDict = text;
    lastDictTime = now;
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
    return s || null;
}
