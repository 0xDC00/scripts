// @name         AppleHv Ryujinx Hooker
// @author       Antigravity
// @description  macOS arm64 (Apple Silicon) Hypervisor.framework backend for Ryujinx forks (Astris, Ryubing)

if (module.parent === null) {
    throw "I'm not a text hooker!";
}

if (Process.platform !== 'darwin' || Process.arch !== 'arm64') {
    throw new Error('libRyujinxAppleHv.js only supports macOS arm64');
}

if (globalThis.ARM === true) {
    throw new Error('libRyujinxAppleHv.js does not support 32-bit ARM Switch titles (globalThis.ARM = true)');
}

const isNativeAotRyu = Process.findModuleByName('libryujinx.dylib') !== null;

const hvMod = Process.findModuleByName('Hypervisor')
    ?? Module.load('/System/Library/Frameworks/Hypervisor.framework/Hypervisor');

const hv_vcpu_get_sys_reg_ptr = hvMod.getExportByName('hv_vcpu_get_sys_reg');

const hv_vcpu_get_reg = new NativeFunction(
    hvMod.getExportByName('hv_vcpu_get_reg'),
    'int',
    ['uint64', 'uint32', 'pointer']
);
const hv_vcpu_set_reg = new NativeFunction(
    hvMod.getExportByName('hv_vcpu_set_reg'),
    'int',
    ['uint64', 'uint32', 'uint64']
);
const hv_vcpu_get_sys_reg = new NativeFunction(
    hv_vcpu_get_sys_reg_ptr,
    'int',
    ['uint64', 'uint32', 'pointer']
);
const hv_vcpu_set_sys_reg = new NativeFunction(
    hvMod.getExportByName('hv_vcpu_set_sys_reg'),
    'int',
    ['uint64', 'uint32', 'uint64']
);

const sysMod = Process.getModuleByName('libSystem.B.dylib');
const sysIcacheInvalidatePtr = sysMod.findExportByName('sys_icache_invalidate');
const sys_icache_invalidate = sysIcacheInvalidatePtr
    ? new NativeFunction(sysIcacheInvalidatePtr, 'void', ['pointer', 'size_t'])
    : null;
const osUnfairLockPtr = sysMod.findExportByName('os_unfair_lock_lock');
const osUnfairUnlockPtr = sysMod.findExportByName('os_unfair_lock_unlock');
const machTaskSelf = new NativeFunction(
    sysMod.getExportByName('mach_task_self'),
    'uint32',
    []
);
const machVmRegion = new NativeFunction(
    sysMod.getExportByName('mach_vm_region'),
    'int',
    ['uint32', 'pointer', 'pointer', 'int', 'pointer', 'pointer', 'pointer']
);

const HV_SYS_REG_TTBR0_EL1 = 0xc100;
const HV_SYS_REG_ELR_EL1 = 0xc201;
const HV_SYS_REG_SP_EL0 = 0xc208;
const HV_SYS_REG_ESR_EL1 = 0xc290;
const ESR_EC_SVC64 = 0x15;
// ESR_EL1 for trapped MRS XZR, TPIDRRO_EL0:
// EC=0x18, IL=1, Op0=3, Op1=3, CRn=13, CRm=0, Op2=3, Rt=31 (XZR), Direction=1 (MRS)
const ESR_MRS_XZR_TPIDRRO_EL0 = 0x6030fbe1;
const INSN_NOP = 0xd503201f;
const MOD0_MAGIC = 0x30444f4d; // 'MOD0' LE
const LNY0_MAGIC = 0x30594e4c; // 'LNY0' LE
const LNY1_MAGIC = 0x31594e4c; // 'LNY1' LE
const SVC_HOOK_ID = 0x4147;
const SVC_HOOK_INSN = (0xd4000001 | (SVC_HOOK_ID << 5)) >>> 0;
const PA_MASK = uint64('0x0000fffffffff000');
const PA_L1_BLOCK_MASK = uint64('0x0000ffffc0000000');
const PA_L2_BLOCK_MASK = uint64('0x0000ffffffe00000');

const MAX_HOOKS = 128;
const TEXT_TAIL_GUARD_BYTES = 16;
const NON_MAIN_MODULE_PATHS = new Set(['nnrtld', 'nnsdk', 'sdk', 'multimedia']);
// Native HookEntry struct layout (16 bytes):
//   +0x00: uint64 host_addr
//   +0x08: uint32 orig_insn
//   +0x0c: uint32 restored (0 = active, 1 = restored)
// Note: Mutable state accessed by svcCModule MUST live in rw- Memory.alloc() buffers
// rather than CModule globals, because Frida maps CModule sections r-x on macOS arm64 (W^X).
const HOOK_ENTRY_SIZE = 16;
const nativeHookTable = Memory.alloc(MAX_HOOKS * HOOK_ENTRY_SIZE);
const nativeHookCount = Memory.alloc(4);
nativeHookCount.writeU32(0);
const ttbr0InitFlag = Memory.alloc(4);
ttbr0InitFlag.writeU32(0);
const ttbr0InitLock = Memory.alloc(8);
ttbr0InitLock.writeU64(0);

const patchedHooks = new Map(); // guestVaStr -> { hostAddr, origInsn, trampHost, trampGuestVa, op, tableIdx }
const ipaToHost = new Map(); // 4KB-aligned IPA hex string -> pinned NativePointer
const regBuf = Memory.alloc(8);

let guestMemBase = null;
let guestMemSize = 0;
let guestDramRegions = [];
let mainDramHost = null;
let mainDramOffset = null;
let mainGuestBase = null;
let pendingMainCandidates = [];
let flatMappingBase = null;
let ttbr0Ipa = null;
let ttbr0Host = null;
let ttbr0RangeSize = 0;
let cachedRootPt = null;
let pendingHookEntries = [];
let trampSlots = [];
let cachedPadBounds = null;
let cachedTextTailBounds = null;
let ttbr0DiscoveryAttempts = 0;
const MAX_TTBR0_DISCOVERY_ATTEMPTS = 8;
const reusedTramps = new Map(); // rel -> trampHost already populated with exact [relocInsn, branchBack]
let svcCModule = null;
let jsAgentCallback = null;
let ttbr0InitCallback = null;
let svcSiteListener = null;

console.warn('[Compatibility]');
console.warn('Ryujinx AppleHv (macOS Hypervisor.framework)');

/**
 * Return true when verbose AppleHv internal diagnostics are enabled via `globalThis.APPLEHV_DEBUG`.
 * @returns {boolean}
 */
function isDebug() {
    return globalThis.APPLEHV_DEBUG === true;
}

/**
 * Flush instruction cache for patched host/guest shared memory.
 * @param {NativePointer} addr
 * @param {number} size
 */
function flushIcache(addr, size) {
    if (sys_icache_invalidate !== null) {
        sys_icache_invalidate(addr, size);
    }
}

/**
 * Enumerate readable+writable Mach VM regions via `mach_vm_region` (`VM_REGION_BASIC_INFO_64`),
 * because Frida's `Process.enumerateRanges` fragments/misreports `SM=SHM` blocks on macOS.
 * @returns {Array<{base: NativePointer, size: number, sizeU64: UInt64}>}
 */
function enumerateRwMachRegions() {
    const VM_REGION_BASIC_INFO_64 = 9;
    const VM_REGION_BASIC_INFO_COUNT_64 = 9;
    const addrPtr = Memory.alloc(8);
    const sizePtr = Memory.alloc(8);
    const infoPtr = Memory.alloc(64);
    const countPtr = Memory.alloc(4);
    const objPtr = Memory.alloc(4);

    addrPtr.writeU64(0x100000000);
    const task = machTaskSelf();
    const out = [];

    for (let i = 0; i < 65536; i++) {
        countPtr.writeU32(VM_REGION_BASIC_INFO_COUNT_64);
        const kr = machVmRegion(task, addrPtr, sizePtr, VM_REGION_BASIC_INFO_64, infoPtr, countPtr, objPtr);
        if (kr !== 0) {
            break;
        }
        const a = addrPtr.readU64();
        const sz = sizePtr.readU64();
        const prot = infoPtr.readU32();
        const next = a.add(sz);
        if (sz.equals(0) || next.compare(a) <= 0) {
            break;
        }
        if ((prot & 3) === 3) {
            out.push({
                base: ptr('0x' + a.toString(16)),
                size: sz.toNumber(),
                sizeU64: sz,
            });
        }
        addrPtr.writeU64(next);
    }
    return out;
}

/**
 * Locate the contiguous ~4GB Switch physical DRAM block (`0x7000000000..` / `0x7020000000..`).
 * @returns {{ base: NativePointer, size: number, regions: Array<{base: NativePointer, size: number, sizeU64: UInt64}> }}
 */
function findGuestMemoryBlock() {
    if (guestMemBase !== null) {
        return { base: guestMemBase, size: guestMemSize, regions: guestDramRegions };
    }

    const regions = enumerateRwMachRegions().sort((a, b) => a.base.compare(b.base));
    let spanStart = null;
    let spanEnd = null;
    let spanSize = 0;
    let spanRegions = [];
    let bestStart = null;
    let bestSize = 0;
    let bestRegions = [];

    for (const r of regions) {
        if (spanStart === null) {
            spanStart = r.base;
            spanEnd = r.base.add(r.sizeU64);
            spanSize = r.size;
            spanRegions = [r];
            continue;
        }
        if (r.base.equals(spanEnd)) {
            spanEnd = spanEnd.add(r.sizeU64);
            spanSize += r.size;
            spanRegions.push(r);
        } else {
            if (spanSize > bestSize) {
                bestSize = spanSize;
                bestStart = spanStart;
                bestRegions = spanRegions;
            }
            spanStart = r.base;
            spanEnd = r.base.add(r.sizeU64);
            spanSize = r.size;
            spanRegions = [r];
        }
    }
    if (spanStart !== null && spanSize > bestSize) {
        bestSize = spanSize;
        bestStart = spanStart;
        bestRegions = spanRegions;
    }

    if (bestStart === null || bestSize < 0x80000000) {
        throw new Error(
            'Failed to locate AppleHv 4GB guest memory block (best span: ' +
            (bestStart ?? 'null') + ', size=0x' + bestSize.toString(16) +
            '). Ensure Hypervisor mode is enabled.'
        );
    }

    guestMemBase = bestStart;
    guestMemSize = bestSize;
    guestDramRegions = bestRegions;
    if (isDebug()) {
        console.log('AppleHv guest DRAM block:', guestMemBase, 'size=0x' + guestMemSize.toString(16));
    }
    return { base: guestMemBase, size: guestMemSize, regions: guestDramRegions };
}

/**
 * Check if a host pointer looks like a Switch NSO header (`[0|NOP|B]; .word mod0_off` -> `MOD0`).
 * Returns the MOD0 `bss_start` offset from NSO base (module image size), or 0 if not an NSO.
 * @param {NativePointer} addr
 * @returns {number}
 */
function getNsoImageSize(addr) {
    try {
        const w0 = addr.readU32();
        const isValidW0 = w0 === 0 || w0 === INSN_NOP || ((w0 & 0xfe000000) >>> 0) === 0x14000000;
        if (!isValidW0) {
            return 0;
        }
        const modOff = addr.add(4).readU32();
        if (modOff < 8 || modOff > 0x100 || (modOff & 3) !== 0) {
            return 0;
        }
        const modAddr = addr.add(modOff);
        if (modAddr.readU32() !== MOD0_MAGIC) {
            return 0;
        }
        const bssStartOff = modAddr.add(8).readS32();
        const bssEndOff = modAddr.add(12).readS32();
        if (bssStartOff <= 0 || bssEndOff < bssStartOff || bssStartOff >= 0x40000000) {
            return 0;
        }
        return modOff + bssStartOff;
    } catch (_) {
        return 0;
    }
}

/**
 * Read the Switch NSO `.rodata` `ModulePath` string if `pageHost` starts with a valid header
 * (`{ u32 zero; u32 len; char ascii[len]; }`), or `null` otherwise.
 * @param {NativePointer} pageHost Host pointer to a 4KB-aligned page inside an NSO
 * @returns {string|null}
 */
function readModulePathAtPage(pageHost) {
    try {
        if (pageHost.readU32() !== 0) {
            return null;
        }
        const len = pageHost.add(4).readU32();
        if (len < 4 || len > 0x200) {
            return null;
        }
        for (let i = 0; i < len; i++) {
            const c = pageHost.add(8 + i).readU8();
            if (c < 0x20 || c > 0x7e) {
                return null;
            }
        }
        if (8 + len < 0x1000 && pageHost.add(8 + len).readU8() !== 0) {
            return null;
        }
        return pageHost.add(8).readUtf8String(len);
    } catch (_) {
        return null;
    }
}

/**
 * Locate the `.rodata` `ModulePath` string of a candidate NSO via `MOD0` + `.dynamic` + `.eh_frame_hdr`.
 * @param {NativePointer} nsoHost Host pointer to the start of the candidate NSO
 * @param {number} maxSampleOffset Highest hook offset checked against this NSO
 * @returns {string|null}
 */
function getNsoModulePath(nsoHost, maxSampleOffset) {
    try {
        const modOff = nsoHost.add(4).readU32();
        if (modOff < 8 || modOff > 0x100 || (modOff & 3) !== 0) {
            return null;
        }
        const mod = nsoHost.add(modOff);
        if (mod.readU32() !== MOD0_MAGIC) {
            return null;
        }
        const dynOff = mod.add(4).readS32();
        const bssStart = modOff + mod.add(8).readS32();
        const ehStart = mod.add(16).readS32();
        const ehEnd = mod.add(20).readS32();
        const { pltSize, roStartMin } = parseDynamicInfo(nsoHost, modOff, dynOff, ehStart);
        const lastFnEnd = parseEhFrameLastCodeEnd(nsoHost, modOff, ehStart, ehEnd);
        const roMinPage = roStartMin > 0 ? ((roStartMin & ~0xfff) >>> 0) : ((bssStart & ~0xfff) >>> 0);

        if (lastFnEnd > 0) {
            const expectedRoPage = (((lastFnEnd + pltSize + 0xfff) & ~0xfff) >>> 0);
            for (let delta = 0; delta <= 0x2000; delta += 0x1000) {
                const candPage = expectedRoPage + delta;
                if (candPage >= bssStart) {
                    break;
                }
                const mp = readModulePathAtPage(nsoHost.add(candPage));
                if (mp !== null) {
                    return mp;
                }
            }
        }

        if (roMinPage >= 0x2000) {
            const scanStart = Math.max(0x2000, (((maxSampleOffset + 0x1000) & ~0xfff) >>> 0));
            for (let pOff = scanStart; pOff <= roMinPage; pOff += 0x1000) {
                const mp = readModulePathAtPage(nsoHost.add(pOff));
                if (mp !== null) {
                    return mp;
                }
            }
        }
    } catch (_) {
        // Best-effort identification
    }
    return null;
}

/**
 * Return true if a Switch NSO `ModulePath` identifies a known non-`main` system/SDK module
 * (`nnrtld`, `nnSdk`, `sdk`, `multimedia`).
 * @param {string|null} modulePath
 * @returns {boolean}
 */
function isKnownNonMainModulePath(modulePath) {
    if (!modulePath) {
        return false;
    }
    const base = modulePath.replace(/\\/g, '/').split('/').pop().trim().toLowerCase();
    const stem = base.replace(/\.(nss|nso|elf|so)$/i, '');
    return NON_MAIN_MODULE_PATHS.has(stem);
}

/**
 * Locate the `main` NSO inside the 4GB guest DRAM block (`0x7000000000..0x7100000000`).
 * If multiple NSOs match `sampleOffsets`, filters out known non-`main` system modules
 * (`nnrtld`, `nnSdk`, `sdk`, `multimedia`) via `.rodata` `ModulePath`, and if still ambiguous,
 * stores remaining candidates in `pendingMainCandidates` for exact Switch-ABI guest-VA
 * disambiguation once `TTBR0_EL1` is resolved.
 * @param {number[]} sampleOffsets Relative offsets from main NSO base to validate
 * @returns {{ host: NativePointer|null, dramOffset: UInt64|null }}
 */
function findMainNsoDram(sampleOffsets) {
    if (mainDramHost !== null) {
        return { host: mainDramHost, dramOffset: mainDramOffset };
    }

    const { base, regions } = findGuestMemoryBlock();
    const maxSampleOffset = sampleOffsets.length > 0 ? Math.max(...sampleOffsets) : 0;

    const matchesOffsets = (candidateHost, imageSize) => {
        if (imageSize <= maxSampleOffset) {
            return false;
        }
        for (const off of sampleOffsets) {
            try {
                if (candidateHost.add(off).readU32() === 0) {
                    return false;
                }
            } catch (_) {
                return false;
            }
        }
        return true;
    };

    const nsoCandidates = [];
    const seenPageBases = new Set();
    const CHUNK = 0x10000000;
    for (const r of regions) {
        for (let off = 0; off < r.size; off += CHUNK) {
            const chunkLen = Math.min(CHUNK, r.size - off);
            try {
                const hits = Memory.scanSync(r.base.add(off), chunkLen, '4d 4f 44 30'); // 'MOD0'
                for (const hit of hits) {
                    const pageBase = hit.address.and(ptr('0xfffffffffffff000'));
                    const baseKey = pageBase.toString();
                    if (seenPageBases.has(baseKey)) {
                        continue;
                    }
                    const imgSz = getNsoImageSize(pageBase);
                    if (imgSz > 0) {
                        seenPageBases.add(baseKey);
                        const dramOff = uint64(pageBase.sub(base).toString());
                        nsoCandidates.push({ host: pageBase, dramOff, imgSz });
                    }
                }
            } catch (_) {
                // Uncommitted chunk
            }
        }
    }

    const matched = [];
    for (const cand of nsoCandidates) {
        const ok = matchesOffsets(cand.host, cand.imgSz);
        if (isDebug()) {
            console.log('NSO candidate: dram=0x' + cand.dramOff.toString(16) + ' host=' + cand.host + ' size=0x' + cand.imgSz.toString(16) + ' match=' + ok);
        }
        if (ok) {
            matched.push(cand);
        }
    }

    if (matched.length === 0) {
        throw new Error('Failed to locate main NSO in guest DRAM. Is the game booted?');
    }

    let narrowed = matched;
    if (matched.length > 1) {
        const enriched = matched.map((cand) => ({
            ...cand,
            modulePath: getNsoModulePath(cand.host, maxSampleOffset),
        }));
        const nonSystem = enriched.filter((c) => !isKnownNonMainModulePath(c.modulePath));
        if (nonSystem.length > 0) {
            narrowed = nonSystem;
        } else {
            narrowed = enriched;
        }
        if (isDebug()) {
            for (const c of enriched) {
                console.log(
                    'NSO disambiguation: dram=0x' + c.dramOff.toString(16) +
                    ' size=0x' + c.imgSz.toString(16) +
                    ' path=' + JSON.stringify(c.modulePath)
                );
            }
        }
    }

    if (narrowed.length === 1) {
        mainDramHost = narrowed[0].host;
        mainDramOffset = narrowed[0].dramOff;
        pendingMainCandidates = [];
        return { host: mainDramHost, dramOffset: mainDramOffset };
    }

    // Multiple non-system candidates (e.g. main + subsdk0) matched low offsets:
    // defer exact selection to resolveMainGuestBaseFromL1() once TTBR0_EL1 is known.
    pendingMainCandidates = narrowed;
    return { host: null, dramOffset: null };
}

/**
 * Check whether a 4KB-aligned host page begins with a Switch NSO `.rodata` `ModulePath` header
 * (`{ u32 zero; u32 len; char ascii[len]; }`).
 * @param {NativePointer} pageHost Host pointer to a 4KB-aligned page inside an NSO
 * @returns {boolean}
 */
function isModulePathPage(pageHost) {
    return readModulePathAtPage(pageHost) !== null;
}

/**
 * Parse `.dynamic` (`Elf64_Dyn`) entries referenced by `MOD0` to extract `.plt` size
 * (`DT_PLTRELSZ`) and a conservative `.rodata` upper bound (`roStartMin`).
 * @param {NativePointer} mainHost Host pointer to the start of the `main` NSO
 * @param {number} modOff Byte offset of `MOD0` from `mainHost`
 * @param {number} dynOff Signed `MOD0.dynamic_offset`
 * @param {number} ehStart Signed `MOD0.eh_frame_hdr_start`
 * @returns {{ pltSize: number, roStartMin: number }}
 */
function parseDynamicInfo(mainHost, modOff, dynOff, ehStart) {
    const roCandidates = [];
    if (ehStart > 0) {
        roCandidates.push(modOff + ehStart);
    }
    if (dynOff > 0) {
        roCandidates.push(modOff + dynOff);
    }
    let pltRelSz = 0;

    if (dynOff > 0) {
        try {
            const dyn = mainHost.add(modOff + dynOff);
            for (let i = 0; i < 128; i++) {
                const tag = dyn.add(i * 16).readU64().toNumber();
                const val = dyn.add(i * 16 + 8).readU64().toNumber();
                if (tag === 0) { // DT_NULL
                    break;
                }
                if (tag === 2) { // DT_PLTRELSZ
                    pltRelSz = val;
                } else if ((tag === 4 || tag === 5 || tag === 6 || tag === 7 || tag === 23) && val > 0) {
                    // DT_HASH, DT_STRTAB, DT_SYMTAB, DT_RELA, DT_JMPREL
                    roCandidates.push(val);
                }
            }
        } catch (_) {
            // Fall back to MOD0-only bounds
        }
    }

    const pltSize = pltRelSz > 0 ? 32 + Math.floor(pltRelSz / 24) * 16 : 0;
    const roStartMin = roCandidates.length > 0 ? Math.min(...roCandidates) : 0;
    return { pltSize, roStartMin };
}

/**
 * Parse the DWARF `.eh_frame_hdr` binary-search table (version 1, `DW_EH_PE_datarel | sdata4`)
 * to obtain the end offset of the final unwindable `.text` function.
 * @param {NativePointer} mainHost Host pointer to the start of the `main` NSO
 * @param {number} modOff Byte offset of `MOD0` from `mainHost`
 * @param {number} ehStart Signed `MOD0.eh_frame_hdr_start`
 * @param {number} ehEnd Signed `MOD0.eh_frame_hdr_end`
 * @returns {number} End offset of the last FDE function from `mainHost`, or 0 if unavailable
 */
function parseEhFrameLastCodeEnd(mainHost, modOff, ehStart, ehEnd) {
    if (ehStart <= 0 || ehEnd <= ehStart) {
        return 0;
    }
    try {
        const ehStartRel = modOff + ehStart;
        const hdr = mainHost.add(ehStartRel);
        const ver = hdr.readU8();
        const tblEnc = hdr.add(3).readU8();
        const fdeCount = hdr.add(8).readS32();
        if (ver !== 1 || tblEnc !== 0x3b || fdeCount <= 0 || fdeCount >= 0x1000000) {
            return 0;
        }
        const lastIdx = fdeCount - 1;
        const lastInitRel = ehStartRel + hdr.add(12 + lastIdx * 8).readS32();
        const lastFdeRel = ehStartRel + hdr.add(12 + lastIdx * 8 + 4).readS32();
        if (lastInitRel <= 0 || lastFdeRel <= 0) {
            return 0;
        }
        const pcRange = mainHost.add(lastFdeRel + 12).readU32();
        const lastFnEnd = lastInitRel + pcRange;
        if (pcRange === 0 || lastFnEnd <= lastInitRel || lastFnEnd > ehStartRel) {
            return 0;
        }
        return lastFnEnd;
    } catch (_) {
        return 0;
    }
}

/**
 * Locate the trailing zero-padded alignment slack on the last executable `.text` page of `main`
 * (Tier-2 trampoline fallback when page-0 header padding is exhausted).
 * @param {NativePointer} mainHost Host pointer to the start of the `main` NSO
 * @param {number} maxTargetRel Highest requested relative hook offset in `.text`
 * @returns {{ host: NativePointer, lastTextPageOff: number, minSafeOff: number, hasExactCodeEnd: boolean }|null}
 */
function findTextTailBounds(mainHost, maxTargetRel) {
    if (cachedTextTailBounds !== null && cachedTextTailBounds.host.equals(mainHost)) {
        return cachedTextTailBounds;
    }

    try {
        const modOff = mainHost.add(4).readU32();
        if (modOff < 8 || modOff > 0x100 || (modOff & 3) !== 0) {
            return null;
        }
        const mod = mainHost.add(modOff);
        if (mod.readU32() !== MOD0_MAGIC) {
            return null;
        }
        const dynOff = mod.add(4).readS32();
        const bssStart = modOff + mod.add(8).readS32();
        const ehStart = mod.add(16).readS32();
        const ehEnd = mod.add(20).readS32();

        const { pltSize, roStartMin } = parseDynamicInfo(mainHost, modOff, dynOff, ehStart);
        const lastFnEnd = parseEhFrameLastCodeEnd(mainHost, modOff, ehStart, ehEnd);
        const roMinPage = roStartMin > 0 ? ((roStartMin & ~0xfff) >>> 0) : ((bssStart & ~0xfff) >>> 0);

        let rodataPageOff = 0;

        // 1. Fast exact path: check expected page immediately after lastFnEnd + pltSize
        if (lastFnEnd > 0) {
            const expectedRoPage = (((lastFnEnd + pltSize + 0xfff) & ~0xfff) >>> 0);
            for (let delta = 0; delta <= 0x2000; delta += 0x1000) {
                const candPage = expectedRoPage + delta;
                if (candPage >= bssStart) {
                    break;
                }
                if (isModulePathPage(mainHost.add(candPage))) {
                    rodataPageOff = candPage;
                    break;
                }
            }
        }

        // 2. Forward scan fallback when .eh_frame_hdr is absent/non-v1
        if (rodataPageOff === 0 && roMinPage >= 0x2000) {
            const scanStart = Math.max(0x2000, (((maxTargetRel + 0x1000) & ~0xfff) >>> 0));
            for (let pOff = scanStart; pOff <= roMinPage; pOff += 0x1000) {
                if (isModulePathPage(mainHost.add(pOff))) {
                    rodataPageOff = pOff;
                    break;
                }
            }
        }

        // 3. Stripped-ModulePath fallback when .eh_frame_hdr is valid and there is no .plt
        if (rodataPageOff === 0 && lastFnEnd > 0 && pltSize === 0) {
            const lastPage = (lastFnEnd & ~0xfff) >>> 0;
            const alignedEnd = ((lastFnEnd + 3) & ~3) >>> 0;
            let allTailZero = alignedEnd < lastPage + 0x1000;
            for (let o = alignedEnd; allTailZero && o < lastPage + 0x1000; o += 4) {
                if (mainHost.add(o).readU32() !== 0) {
                    allTailZero = false;
                }
            }
            if (allTailZero) {
                rodataPageOff = lastPage + 0x1000;
            }
        }

        if (rodataPageOff < 0x2000 || rodataPageOff > bssStart) {
            return null;
        }

        const lastTextPageOff = rodataPageOff - 0x1000;
        const estCodeEnd = lastFnEnd > 0 ? lastFnEnd + pltSize : 0;
        const hasExactCodeEnd = estCodeEnd >= lastTextPageOff && estCodeEnd < rodataPageOff;
        const minSafeOff = hasExactCodeEnd
            ? (((estCodeEnd + TEXT_TAIL_GUARD_BYTES + 7) & ~7) >>> 0)
            : lastTextPageOff + TEXT_TAIL_GUARD_BYTES;

        if (minSafeOff + 8 > rodataPageOff) {
            return null;
        }

        cachedTextTailBounds = {
            host: mainHost,
            lastTextPageOff,
            minSafeOff,
            hasExactCodeEnd,
        };
        if (isDebug()) {
            console.log(
                'AppleHv Tier-2 trampoline arena: lastTextPage=+0x' + lastTextPageOff.toString(16) +
                ' minSafeOff=+0x' + minSafeOff.toString(16) +
                ' exactCodeEnd=' + hasExactCodeEnd +
                ' maxSlots=' + Math.floor((rodataPageOff - minSafeOff) / 8)
            );
        }
        return cachedTextTailBounds;
    } catch (_) {
        return null;
    }
}

/**
 * Reserve or reuse 8-byte executable trampoline slots.
 * Tier 1 scans verified unused header padding in NSO page 0 (`modOff + 0x1c`, skipping an
 * optional `LNY0`/`LNY1` record) bottom-up. If page 0 does not have enough slots, Tier 2
 * falls back to trailing `0x00000000` alignment slack at the end of the last `.text` page,
 * scanning top-down with a 16-byte safety guard gap above the last code word.
 * Reusing exact matching trampolines lets detach + re-attach work in the same session
 * without clearing active trampolines or touching literal pools.
 * @param {NativePointer} mainHost Host pointer to the start of the `main` NSO in guest DRAM
 * @param {number[]} targetRels Relative offsets from the `main` NSO base that need trampoline slots
 */
function ensureTrampolineArena(mainHost, targetRels) {
    if (cachedPadBounds === null || !cachedPadBounds.host.equals(mainHost)) {
        const w0 = mainHost.readU32();
        const modOff = mainHost.add(4).readU32();
        const isForwardB = ((w0 & 0xfe000000) >>> 0) === 0x14000000;
        const isEmptyOrNopW0 = w0 === 0 || w0 === INSN_NOP;
        const hasMod0 =
            modOff >= 8 &&
            modOff <= 0x100 &&
            (modOff & 3) === 0 &&
            mainHost.add(modOff).readU32() === MOD0_MAGIC;
        if ((!isForwardB && !isEmptyOrNopW0) || !hasMod0) {
            throw new Error(
                'Cannot verify unused NSO header padding in page 0 (w0=0x' +
                w0.toString(16) + ', modOff=0x' + modOff.toString(16) + ')'
            );
        }
        let padStart = modOff + 0x1c;
        const padLimit = isForwardB ? Math.min(0x1000, (w0 & 0x03ffffff) * 4) : 0x1000;
        if (padStart + 8 <= padLimit) {
            const extMagic = mainHost.add(padStart).readU32();
            if (extMagic === LNY0_MAGIC || extMagic === LNY1_MAGIC) {
                padStart += 8;
            }
        }
        cachedPadBounds = {
            host: mainHost,
            padStart,
            padLimit,
        };
    }

    const { padStart, padLimit } = cachedPadBounds;
    const dummyBase = uint64('0x100000000');

    // Pre-read original instruction per target offset so matchAt avoids repeated memory reads.
    const remainingRels = new Set();
    const origInsnByRel = new Map();
    for (const rel of targetRels) {
        if (reusedTramps.has(rel)) {
            continue;
        }
        remainingRels.add(rel);
        if (!origInsnByRel.has(rel)) {
            origInsnByRel.set(rel, mainHost.add(rel).readU32());
        }
    }

    const occupiedTramps = new Set();
    for (const e of patchedHooks.values()) {
        occupiedTramps.add(e.trampHost.toString());
    }
    for (const s of reusedTramps.values()) {
        occupiedTramps.add(s.toString());
    }

    const isSlotReserved = (addr) => {
        for (const s of trampSlots) {
            if (addr.compare(s.add(8)) < 0 && addr.add(8).compare(s) > 0) {
                return true;
            }
        }
        for (const s of reusedTramps.values()) {
            if (addr.compare(s.add(8)) < 0 && addr.add(8).compare(s) > 0) {
                return true;
            }
        }
        for (const e of patchedHooks.values()) {
            if (addr.compare(e.trampHost.add(8)) < 0 && addr.add(8).compare(e.trampHost) > 0) {
                return true;
            }
        }
        return false;
    };

    const matchAt = (off, cand) => {
        const wA = cand.readU32();
        const wB = cand.add(4).readU32();
        const fakeTrampVa = dummyBase.add(off);
        for (const rel of remainingRels) {
            const origInsn = origInsnByRel.get(rel);
            const fakeGuestVa = dummyBase.add(rel);
            try {
                const rInsn = relocateTrampolineInsn(origInsn, fakeGuestVa, fakeTrampVa);
                const bBack = encodeBranch(fakeTrampVa.add(4), fakeGuestVa.add(4));
                if (wA === rInsn && wB === bBack) {
                    return rel;
                }
            } catch (_) {
                // Unrelocatable instruction cannot match a trampoline
            }
        }
        return null;
    };

    // Tier 1: Walk contiguous padding/existing-trampoline region in page 0 from padStart,
    // stopping as soon as we hit an unrecognized non-zero word (the start of `.text`).
    let off = padStart;
    while (off + 8 <= padLimit) {
        const cand = mainHost.add(off);
        if (occupiedTramps.has(cand.toString())) {
            off += 8;
            continue;
        }
        const w0Cand = cand.readU32();
        const w1Cand = cand.add(4).readU32();
        if (w0Cand === 0 && w1Cand === 0) {
            if (!isSlotReserved(cand) && trampSlots.length < remainingRels.size) {
                trampSlots.push(cand);
            }
            off += 8;
            continue;
        }
        const matchedRel = matchAt(off, cand);
        if (matchedRel !== null) {
            reusedTramps.set(matchedRel, cand);
            occupiedTramps.add(cand.toString());
            remainingRels.delete(matchedRel);
            off += 8;
            continue;
        }
        break;
    }

    if (trampSlots.length >= remainingRels.size) {
        return;
    }

    // Tier 2: Fall back to trailing 0x00000000 alignment slack at the end of the last `.text` page,
    // scanning top-down from +0xff8 to minSafeOff so trampolines stay cleanly separated from code.
    const maxTargetRel = targetRels.length > 0 ? Math.max(...targetRels) : 0;
    const tail = findTextTailBounds(mainHost, maxTargetRel);
    let tier2Info = 'unavailable';

    if (tail !== null) {
        const { lastTextPageOff, minSafeOff, hasExactCodeEnd } = tail;
        const pageEndOff = lastTextPageOff + 0x1000;
        const isBranchIntoText = (branchOff, insn) => {
            if (((insn & 0xfc000000) >>> 0) !== 0x14000000) {
                return false;
            }
            const raw = insn & 0x03ffffff;
            const simm26 = (raw & 0x02000000) ? (raw - 0x04000000) : raw;
            const targetOff = branchOff + simm26 * 4;
            return targetOff >= 0x30 && targetOff < pageEndOff;
        };

        const tier2ZeroSlots = [];
        const guardSlots = hasExactCodeEnd ? 0 : Math.ceil(TEXT_TAIL_GUARD_BYTES / 8);
        let tOff = pageEndOff - 8;
        while (tOff >= minSafeOff) {
            const needed = Math.max(0, remainingRels.size - trampSlots.length);
            if (remainingRels.size === 0 || (tier2ZeroSlots.length >= needed + guardSlots && tier2ZeroSlots.length > 0)) {
                break;
            }
            const cand = mainHost.add(tOff);
            if (occupiedTramps.has(cand.toString())) {
                tOff -= 8;
                continue;
            }
            const w0Cand = cand.readU32();
            const w1Cand = cand.add(4).readU32();
            if (w0Cand === 0 && w1Cand === 0) {
                if (!isSlotReserved(cand)) {
                    tier2ZeroSlots.push(cand);
                }
                tOff -= 8;
                continue;
            }
            const matchedRel = matchAt(tOff, cand);
            if (matchedRel !== null) {
                reusedTramps.set(matchedRel, cand);
                occupiedTramps.add(cand.toString());
                remainingRels.delete(matchedRel);
                tOff -= 8;
                continue;
            }
            if (hasExactCodeEnd || (tier2ZeroSlots.length === 0 && isBranchIntoText(tOff + 4, w1Cand))) {
                // Skip trampoline left behind by a prior session/script
                tOff -= 8;
                continue;
            }
            break;
        }

        const usableCount = Math.max(0, tier2ZeroSlots.length - guardSlots);
        for (let i = 0; i < usableCount && trampSlots.length < remainingRels.size; i++) {
            trampSlots.push(tier2ZeroSlots[i]);
        }
        tier2Info = '[0x' + minSafeOff.toString(16) + ', 0x' + pageEndOff.toString(16) + '), usable=' + usableCount;
    }

    if (trampSlots.length < remainingRels.size) {
        throw new Error(
            'Failed to reserve ' + remainingRels.size + ' 8-byte trampoline slot(s) ' +
            '(page-0 [0x' + padStart.toString(16) + ', 0x' + off.toString(16) + '), ' +
            'tier-2 ' + tier2Info + ')'
        );
    }
}

/**
 * Walk `ttbr0Host` (L1 -> L2 -> L3) to resolve `mainGuestBase` from `mainDramOffset` if not yet known.
 * When `mainDramOffset` was deferred due to multiple matching NSO candidates (`pendingMainCandidates`),
 * resolves every candidate's guest VA in one pass and selects `main` deterministically by lowest
 * guest VA (Switch `nn::ldr` ABI loads `main` immediately after `rtld`, before `subsdk*` and `sdk`).
 */
function resolveMainGuestBaseFromL1() {
    if (mainGuestBase !== null || ttbr0Host === null) {
        return;
    }
    const targets = mainDramOffset !== null
        ? [{ host: mainDramHost, dramOff: mainDramOffset, imgSz: 0, modulePath: null }]
        : pendingMainCandidates;
    if (targets.length === 0) {
        return;
    }

    const resolved = [];
    const remaining = new Map();
    for (const t of targets) {
        remaining.set(t.dramOff.toString(16), t);
    }

    const recordHit = (cand, va) => {
        resolved.push({ ...cand, guestVa: va });
        remaining.delete(cand.dramOff.toString(16));
    };

    outer:
    for (let i1 = 0; i1 < 512 && remaining.size > 0; i1++) {
        const l1e = ttbr0Host.add(i1 * 8).readU64();
        const l1Type = l1e.and(3).toNumber();
        if (l1Type === 1) {
            const blockPa = l1e.and(PA_L1_BLOCK_MASK);
            const blockEnd = blockPa.add(0x40000000);
            for (const cand of Array.from(remaining.values())) {
                if (cand.dramOff.compare(blockPa) >= 0 && cand.dramOff.compare(blockEnd) < 0) {
                    recordHit(cand, uint64(i1).shl(30).or(cand.dramOff.sub(blockPa)));
                }
            }
            continue;
        }
        if (l1Type !== 3) {
            continue;
        }
        const l2Host = ipaToHost.get('0x' + l1e.and(PA_MASK).toString(16));
        if (l2Host === undefined) {
            continue;
        }
        for (let i2 = 0; i2 < 512 && remaining.size > 0; i2++) {
            const l2e = l2Host.add(i2 * 8).readU64();
            const l2Type = l2e.and(3).toNumber();
            if (l2Type === 1) {
                const blockPa = l2e.and(PA_L2_BLOCK_MASK);
                const blockEnd = blockPa.add(0x200000);
                for (const cand of Array.from(remaining.values())) {
                    if (cand.dramOff.compare(blockPa) >= 0 && cand.dramOff.compare(blockEnd) < 0) {
                        recordHit(cand, uint64(i1).shl(30).or(uint64(i2).shl(21)).or(cand.dramOff.sub(blockPa)));
                    }
                }
                continue;
            }
            if (l2Type !== 3) {
                continue;
            }
            const l3Host = ipaToHost.get('0x' + l2e.and(PA_MASK).toString(16));
            if (l3Host === undefined) {
                continue;
            }
            for (let i3 = 0; i3 < 512; i3++) {
                const desc = l3Host.add(i3 * 8).readU64();
                if (desc.and(3).toNumber() !== 3) {
                    continue;
                }
                const pagePaKey = desc.and(PA_MASK).toString(16);
                const cand = remaining.get(pagePaKey);
                if (cand !== undefined) {
                    recordHit(cand, uint64(i1).shl(30).or(uint64(i2).shl(21)).or(uint64(i3).shl(12)));
                    if (remaining.size === 0) {
                        break outer;
                    }
                }
            }
        }
    }

    if (resolved.length === 0) {
        return;
    }

    if (mainDramOffset !== null) {
        mainGuestBase = resolved[0].guestVa;
        return;
    }

    resolved.sort((a, b) => a.guestVa.compare(b.guestVa));
    const chosen = resolved[0];
    mainDramHost = chosen.host;
    mainDramOffset = chosen.dramOff;
    mainGuestBase = chosen.guestVa;
    pendingMainCandidates = [];
    if (resolved.length > 1) {
        console.warn(
            'Multiple NSOs matched hook offsets; selected main NSO at guest=0x' +
            chosen.guestVa.toString(16) + ' (dram=0x' + chosen.dramOff.toString(16) +
            (chosen.modulePath ? ', path=' + chosen.modulePath : '') + ')'
        );
    }
}

/**
 * Ryubing/CoreCLR path: locate the contiguous 32-byte `HvAddressSpace` mapping table
 * whose entry 0 is `(host=guestMemBase, ipa=0, size=guestMemSize)`, then populate `ipaToHost`.
 * @returns {boolean} True if the flat mapping table was located and `ipaToHost` was refreshed
 */
function tryRefreshFromFlatMappings() {
    // 1. Check flat 32-byte HvAddressSpace table (host, ipa, size, perms):
    //    Scan 4MB unbacked GC segments for [guestMemBase (u64), 0 (u64)] so adjacent
    //    host VM regions merged into guestMemSize don't break the lookup.
    const isFlatEntry0 = (p) => {
        try {
            if (p === null || !p.readPointer().equals(guestMemBase) || !p.add(0x08).readU64().equals(0)) {
                return false;
            }
            const dramSz = p.add(0x10).readU64();
            return dramSz.compare(0x80000000) >= 0 && dramSz.compare(uint64(guestMemSize)) <= 0;
        } catch (_) {
            return false;
        }
    };

    if (!isFlatEntry0(flatMappingBase)) {
        flatMappingBase = null;
        const pat = guestMemBase.toMatchPattern() + ' 00 00 00 00 00 00 00 00';
        const anonRanges = Process.enumerateRanges('rw-').filter((r) => !r.file && r.size < 0x40000000);
        const fastRanges = anonRanges.filter((r) => r.size === 0x400000);
        const fallbackRanges = anonRanges.filter((r) => r.size !== 0x400000);

        for (const rangeList of [fastRanges, fallbackRanges]) {
            for (const r of rangeList) {
                try {
                    for (const h of Memory.scanSync(r.base, r.size, pat)) {
                        if (isFlatEntry0(h.address)) {
                            flatMappingBase = h.address;
                            break;
                        }
                    }
                    if (flatMappingBase !== null) {
                        break;
                    }
                } catch (_) {}
            }
            if (flatMappingBase !== null) {
                break;
            }
        }
    }

    if (flatMappingBase === null) {
        return false;
    }

    const actualDramSize = flatMappingBase.add(0x10).readU64();
    if (actualDramSize.toNumber() !== guestMemSize) {
        guestMemSize = actualDramSize.toNumber();
    }

    ipaToHost.clear();
    let expectedIpa = actualDramSize;
    for (let idx = 1; idx < 65536; idx++) {
        const entry = flatMappingBase.add(idx * 0x20);
        let h, ipa, sz;
        try {
            h = entry.readPointer();
            ipa = entry.add(0x08).readU64();
            sz = entry.add(0x10).readU64();
        } catch (_) {
            break;
        }
        if (h.isNull() || !ipa.equals(expectedIpa) || sz.compare(0x1000) < 0 || sz.compare(0x10000000) > 0) {
            break;
        }
        const szNum = sz.toNumber();
        for (let off = 0; off < szNum; off += 0x1000) {
            ipaToHost.set('0x' + ipa.add(off).toString(16), h.add(off));
        }
        expectedIpa = ipa.add(sz);
    }

    ttbr0Host = ipaToHost.get('0x' + ttbr0Ipa.toString(16)) ?? null;
    if (ttbr0Host === null) {
        throw new Error('Flat HvAddressSpace table missing TTBR0_EL1 IPA 0x' + ttbr0Ipa.toString(16));
    }
    resolveMainGuestBaseFromL1();
    return true;
}

/**
 * Find the pinned host page for `TTBR0_EL1` and locate the managed `HvPageTable` root
 * (or Ryubing flat `HvAddressSpace` table) to cache `(ipa -> hostPtr)` translations.
 * @returns {boolean} True if `ipaToHost` was refreshed from the active guest page tables
 */
function refreshIpaToHostFromRoot() {
    if (ttbr0Ipa === null) {
        return false;
    }

    if (!isNativeAotRyu && tryRefreshFromFlatMappings()) {
        return true;
    }

    const isValidRootPt = (pt) => {
        if (pt === null) {
            return false;
        }
        try {
            if (!pt.add(0x28).readU64().equals(0) || pt.add(0x30).readU32() !== 0x1000) {
                return false;
            }
            const ch = pt.add(0x08).readPointer();
            if (ch.isNull() || ch.add(8).readU32() !== 512) {
                return false;
            }
            const ab = pt.add(0x20).readPointer();
            if (ab.isNull() || !ab.add(0x28).readU64().equals(ttbr0Ipa)) {
                return false;
            }
            const mb = ab.add(0x08).readPointer();
            return !mb.isNull() && !mb.add(0x10).readPointer().isNull();
        } catch (_) {
            return false;
        }
    };

    let rootPt = isValidRootPt(cachedRootPt) ? cachedRootPt : null;
    if (rootPt === null) {
        cachedRootPt = null;
        const ranges = Process.enumerateRanges('rw-').filter(
            (r) => r.base.compare(guestMemBase) < 0 || r.base.compare(guestMemBase.add(guestMemSize)) >= 0
        );
        const heapRanges = ranges.filter((r) => r.size < 0x40000000);

        // 1. Collect candidate pinned 16KB..1MB host blocks containing the L1 table.
        //    Try cached ttbr0Host first, then scan remaining candidates so a false positive
        //    never permanently blocks discovery.
        const candidates = [];
        if (ttbr0Host !== null && ttbr0RangeSize > 0) {
            candidates.push({ host: ttbr0Host, rangeSize: ttbr0RangeSize });
        }
        const nextIpa = ttbr0Ipa.add(0x1000).or(3);
        const maxIpa = ttbr0Ipa.add(0x40000);
        for (const r of ranges) {
            if (r.size < 0x4000 || r.size > 0x100000) {
                continue;
            }
            for (let off = 0; off < r.size; off += 0x1000) {
                const p = r.base.add(off);
                if (ttbr0Host !== null && p.equals(ttbr0Host)) {
                    continue;
                }
                let e0, e1;
                try {
                    e0 = p.readU64();
                    e1 = p.add(8).readU64();
                } catch (_) {
                    continue;
                }
                if (
                    e0.equals(nextIpa) ||
                    (e0.and(0xfff).toNumber() === 3 && e0.compare(ttbr0Ipa) >= 0 && e0.compare(maxIpa) < 0 && e1.equals(0))
                ) {
                    candidates.push({ host: p, rangeSize: r.size });
                }
            }
        }

        if (candidates.length === 0) {
            ttbr0Host = null;
            ttbr0RangeSize = 0;
            throw new Error('Failed to locate TTBR0_EL1 L1 host block for IPA 0x' + ttbr0Ipa.toString(16));
        }

        // 2. Locate the managed HvPageTable root object referencing a candidate host page
        // MemoryBlock: +0x10 = Pointer, +0x18 = Size
        // AllocatorBlock: +0x08 = MemoryBlock, +0x28 = IpaBase
        // HvPageTable: +0x08 = children[], +0x20 = AllocatorBlock, +0x28 = Offset, +0x30 = Size (0x1000)
        outer:
        for (const cand of candidates) {
            const targetPattern = cand.host.toMatchPattern();
            for (const r of heapRanges) {
                try {
                    for (const h of Memory.scanSync(r.base, r.size, targetPattern)) {
                        const mb = h.address.sub(0x10);
                        let sz;
                        try {
                            sz = mb.add(0x18).readU64();
                        } catch (_) {
                            continue;
                        }
                        if (!sz.equals(cand.rangeSize)) {
                            continue;
                        }
                        const mbPat = mb.toMatchPattern();
                        for (const r2 of heapRanges) {
                            try {
                                for (const h2 of Memory.scanSync(r2.base, r2.size, mbPat)) {
                                    const ab = h2.address.sub(0x08);
                                    let abIpa;
                                    try {
                                        abIpa = ab.add(0x28).readU64();
                                    } catch (_) {
                                        continue;
                                    }
                                    if (!abIpa.equals(ttbr0Ipa)) {
                                        continue;
                                    }
                                    const abPat = ab.toMatchPattern();
                                    for (const r3 of heapRanges) {
                                        try {
                                            for (const h3 of Memory.scanSync(r3.base, r3.size, abPat)) {
                                                const pt = h3.address.sub(0x20);
                                                if (isValidRootPt(pt)) {
                                                    rootPt = pt;
                                                    ttbr0Host = cand.host;
                                                    ttbr0RangeSize = cand.rangeSize;
                                                    cachedRootPt = pt;
                                                    break outer;
                                                }
                                            }
                                        } catch (_) {}
                                    }
                                }
                            } catch (_) {}
                        }
                    }
                } catch (_) {}
            }
        }

        if (rootPt === null) {
            ttbr0Host = null;
            ttbr0RangeSize = 0;
            throw new Error('Failed to locate HvPageTable root object for TTBR0_EL1');
        }
    }

    const extractPtTable = (ptObj) => {
        const ab = ptObj.add(0x20).readPointer();
        const off = ptObj.add(0x28).readU64();
        const mb = ab.add(0x08).readPointer();
        const blockPtr = mb.add(0x10).readPointer();
        const blockIpa = ab.add(0x28).readU64();
        const ipa = blockIpa.add(off);
        const host = blockPtr.add(off);
        ipaToHost.set('0x' + ipa.toString(16), host);
        return { ipa, host };
    };

    ipaToHost.clear();
    extractPtTable(rootPt);
    const l1Children = rootPt.add(0x08).readPointer();
    for (let i1 = 0; i1 < 512; i1++) {
        const l2Obj = l1Children.add(0x10 + i1 * 8).readPointer();
        if (l2Obj.isNull()) {
            continue;
        }
        extractPtTable(l2Obj);
        const l2Children = l2Obj.add(0x08).readPointer();
        if (l2Children.isNull()) {
            continue;
        }
        for (let i2 = 0; i2 < 512; i2++) {
            const l3Obj = l2Children.add(0x10 + i2 * 8).readPointer();
            if (l3Obj.isNull()) {
                continue;
            }
            extractPtTable(l3Obj);
        }
    }

    ttbr0Host = ipaToHost.get('0x' + ttbr0Ipa.toString(16)) ?? ttbr0Host;
    resolveMainGuestBaseFromL1();
    return true;
}

/**
 * Translate a guest physical address (inside guest DRAM) to a host pointer.
 * @param {UInt64} pa
 * @returns {NativePointer}
 */
function guestPaToHost(pa) {
    if (pa.compare(uint64(guestMemSize)) >= 0) {
        return NULL;
    }
    return guestMemBase.add(pa);
}

/**
 * Look up a page table's host pointer by IPA, optionally refreshing the HvPageTable map once on miss.
 * @param {UInt64} tableIpa
 * @param {{ refreshed: boolean }|null} refreshState
 * @returns {NativePointer|undefined}
 */
function getPtHost(tableIpa, refreshState) {
    const key = '0x' + tableIpa.toString(16);
    let host = ipaToHost.get(key);
    if (host === undefined && refreshState !== null && !refreshState.refreshed) {
        refreshState.refreshed = true;
        try {
            refreshIpaToHostFromRoot();
        } catch (e) {
            if (isDebug()) {
                console.log('Page table refresh failed for IPA ' + key + ':', e);
            }
        }
        host = ipaToHost.get(key);
    }
    return host;
}

/**
 * Translate a 64-bit Switch guest virtual address via cached pinned TTBR0_EL1 tables,
 * supporting 4KB L3 pages as well as 2MB (L2) and 1GB (L1) block descriptors.
 * Note: Translates the starting page into host DRAM; direct host reads via `regs[n].value`
 * assume guest buffers do not span non-adjacent physical frames across a 4KB boundary
 * (same single-page pointer trade-off as `libYuzu.js` pagetable mode).
 * @param {number|UInt64|NativePointer} guestAddr
 * @returns {NativePointer}
 */
function guestVaToHost(guestAddr) {
    if (ttbr0Host === null) {
        return NULL;
    }
    const va = typeof guestAddr === 'number' ? uint64(guestAddr) : uint64(guestAddr.toString());
    if (va.compare(0x1000) < 0) {
        return NULL;
    }

    const refreshState = { refreshed: false };
    const i1 = va.shr(30).and(0x1ff).toNumber();
    const l1e = ttbr0Host.add(i1 * 8).readU64();
    const l1Type = l1e.and(3).toNumber();
    if (l1Type === 1) {
        return guestPaToHost(l1e.and(PA_L1_BLOCK_MASK).or(va.and(0x3fffffff)));
    }
    if (l1Type !== 3) {
        return NULL;
    }
    const l2Host = getPtHost(l1e.and(PA_MASK), refreshState);
    if (l2Host === undefined) {
        return NULL;
    }

    const i2 = va.shr(21).and(0x1ff).toNumber();
    const l2e = l2Host.add(i2 * 8).readU64();
    const l2Type = l2e.and(3).toNumber();
    if (l2Type === 1) {
        return guestPaToHost(l2e.and(PA_L2_BLOCK_MASK).or(va.and(0x1fffff)));
    }
    if (l2Type !== 3) {
        return NULL;
    }
    const l3Host = getPtHost(l2e.and(PA_MASK), refreshState);
    if (l3Host === undefined) {
        return NULL;
    }

    const i3 = va.shr(12).and(0x1ff).toNumber();
    const l3e = l3Host.add(i3 * 8).readU64();
    if (l3e.and(3).toNumber() !== 3) {
        return NULL;
    }
    return guestPaToHost(l3e.and(PA_MASK).or(va.and(0xfff)));
}

/**
 * Encode an ARM64 unconditional branch `B target`.
 * @param {UInt64} fromVa
 * @param {UInt64} toVa
 * @returns {number}
 */
function encodeBranch(fromVa, toVa) {
    const signedDiff = int64(toVa.toString()).sub(int64(fromVa.toString())).toNumber();
    if (signedDiff < -0x08000000 || signedDiff >= 0x08000000 || (signedDiff & 3) !== 0) {
        throw new Error('Trampoline out of +/-128MB branch range: diff=' + signedDiff);
    }
    const imm26 = (signedDiff >> 2) & 0x03ffffff;
    return (0x14000000 | imm26) >>> 0;
}

/**
 * Build a readable page-table translation breakdown for a guest VA (used on handler errors).
 * @param {UInt64} va
 * @returns {string}
 */
function explainGuestVa(va) {
    if (ttbr0Host === null) {
        return 'ttbr0Host=null';
    }
    if (va.compare(0x1000) < 0) {
        return 'null/low(<0x1000)';
    }
    const i1 = va.shr(30).and(0x1ff).toNumber();
    const i2 = va.shr(21).and(0x1ff).toNumber();
    const i3 = va.shr(12).and(0x1ff).toNumber();
    const l1e = ttbr0Host.add(i1 * 8).readU64();
    const l1Type = l1e.and(3).toNumber();
    if (l1Type === 1) {
        return `ok_1g(pa=0x${l1e.and(PA_L1_BLOCK_MASK).or(va.and(0x3fffffff)).toString(16)})`;
    }
    if (l1Type !== 3) {
        return `l1[${i1}]=0x${l1e.toString(16)}`;
    }
    const l2Host = getPtHost(l1e.and(PA_MASK), null);
    if (l2Host === undefined) {
        return `l1[${i1}]=0x${l1e.toString(16)} l2Host=missing`;
    }
    const l2e = l2Host.add(i2 * 8).readU64();
    const l2Type = l2e.and(3).toNumber();
    if (l2Type === 1) {
        return `ok_2m(pa=0x${l2e.and(PA_L2_BLOCK_MASK).or(va.and(0x1fffff)).toString(16)})`;
    }
    if (l2Type !== 3) {
        return `l2[${i2}]=0x${l2e.toString(16)}`;
    }
    const l3Host = getPtHost(l2e.and(PA_MASK), null);
    if (l3Host === undefined) {
        return `l2[${i2}]=0x${l2e.toString(16)} l3Host=missing`;
    }
    const l3e = l3Host.add(i3 * 8).readU64();
    if (l3e.and(3).toNumber() !== 3) {
        return `l3[${i3}]=0x${l3e.toString(16)}`;
    }
    return `ok(pa=0x${l3e.and(PA_MASK).toString(16)})`;
}

/**
 * Read guest registers `X0..X30` and `SP_EL0` from `vcpu`, populate `thiz.context` and
 * `thiz.returnAddress`, and return a `libYuzu.js`-compatible register array (`regs[0..32]`).
 * @param {UInt64} vcpu AppleHv vCPU handle
 * @param {UInt64} guestPc Guest virtual address of the hooked instruction
 * @param {{ context: Record<string, any>, returnAddress?: number }} thiz Invocation `this` object
 * @returns {Array<{ _vm: number, _rawVm: UInt64, value: NativePointer, vm: number, save: () => any }>}
 */
function buildGuestRegs(vcpu, guestPc, thiz) {
    const regs = new Array(33);
    const makeReg = (idx, initU64, isSysSp) => ({
        _vm: initU64.toNumber(),
        _rawVm: initU64,
        get value() {
            return guestVaToHost(this._rawVm);
        },
        set vm(val) {
            const u = typeof val === 'number' ? uint64(val) : uint64(val.toString());
            this._rawVm = u;
            this._vm = u.toNumber();
        },
        get vm() {
            return this._vm;
        },
        save() {
            const u = this._vm !== this._rawVm.toNumber() ? uint64(this._vm) : this._rawVm;
            this._rawVm = u;
            if (isSysSp) {
                hv_vcpu_set_sys_reg(vcpu, HV_SYS_REG_SP_EL0, u);
            } else if (idx < 31) {
                hv_vcpu_set_reg(vcpu, idx, u);
            }
            return this;
        },
    });

    for (let i = 0; i < 31; i++) {
        hv_vcpu_get_reg(vcpu, i, regBuf);
        regs[i] = makeReg(i, regBuf.readU64(), false);
    }
    hv_vcpu_get_sys_reg(vcpu, HV_SYS_REG_SP_EL0, regBuf);
    regs[31] = makeReg(31, regBuf.readU64(), true);
    regs[32] = makeReg(32, guestPc, false);

    thiz.returnAddress = regs[30]._vm;
    thiz.context.pc = regs[32]._vm;
    thiz.context.lr = regs[30];
    thiz.context.fp = regs[29];
    thiz.context.sp = regs[31];

    return regs;
}

/**
 * Relocate an ARM64 prologue instruction so it behaves identically when executed from
 * `trampGuestVa` instead of `guestVa`, or throw before patching if it is unrelocatable.
 * @param {number} insn
 * @param {UInt64} guestVa
 * @param {UInt64} trampGuestVa
 * @returns {number}
 */
function relocateTrampolineInsn(insn, guestVa, trampGuestVa) {
    const signExtend = (val, bits) => {
        const signBit = 1 << (bits - 1);
        return (val & signBit) ? (val - (1 << bits)) : val;
    };

    // Reject link branches (BL / BLR) because executing them from the trampoline
    // would write trampGuestVa+4 into X30 instead of guestVa+4.
    if (
        ((insn & 0xfc000000) >>> 0) === 0x94000000 || // BL imm26
        ((insn & 0xfffffc1f) >>> 0) === 0xd63f0000    // BLR Xn
    ) {
        throw new Error(
            'Unsupported link branch instruction 0x' +
            insn.toString(16).padStart(8, '0') + ' at 0x' + guestVa.toString(16)
        );
    }

    // Unconditional B imm26 (+/-128MB)
    if (((insn & 0xfc000000) >>> 0) === 0x14000000) {
        const simm26 = signExtend(insn & 0x03ffffff, 26);
        const targetVa = int64(guestVa.toString()).add(int64(simm26).shl(2));
        return encodeBranch(trampGuestVa, uint64(targetVa.toString()));
    }

    // ADR (+/-1MB) or ADRP (+/-4GB)
    const op24 = (insn & 0x9f000000) >>> 0;
    if (op24 === 0x10000000 || op24 === 0x90000000) {
        const isAdrp = op24 === 0x90000000;
        const rd = insn & 0x1f;
        const immlo = (insn >>> 29) & 0x3;
        const immhi = (insn >>> 5) & 0x7ffff;
        const simm21 = signExtend((immhi << 2) | immlo, 21);

        let delta;
        if (isAdrp) {
            const pageMask = uint64('0xfffffffffffff000');
            const origPage = int64(guestVa.and(pageMask).toString());
            const targetPage = origPage.add(int64(simm21).shl(12));
            const trampPage = int64(trampGuestVa.and(pageMask).toString());
            delta = targetPage.sub(trampPage).shr(12).toNumber();
        } else {
            const targetVa = int64(guestVa.toString()).add(simm21);
            delta = targetVa.sub(int64(trampGuestVa.toString())).toNumber();
        }

        if (delta < -0x100000 || delta >= 0x100000) {
            throw new Error(
                (isAdrp ? 'ADRP' : 'ADR') + ' at 0x' + guestVa.toString(16) +
                ' out of trampoline relocation range (delta=' + delta + ')'
            );
        }
        const u21 = delta & 0x1fffff;
        return (op24 | ((u21 & 3) << 29) | (((u21 >>> 2) & 0x7ffff) << 5) | rd) >>> 0;
    }

    // Reject other PC-relative encodings before modifying guest memory
    if (
        ((insn & 0x3b000000) >>> 0) === 0x18000000 || // LDR / LDRSW / PRFM literal
        ((insn & 0x7e000000) >>> 0) === 0x34000000 || // CBZ / CBNZ
        ((insn & 0x7e000000) >>> 0) === 0x36000000 || // TBZ / TBNZ
        ((insn & 0xff000010) >>> 0) === 0x54000000    // B.cond
    ) {
        throw new Error(
            'Unsupported PC-relative prologue instruction 0x' +
            insn.toString(16).padStart(8, '0') + ' at 0x' + guestVa.toString(16)
        );
    }

    return insn;
}

/**
 * Patch a single guest instruction at `mainGuestBase + rel` with `SVC #0x4147`, installing
 * its relocated instruction and return branch into a reserved trampoline slot (page 0 or `.text` tail).
 * @param {number} rel 4-byte-aligned offset from the `main` NSO base
 * @param {Function} op Hook callback invoked with `(regs)` when the guest executes this address
 */
function installGuestHook(rel, op) {
    const guestVa = mainGuestBase.add(rel);
    const key = guestVa.toString(10);
    if (patchedHooks.has(key)) {
        patchedHooks.get(key).op = op;
        return;
    }

    const tableIdx = nativeHookCount.readU32();
    if (tableIdx >= MAX_HOOKS) {
        throw new Error('Maximum AppleHv hook count (' + MAX_HOOKS + ') exceeded');
    }

    const hostAddr = mainDramHost.add(rel);
    const origInsn = hostAddr.readU32();
    if (origInsn === SVC_HOOK_INSN) {
        throw new Error('Guest instruction at 0x' + guestVa.toString(16) + ' is already patched');
    }

    const reusedHost = reusedTramps.get(rel);
    let trampHost;
    let trampRel;
    let trampGuestVa;
    let relocatedInsn;
    let branchBack;

    if (reusedHost !== undefined) {
        trampHost = reusedHost;
        trampRel = uint64(trampHost.sub(mainDramHost).toString());
        trampGuestVa = mainGuestBase.add(trampRel);
        relocatedInsn = relocateTrampolineInsn(origInsn, guestVa, trampGuestVa);
        branchBack = encodeBranch(trampGuestVa.add(4), guestVa.add(4));
        reusedTramps.delete(rel);
    } else {
        if (trampSlots.length === 0) {
            throw new Error('Out of trampoline space');
        }
        let chosenIdx = -1;
        let lastErr = null;
        for (let i = 0; i < trampSlots.length; i++) {
            const candHost = trampSlots[i];
            const candRel = uint64(candHost.sub(mainDramHost).toString());
            const candGuestVa = mainGuestBase.add(candRel);
            try {
                const candInsn = relocateTrampolineInsn(origInsn, guestVa, candGuestVa);
                const candBranch = encodeBranch(candGuestVa.add(4), guestVa.add(4));
                chosenIdx = i;
                trampHost = candHost;
                trampRel = candRel;
                trampGuestVa = candGuestVa;
                relocatedInsn = candInsn;
                branchBack = candBranch;
                break;
            } catch (e) {
                lastErr = e;
            }
        }
        if (chosenIdx === -1) {
            throw lastErr ?? new Error('Out of reachable trampoline space');
        }
        trampSlots.splice(chosenIdx, 1);
    }

    if (trampHost.readU32() !== relocatedInsn || trampHost.add(4).readU32() !== branchBack) {
        trampHost.writeU32(relocatedInsn);
        trampHost.add(4).writeU32(branchBack);
        flushIcache(trampHost, 8);
    }

    const rec = nativeHookTable.add(tableIdx * HOOK_ENTRY_SIZE);
    rec.add(0x00).writeU64(uint64(hostAddr.toString()));
    rec.add(0x08).writeU32(origInsn);
    rec.add(0x0c).writeU32(0);
    nativeHookCount.writeU32(tableIdx + 1);

    // Publish dispatch entry BEFORE making SVC visible in guest memory so concurrent vCPUs
    // trapping during flushIcache (which yields Frida's JS lock) never see an unmatched SVC.
    patchedHooks.set(key, {
        hostAddr,
        origInsn,
        trampHost,
        trampGuestVa,
        op,
        tableIdx,
    });

    hostAddr.writeU32(SVC_HOOK_INSN);
    flushIcache(hostAddr, 4);

    console.log('Attach:', ptr(guestVa.toString()), hostAddr);
    if (isDebug()) {
        console.log(
            'AppleHv hook installed: guest=0x' + guestVa.toString(16) +
            ' host=' + hostAddr +
            ' orig=0x' + origInsn.toString(16).padStart(8, '0') +
            ' tramp=0x' + trampGuestVa.toString(16)
        );
    }
}

/**
 * Install a single guest hook with isolated error handling and trampoline cleanup.
 * @param {number} rel
 * @param {Function} op
 */
function tryInstallGuestHook(rel, op) {
    try {
        installGuestHook(rel, op);
    } catch (e) {
        reusedTramps.delete(rel);
        console.error('Failed to install guest hook at rel=0x' + rel.toString(16) + ':', e);
    }
}

/**
 * Hook Hypervisor.framework's unmanaged `hv_vcpu_get_sys_reg` rather than any managed
 * function inside `libryujinx.dylib`, keeping NativeAOT GC stack unwinding 100% safe.
 */
function installHvSvcHook() {
    if (svcSiteListener !== null) {
        return;
    }

    jsAgentCallback = new NativeCallback(
        (vcpuVal, guestPcVal) => {
            const vcpu = uint64(vcpuVal.toString());
            const guestPc = uint64(guestPcVal.toString());
            const key = guestPc.toString(10);
            const entry = patchedHooks.get(key);
            if (entry === undefined) {
                console.warn('Unmatched SVC #0x4147 at guest_pc=0x' + guestPc.toString(16) + ' - restoring hooks safely');
                restoreAllHooks();
                return guestPc;
            }
            const thiz = Object.create(null);
            thiz.context = Object.create(null);
            const regs = buildGuestRegs(vcpu, guestPc, thiz);
            try {
                entry.op.call(thiz, regs);
            } catch (e) {
                const rc = hv_vcpu_get_sys_reg(vcpu, HV_SYS_REG_TTBR0_EL1, regBuf);
                const curTtbr0 = rc === 0 ? '0x' + regBuf.readU64().toString(16) : 'err(' + rc + ')';
                const regSummary = [0, 1, 2, 3, 4]
                    .map((i) => `x${i}=0x${regs[i]._rawVm.toString(16)}(${explainGuestVa(regs[i]._rawVm)})`)
                    .join(' ');
                console.error(
                    'Hook handler error at 0x' + guestPc.toString(16) +
                    ' ttbr0=' + curTtbr0 +
                    ' (cached=0x' + (ttbr0Ipa ? ttbr0Ipa.toString(16) : 'null') + '):',
                    e,
                    regSummary
                );
            }
            return entry.trampGuestVa;
        },
        'uint64',
        ['uint64', 'uint64']
    );

    ttbr0InitCallback = new NativeCallback(
        (vcpuVal) => {
            if (mainGuestBase === null) {
                try {
                    const vcpu = uint64(vcpuVal.toString());
                    const rc = hv_vcpu_get_sys_reg(vcpu, HV_SYS_REG_TTBR0_EL1, regBuf);
                    if (rc !== 0) {
                        throw new Error('hv_vcpu_get_sys_reg(TTBR0_EL1) failed with rc=' + rc);
                    }
                    ttbr0Ipa = regBuf.readU64();
                    refreshIpaToHostFromRoot();
                    if (mainGuestBase === null || mainDramHost === null) {
                        const targetDesc = mainDramOffset !== null
                            ? 'DRAM offset 0x' + mainDramOffset.toString(16)
                            : pendingMainCandidates.length + ' candidate NSO(s)';
                        throw new Error('Failed to map main NSO (' + targetDesc + ') in TTBR0_EL1');
                    }
                    if (isDebug()) {
                        console.log(
                            'TTBR0_EL1 resolved: ipa=0x' + ttbr0Ipa.toString(16) +
                            ' host=' + ttbr0Host +
                            ' pages=' + ipaToHost.size +
                            ' mainGuestBase=0x' + mainGuestBase.toString(16)
                        );
                    }
                } catch (e) {
                    ttbr0DiscoveryAttempts += 1;
                    console.error(
                        `TTBR0_EL1 discovery error (attempt ${ttbr0DiscoveryAttempts}/${MAX_TTBR0_DISCOVERY_ATTEMPTS}):`,
                        e
                    );
                    if (ttbr0DiscoveryAttempts >= MAX_TTBR0_DISCOVERY_ATTEMPTS) {
                        pendingHookEntries = [];
                        return 1;
                    }
                    return 0;
                }
            }

            // Ensure trampoline slots are reserved when mainDramHost was deferred until TTBR0_EL1.
            if (pendingHookEntries.length > 0) {
                const distinctRels = Array.from(new Set(
                    pendingHookEntries
                        .map(([r]) => r)
                        .filter((r) => !patchedHooks.has(mainGuestBase.add(r).toString(10)))
                ));
                if (distinctRels.length > 0) {
                    try {
                        ensureTrampolineArena(mainDramHost, distinctRels);
                    } catch (e) {
                        console.error('Failed to reserve trampoline arena:', e);
                        pendingHookEntries = [];
                        return 1;
                    }
                }
            }

            // Once address space is resolved, return 1 even if an individual hook fails
            // permanently (e.g., unsupported BL) so discovery is never retried in a loop.
            while (pendingHookEntries.length > 0) {
                const [rel, op] = pendingHookEntries.shift();
                tryInstallGuestHook(rel, op);
            }
            return 1;
        },
        'int',
        ['uint64']
    );

    svcCModule = new CModule(`
#include <gum/guminterceptor.h>

#define MAX_HOOKS ${MAX_HOOKS}u
#define HV_SYS_REG_ELR_EL1 0x${HV_SYS_REG_ELR_EL1.toString(16)}u
#define HV_SYS_REG_ESR_EL1 0x${HV_SYS_REG_ESR_EL1.toString(16)}u
#define ESR_EC_SVC64 0x${ESR_EC_SVC64.toString(16)}u
#define ESR_MRS_XZR_TPIDRRO_EL0 0x${ESR_MRS_XZR_TPIDRRO_EL0.toString(16)}u
#define SVC_HOOK_ID 0x${SVC_HOOK_ID.toString(16)}u
#define SVC_HOOK_INSN 0x${SVC_HOOK_INSN.toString(16)}u

typedef struct {
    guint64 vcpu;
    guint64 elr_vcpu;
    guint64 * elr_ptr;
    guint64 * esr_ptr;
} SvcThreadState;

typedef struct {
    guint8 reg_kind; /* 0 = other, 1 = ELR_EL1, 2 = ESR_EL1 */
} SvcInvState;

typedef struct {
    guint64 host_addr;
    guint32 orig_insn;
    guint32 restored;
} HookEntry;

extern guint64 on_agent_svc(guint64 vcpu, guint64 guest_pc);
extern gint32 on_ttbr0_init(guint64 vcpu);
extern HookEntry hook_table[];
extern volatile guint32 hook_count;
extern void icache_invalidate(gpointer addr, gsize len);
extern volatile guint32 ttbr0_inited;
extern guint32 init_lock[];
extern void unfair_lock(gpointer lock);
extern void unfair_unlock(gpointer lock);

void finalize(void) {
    guint32 n = hook_count;
    if (n > MAX_HOOKS)
        n = MAX_HOOKS;
    for (guint32 i = 0; i < n; i++) {
        HookEntry * e = &hook_table[i];
        if (e->restored == 0 && e->host_addr != 0) {
            e->restored = 1;
            volatile guint32 * host = (volatile guint32 *)(guintptr)e->host_addr;
            if (*host == SVC_HOOK_INSN) {
                *host = e->orig_insn;
                if (icache_invalidate != NULL)
                    icache_invalidate((gpointer)host, 4);
            }
            /* Keep [relocatedInsn, branchBack] in trampoline intact after restoring
             * orig_insn so any vCPU already redirected there finishes without UDF #0. */
        }
    }
}

void onEnter(GumInvocationContext * ic) {
    SvcInvState * inv = (SvcInvState *)gum_invocation_context_get_listener_invocation_data(ic, sizeof(SvcInvState));
    guint32 sys_reg = (guint32)(guintptr)gum_invocation_context_get_nth_argument(ic, 1);
    if (sys_reg != HV_SYS_REG_ELR_EL1 && sys_reg != HV_SYS_REG_ESR_EL1) {
        inv->reg_kind = 0;
        return;
    }

    SvcThreadState * st = (SvcThreadState *)gum_invocation_context_get_listener_thread_data(ic, sizeof(SvcThreadState));
    guint64 vcpu = (guint64)(guintptr)gum_invocation_context_get_nth_argument(ic, 0);
    guint64 * val_ptr = (guint64 *)gum_invocation_context_get_nth_argument(ic, 2);
    if (ttbr0_inited == 0) {
        if (unfair_lock != NULL)
            unfair_lock((gpointer)init_lock);
        if (ttbr0_inited == 0) {
            if (on_ttbr0_init(vcpu) != 0)
                ttbr0_inited = 1;
        }
        if (unfair_unlock != NULL)
            unfair_unlock((gpointer)init_lock);
    }
    if (sys_reg == HV_SYS_REG_ELR_EL1) {
        st->elr_ptr = val_ptr;
        st->elr_vcpu = vcpu;
        inv->reg_kind = 1;
    } else {
        st->esr_ptr = val_ptr;
        st->vcpu = vcpu;
        inv->reg_kind = 2;
    }
}

void onLeave(GumInvocationContext * ic) {
    SvcInvState * inv = (SvcInvState *)gum_invocation_context_get_listener_invocation_data(ic, sizeof(SvcInvState));
    if (inv->reg_kind == 0)
        return;

    SvcThreadState * st = (SvcThreadState *)gum_invocation_context_get_listener_thread_data(ic, sizeof(SvcThreadState));
    gint32 ret = (gint32)(guintptr)gum_invocation_context_get_return_value(ic);
    if (inv->reg_kind == 1) {
        if (ret != 0)
            st->elr_ptr = NULL;
        return;
    }

    guint64 * esr_ptr = st->esr_ptr;
    guint64 * elr_ptr = st->elr_ptr;
    guint64 elr_vcpu = st->elr_vcpu;
    st->esr_ptr = NULL;
    st->elr_ptr = NULL;
    if (ret != 0 || esr_ptr == NULL || elr_ptr == NULL || elr_vcpu != st->vcpu)
        return;

    guint64 esr = *esr_ptr;
    if ((esr >> 26) != ESR_EC_SVC64 || (esr & 0xffffu) != SVC_HOOK_ID)
        return;

    guint64 guest_pc = (*elr_ptr) - 4;
    guint64 tramp_va = on_agent_svc(st->vcpu, guest_pc);
    if (tramp_va != 0) {
        /* Redirect HvExecutionContext to emulate a no-op MRS XZR, TPIDRRO_EL0
         * and advance ELR_EL1 = (tramp_va - 4) + 4 = tramp_va via its own path. */
        *elr_ptr = tramp_va - 4;
        *esr_ptr = ESR_MRS_XZR_TPIDRRO_EL0;
    }
}
`, {
        on_agent_svc: jsAgentCallback,
        on_ttbr0_init: ttbr0InitCallback,
        hook_table: nativeHookTable,
        hook_count: nativeHookCount,
        icache_invalidate: sysIcacheInvalidatePtr ?? NULL,
        ttbr0_inited: ttbr0InitFlag,
        init_lock: ttbr0InitLock,
        unfair_lock: osUnfairLockPtr ?? NULL,
        unfair_unlock: osUnfairUnlockPtr ?? NULL,
    });

    svcSiteListener = Interceptor.attach(hv_vcpu_get_sys_reg_ptr, {
        onEnter: svcCModule.onEnter,
        onLeave: svcCModule.onLeave,
    });
    if (isDebug()) {
        console.log('AppleHv Hypervisor hook attached at hv_vcpu_get_sys_reg:', hv_vcpu_get_sys_reg_ptr);
    }
}

/**
 * Restore all patched guest instructions idempotently.
 */
function restoreAllHooks() {
    for (const entry of patchedHooks.values()) {
        try {
            if (entry.tableIdx < MAX_HOOKS) {
                const rec = nativeHookTable.add(entry.tableIdx * HOOK_ENTRY_SIZE);
                if (rec.add(0x0c).readU32() !== 0) {
                    continue;
                }
                rec.add(0x0c).writeU32(1);
            }
            if (entry.hostAddr.readU32() === SVC_HOOK_INSN) {
                entry.hostAddr.writeU32(entry.origInsn);
                flushIcache(entry.hostAddr, 4);
            }
            // Leave trampoline bytes intact so any in-flight vCPU finishes and branches back safely.
        } catch (_) {
            // Process may be exiting
        }
    }
    patchedHooks.clear();
}

Script.bindWeak(patchedHooks, restoreAllHooks);
if (typeof rpc !== 'undefined' && rpc.exports) {
    const prevDispose = rpc.exports.dispose;
    rpc.exports.dispose = function () {
        restoreAllHooks();
        if (typeof prevDispose === 'function') {
            return prevDispose.apply(this, arguments);
        }
    };
}

/**
 * Register AppleHv hooks for the booted Switch `main` NSO at relative offsets from its base.
 * Supports optional version lookup via `dfVer` and nested `0100...` title-ID maps (without
 * mutating the caller's object), while skipping unsupported `H...` JIT hash hooks and invalid
 * or unaligned offsets.
 * @param {Record<string, Function|Record<string, Function>>} object Map of relative offsets (or version/title-ID maps) to hook callbacks
 * @param {string=} dfVer Optional game version key to select from `object`
 */
function setHook(object, dfVer) {
    if (globalThis.ARM === true) {
        throw new Error('libRyujinxAppleHv.js does not support 32-bit ARM Switch titles (globalThis.ARM = true)');
    }

    if (dfVer !== undefined && dfVer !== null && object && typeof object === 'object') {
        object = object[dfVer];
    }

    if (!object || typeof object !== 'object') {
        console.error('setHook: invalid or missing hook table' + (dfVer ? ' for version ' + dfVer : ''));
        return;
    }

    const relativeOffsets = [];
    const entries = [];
    const collectEntries = (map) => {
        for (const key in map) {
            if (!Object.prototype.hasOwnProperty.call(map, key)) {
                continue;
            }
            const val = map[key];
            if (key.startsWith('0100') && val && typeof val === 'object') {
                collectEntries(val);
                continue;
            }
            if (key.startsWith('H')) {
                console.error('Skip: ' + key + ', Ryujinx JIT hash hooks are not supported on AppleHv.');
                continue;
            }
            if (typeof val !== 'function') {
                continue;
            }
            let rel;
            try {
                rel = uint64(key).toNumber();
            } catch (_) {
                console.error('Skip: invalid hook offset ' + key);
                continue;
            }
            if (!Number.isSafeInteger(rel) || rel < 0 || (rel & 3) !== 0) {
                console.error('Skip: unaligned or out-of-range hook offset ' + key);
                continue;
            }
            relativeOffsets.push(rel);
            entries.push([rel, val]);
        }
    };
    collectEntries(object);

    if (globalThis.gameVer) {
        console.warn('Game version: ' + globalThis.gameVer);
    }

    if (entries.length === 0) {
        return;
    }

    findGuestMemoryBlock();
    const combinedOffsets = mainGuestBase === null && pendingHookEntries.length > 0
        ? Array.from(new Set([...pendingHookEntries.map(([r]) => r), ...relativeOffsets]))
        : relativeOffsets;
    const { host } = findMainNsoDram(combinedOffsets);

    if (mainGuestBase !== null) {
        const unpatchedRels = Array.from(new Set(
            relativeOffsets.filter((rel) => !patchedHooks.has(mainGuestBase.add(rel).toString(10)))
        ));
        ensureTrampolineArena(host, unpatchedRels);
        for (const [rel, op] of entries) {
            tryInstallGuestHook(rel, op);
        }
    } else {
        if (host !== null) {
            const distinctRels = Array.from(new Set([
                ...pendingHookEntries.map(([r]) => r),
                ...relativeOffsets,
            ]));
            ensureTrampolineArena(host, distinctRels);
        }
        pendingHookEntries.push(...entries);
        installHvSvcHook();
        if (ttbr0DiscoveryAttempts >= MAX_TTBR0_DISCOVERY_ATTEMPTS) {
            ttbr0DiscoveryAttempts = 0;
            ttbr0InitFlag.writeU32(0);
        }
    }
}

module.exports = exports = {
    setHook,
};
