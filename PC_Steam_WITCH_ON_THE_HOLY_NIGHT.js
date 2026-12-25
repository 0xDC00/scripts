// ==UserScript==
// @name         WITCH ON THE HOLY NIGHT
// @version      1.2
// @author       [blacktide082]
// @description  Steam
// * TYPE MOON
// * tested on ver1.2
//
// https://store.steampowered.com/app/2052410/WITCH_ON_THE_HOLY_NIGHT/
// ==/UserScript==

const __e = Process.enumerateModules()[0];
const handler = trans.send(s => s, '200+');

(function () {
    // Checks for U+FF08 and U+201C inside the dialogue function (ver1.1 and ver1.2)
    const dialogSig = 'BA 08 FF 00 00 41 B8 1C 20 00 00';
    const results = Memory.scanSync(__e.base, __e.size, dialogSig);
    if (results.length === 0) {
        console.error('[DialoguePattern] Hook not found!');
        return;
    }

    const address = findFunctionStart(results[0].address);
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

// Looks up the function containing an address in the exe's x64 unwind info
function findFunctionStart(address) {
    const RtlLookupFunctionEntry = new NativeFunction(
        Process.getModuleByName('ntdll.dll').getExportByName('RtlLookupFunctionEntry'),
        'pointer', ['pointer', 'pointer', 'pointer']
    );
    let entry = RtlLookupFunctionEntry(address, Memory.alloc(8), NULL);
    while (true) {
        const unwindInfo = __e.base.add(entry.add(8).readU32());
        const isChained = (unwindInfo.readU8() >> 3) & 4; // UNW_FLAG_CHAININFO
        if (!isChained) return __e.base.add(entry.readU32());
        const codeCount = unwindInfo.add(2).readU8();
        entry = unwindInfo.add(4 + ((codeCount + 1) & ~1) * 2);
    }
}
