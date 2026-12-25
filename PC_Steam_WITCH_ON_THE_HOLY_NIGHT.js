// ==UserScript==
// @name         WITCH ON THE HOLY NIGHT
// @version      0.2
// @author       [blacktide082]
// @description  Steam
// * TYPE MOON
// * tested on ver1.1, ver1.2
//
// https://store.steampowered.com/app/2052410/WITCH_ON_THE_HOLY_NIGHT/
// ==/UserScript==

const __e = Process.enumerateModules()[0];
const handler = trans.send(s => s, '200+');

(function () {
    const dialogSigs = [
        // ver1.2
        '48 89 5C 24 20 55 56 57 41 54 41 55 41 56 41 57 48 8D AC 24 ?? ?? FF FF B8 ?? ?? 00 00 E8 ?? ?? ?? ?? 48 2B E0 0F 29 B4 24',
        // ver1.1
        '48 ?? ?? ?? ?? 48 ?? ?? ?? 48 ?? ?? ?? ???????? 33 C0 48 ?? ?? 10 48 ?? ?? 18 ???????? 66',
    ];
    let results = [];
    for (const dialogSig of dialogSigs) {
        results = Memory.scanSync(__e.base, __e.size, dialogSig);
        if (results.length !== 0) break;
    }
    if (results.length === 0) {
        console.error('[DialoguePattern] Hook not found!');
        return;
    }

    const address = results[0].address;
    console.log('[DialoguePattern] Found hook', address);
    Interceptor.attach(address, function (args) {
        // skip if not dialogue
        if (args[3] != 1) return;
        const text = args[2].readUtf16String()
            .replace(/<r.*?>(.*?)<\/r>/g, "$1") // remove furigana
            .split('\n')
            .map(s => s.trim())
            .join('');
        handler(text);
    });
})();
