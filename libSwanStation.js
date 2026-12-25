// @name         RetroArch SwanStation JIT Hooker
// @version      0.1
// @author       kanjieater
// @description  windows (x64)

if (module.parent === null) {
    throw "I'm not a text hooker!";
}

const CORE_NAME = 'swanstation_libretro.dll';
const RETRO_MEMORY_SYSTEM_RAM = 2;

const REG_NAMES = [
    'zero', 'at', 'v0', 'v1', 'a0', 'a1', 'a2', 'a3',
    't0', 't1', 't2', 't3', 't4', 't5', 't6', 't7',
    's0', 's1', 's2', 's3', 's4', 's5', 's6', 's7',
    't8', 't9', 'k0', 'k1', 'gp', 'sp', 'fp', 'ra',
];

function scanSingle(mod, name, pattern) {
    const matches = [];
    for (const range of mod.enumerateRanges('r-x')) {
        matches.push(...Memory.scanSync(range.base, range.size, pattern));
    }
    if (matches.length !== 1) {
        throw new Error(`[libSwanStation] Expected 1 match for ${name}, found ${matches.length}`);
    }
    return matches[0].address;
}

function readRipRel(insnAddr, dispOffset, insnLen) {
    return insnAddr.add(insnLen).add(insnAddr.add(dispOffset).readS32());
}

let getMemoryData = null;
let getMemorySize = null;
let executeBlockStub = NULL;
let regsPc = NULL;
let regsBase = NULL;
let fastLookupTable = NULL;
let ramMask = 0x1fffff;
let coreReady = false;

const operations = new Map();
const hookedHostAddrs = new Map();

function getRamBase() {
    if (getMemoryData === null) return NULL;
    const base = getMemoryData(RETRO_MEMORY_SYSTEM_RAM);
    if (!base.isNull()) {
        const size = getMemorySize(RETRO_MEMORY_SYSTEM_RAM).toNumber();
        if (size > 0 && (size & (size - 1)) === 0) {
            ramMask = size - 1;
        }
    }
    return base;
}

function asPsxPtr(guestAddr) {
    const base = getRamBase();
    if (base.isNull()) return NULL;
    return base.add((guestAddr >>> 0) & ramMask);
}

const context = {
    get mem() {
        return getRamBase();
    },
    pc() {
        return regsPc.readU32();
    },
};

for (let i = 0; i < REG_NAMES.length; i++) {
    const offset = i * 4;
    context[REG_NAMES[i]] = (view) => {
        const val = regsBase.add(offset).readU32();
        return view ? view(val) : val;
    };
}

function attachBlock(guestPc, hostCode, forceReattach) {
    if (hostCode.isNull() || hostCode.equals(executeBlockStub)) return;
    const op = operations.get(guestPc);
    if (!op) return;

    const key = hostCode.toString();
    if (!forceReattach && hookedHostAddrs.get(key) === guestPc) return;
    if (hookedHostAddrs.has(key) && typeof Breakpoint.remove === 'function') {
        Breakpoint.remove(hostCode);
    }

    const thiz = Object.create(null);
    thiz.context = context;
    hookedHostAddrs.set(key, guestPc);

    console.log('Attach PSX:', ptr(guestPc));
    Breakpoint.add(hostCode, () => {
        op.call(thiz);
    });
}

function attachExisting(pc) {
    const page = fastLookupTable.add((pc >>> 16) * 8).readPointer();
    if (!page.isNull()) {
        const hostCode = page.add(uint64(pc).shl(1)).readPointer();
        attachBlock(pc, hostCode, false);
    }
}

function initCore(core) {
    if (coreReady) return;

    getMemoryData = new NativeFunction(core.getExportByName('retro_get_memory_data'), 'pointer', ['uint']);
    getMemorySize = new NativeFunction(core.getExportByName('retro_get_memory_size'), 'size_t', ['uint']);

    const execMatch = scanSingle(
        core,
        'ExecuteBlock',
        '8b 0d ?? ?? ?? ?? b2 01 8b 05 ?? ?? ?? ?? d1 e9 83 e0 fc 83 e1 01 0b c8 e8'
    );
    executeBlockStub = execMatch.sub(4);
    regsPc = readRipRel(execMatch.add(8), 2, 6);
    regsBase = regsPc.sub(0x88);

    const insertMatch = scanSingle(
        core,
        'InsertBlockIntoPageTable',
        '8b 19 48 8b f9 8b cb 81 e1 fc ff ff 1f 81 f9 00 00 20 00'
    );
    const insertBlock = insertMatch.sub(0xb);

    const fastLookupMatch = scanSingle(
        core,
        'FastLookupTable',
        '83 e0 fc 48 39 35 ?? ?? ?? ?? 74 ?? 8b c8 8b d0 48 8d 05 ?? ?? ?? ?? 48 c1 e9 10 48 8b 0c c8 48 8b 47 08 48 89 04 51'
    );
    fastLookupTable = readRipRel(fastLookupMatch.add(16), 3, 7);

    Interceptor.attach(insertBlock, {
        onEnter(args) {
            const block = args[0];
            const guestPc = (block.readU32() & 0xfffffffc) >>> 0;
            if (!operations.has(guestPc)) return;
            attachBlock(guestPc, block.add(8).readPointer(), true);
        },
    });

    coreReady = true;
    console.log(`[libSwanStation] Attached to ${CORE_NAME}`);
    for (const pc of operations.keys()) {
        attachExisting(pc);
    }
}

const existingCore = Process.findModuleByName(CORE_NAME);
if (existingCore !== null) {
    initCore(existingCore);
} else {
    console.log(`[libSwanStation] Waiting for ${CORE_NAME}...`);
    const timer = setInterval(() => {
        const mod = Process.findModuleByName(CORE_NAME);
        if (mod !== null) {
            clearInterval(timer);
            initCore(mod);
        }
    }, 250);
}

function setHook(hooks) {
    for (const [key, fn] of Object.entries(hooks)) {
        const pc = (Number(key) & 0xfffffffc) >>> 0;
        operations.set(pc, fn);
        if (coreReady) {
            attachExisting(pc);
        }
    }
}

module.exports = exports = {
    setHook,
    asPsxPtr,
};
