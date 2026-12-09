// ==UserScript==
// @name         [PCSG01070]  Heiligenstadt no Uta
// @author       GO123
// @description  Vita3k v0.2.1 4549
// *Nippon Cultural Broadcasting Extend Inc
// ==/UserScript==

//------------------------------------------------
const { setHook } = require("./libVita3k.js");

const mainHandler = trans.send(handler, "200+"); // join 200ms

setHook({
    0x829668a0: mainHandler.bind_(null, 0, 0, "dialogue"),//dialogue

});

function handler(regs, index, offset, hookname) {
    const address = regs[index].value.add(offset);

    console.log("onEnter: " + hookname);
    //  console.log(hexdump(address, { header: false, ansi: false, length: 0x50 }));

    const len = address.add(0x8).readU32() * 2;
    let s = address.add(0xC).readUtf16String(len);
    s = s.replaceAll(/[\s]/g, '');


    return s;
}
