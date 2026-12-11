// ==UserScript==
// @name         [01007FF023A0E000] Hakuouki Ibun Berezinskii no Majo
// @version      1.0.1
// @author       GO123
// @description  Yuzu
// * Unity
// ==/UserScript==
const gameVer = '1.0.1';
const { setHook } = require('./libYuzu.js');

const mainHandler = trans.send(handler, '200+'); // join 200ms

setHook({
    '1.0.1': {
        [0x81ef59b0 - 0x80004000]: mainHandler.bind_(null, 0, "dialogue"),
        [0x81ccea58 - 0x80004000]: mainHandler.bind_(null, 1, "dict1"),
        [0x81cd00e0 - 0x80004000]: mainHandler.bind_(null, 1, "dict2"),
    }
}[globalThis.gameVer = globalThis.gameVer ?? gameVer]);

function handler(regs, index, hookname) {
    console.log('onEnter: ' + hookname);
    const address = regs[index].value;
  // console.log(hexdump(address, { header: false, ansi: false, length: 0x50 }));

    /* processString */
    const len = address.add(0x10).readU16() * 2;
    let s = address.add(0x14).readUtf16String(len);
    s = s.replace(/\n+|(\\n)+/g, ' ');
    s = s.replace(/#n/g, '');
	s = s.replaceAll("\\", '');
	s = s.replaceAll("$", '');
	s = s.replaceAll(/[\s]/g, '');
	s = s.replaceAll("#", '');
    return s;
}
