// ==UserScript==
// @name         [01008B7005B64000] Hakuouki Shinkai: Fuukaden (薄桜鬼 真改 風華伝 for Nintendo Switch)
// @version      1.0.0
// @author       kanjieater
// @description  Yuzu/Eden/Sudachi, Ryujinx
// * Design Factory Co., Ltd. & Otomate
// * Idea Factory Co., Ltd.
// ==/UserScript==
const gameVer = '1.0.0';

// If attached after KProcess::Initialize (e.g. Playnite launching Eden with -g + GSM auto-attach),
// recover the already-mapped guest ASLR offset before libYuzu.js reads sessionStorage.
(function recoverAslrOffset() {
    if (Process.platform !== 'windows' || Process.arch !== 'x64') return;
    if (sessionStorage.getItem('ASLR_Offset') != null) return;
    try {
        const k32 = Process.findModuleByName('kernel32.dll');
        const vqPtr = k32 && k32.findExportByName('VirtualQuery');
        if (!vqPtr) return;
        const VirtualQuery = new NativeFunction(vqPtr, 'size_t', ['pointer', 'pointer', 'size_t']);
        const mbi = Memory.alloc(64);
        const minGap = uint64(0x80000000);
        const maxGap = uint64(0x100000000);
        const alignMask = uint64('0x1fffff');
        const alignInv = uint64('0xffffffffffe00000');
        const maxAddr = ptr('0x7ffffffff000');
        let addr = ptr(0);
        for (let i = 0; i < 200000 && addr.compare(maxAddr) < 0; i++) {
            if (VirtualQuery(addr, mbi, 48).toNumber() === 0) break;
            const base = mbi.readPointer();
            const regionSize = mbi.add(24).readU64();
            if (regionSize.equals(0)) break;
            const state = mbi.add(32).readU32(); // MEM_RESERVE === 0x2000
            const nextAddr = base.add(regionSize);
            if (state === 0x2000 && regionSize.compare(minGap) >= 0 && regionSize.compare(maxGap) < 0) {
                try {
                    if (
                        nextAddr.add(0x4008).readUtf8String(4) === 'MOD0' &&
                        nextAddr.add(0x21a8a1).readUtf8String(32) === 'ADV_UI_DICTIONARY_DETAIL-Explain'
                    ) {
                        // Eden/Yuzu HostMemory aligns virtual_base up to 2 MiB inside the MEM_RESERVE arena.
                        const fastmemBase = ptr(uint64(base.toString()).add(alignMask).and(alignInv).toString());
                        const guestBase = nextAddr.sub(fastmemBase);
                        if (guestBase.compare(ptr(0x80000000)) >= 0) {
                            const aslr = guestBase.sub(0x80000000).toUInt32();
                            sessionStorage.setItem('ASLR_Offset', aslr);
                            console.log('Recovered late-attach ASLR Offset: 0x' + aslr.toString(16));
                            return;
                        }
                    }
                } catch (_) {}
            }
            addr = nextAddr;
        }
    } catch (_) {}
})();

const { setHook } = require('./libYuzu.js');

const mainHandler = trans.send(handler, '200+');
const choiceHandler = trans.send(handler, '200+');

let dictTimer = null;
let dictWord = '';
let dictMeaning = '';
let lastDict = '';
let lastDictTime = 0;

function flushDict() {
    clearTimeout(dictTimer);
    dictTimer = setTimeout(() => {
        const text = [dictWord, dictMeaning].filter(Boolean).join('\n');
        dictWord = '';
        dictMeaning = '';
        if (!text) return;
        const now = Date.now();
        if (text === lastDict && now - lastDictTime < 1500) return;
        lastDict = text;
        lastDictTime = now;
        trans.send(text);
    }, 200);
}

function dictWordHandler(regs, index, hookname) {
    const text = handler(regs, index, hookname);
    if (text) {
        dictWord = text;
        flushDict();
    }
}

function dictMeaningHandler(regs, index, hookname) {
    const text = handler(regs, index, hookname);
    if (text) {
        dictMeaning = text;
        flushDict();
    }
}

setHook({
    '1.0.0': {
        [0x8003f59c - 0x80004000]: mainHandler.bind_(null, 22, 'text'),               // advTalkMsg (main story dialogue & narration)
        [0x80029d74 - 0x80004000]: mainHandler.bind_(null, 22, 'novel text'),         // ADV_NOVEL_TEXT (full-screen novel text)
        // [0x800401e8 - 0x80004000]: mainHandler.bind_(null, 23, 'name'),            // advTalkName (speaker name)
        [0x8003ec38 - 0x80004000]: choiceHandler.bind_(null, 21, 'choice'),           // AdvUiSelect (choices)
        [0x80044cfc - 0x80004000]: dictWordHandler.bind_(null, 21, 'dict word'),      // AdvUiDictionaryDetail / PopUp word
        [0x80044db8 - 0x80004000]: dictMeaningHandler.bind_(null, 0, 'dict meaning'), // AdvUiDictionaryDetail / PopUp explanation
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
