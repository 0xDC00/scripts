// ==UserScript==
// @name         [010058701CFC4000] MIX DUNK -KING OF BASKETBALL-
// @version      1.0.0
// @author       GO123
// @description  Yuzu
// * Idea Factory, Otomate
// * Unity
// ==/UserScript==
const gameVer = '1.0.0';

const { setHook } = require('./libYuzu.js');
const mainHandler = trans.send(handler, '200++');

setHook({
    '1.0.0': {
        [0x81d3a180 - 0x80004000]: mainHandler.bind_(null, 0, "text"),
    }
}[globalThis.gameVer = globalThis.gameVer ?? gameVer]);

function handler(regs, index, hookname) {
    const address = regs[index].value;
    console.log('onEnter');
    // console.log(hexdump(address, { header: false, ansi: false, length: 0x50 }));

    /* processString */
    const len = address.add(0x10).readU32() * 2;
    let s = address.add(0x14).readUtf16String(len);
    s = s.replaceAll(/[\s]/g, '');
    s = s.replaceAll("$", '');
    s = s.replaceAll("\\", '');
    s = s.replaceAll("#", '');

    return s;
}
