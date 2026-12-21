// @name         AppleHv Ryujinx Hooker
// @author       Antigravity
// @description  macOS arm64 (Apple Silicon) Hypervisor.framework backend for Ryujinx forks (Astris, Ryubing)

if (module.parent === null) {
    throw "I'm not a text hooker!";
}

if (Process.platform !== 'darwin' || Process.arch !== 'arm64') {
    throw new Error('libRyujinxAppleHv.js only supports macOS arm64');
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
const SVC_HOOK_ID = 0x4147;
const SVC_HOOK_INSN = (0xd4000001 | (SVC_HOOK_ID << 5)) >>> 0;
const PA_MASK = uint64('0x0000fffffffff000');
const PA_L1_BLOCK_MASK = uint64('0x0000ffffc0000000');
const PA_L2_BLOCK_MASK = uint64('0x0000ffffffe00000');

const MAX_HOOKS = 64;
// Native HookEntry struct layout (24 bytes):
//   +0x00: uint64 host_addr
//   +0x08: uint64 tramp_host
//   +0x10: uint32 orig_insn
//   +0x14: uint32 restored (0 = active, 1 = restored)
const HOOK_ENTRY_SIZE = 24;
const nativeHookTable = Memory.alloc(MAX_HOOKS * HOOK_ENTRY_SIZE);
const nativeHookCount = Memory.alloc(4);
nativeHookCount.writeU32(0);

const operations = Object.create(null); // guestVaStr -> callback
const patchedHooks = new Map(); // guestVaStr -> { hostAddr, origInsn, trampHost, trampGuestVa, op, tableIdx }
const ipaToHost = new Map(); // 4KB-aligned IPA hex string -> pinned NativePointer
const regBuf = Memory.alloc(8);

let guestMemBase = null;
let guestMemSize = 0;
let guestDramRegions = [];
let mainDramHost = null;
let mainDramOffset = null;
let mainGuestBase = null;
let flatMappingBase = null;
let ttbr0Ipa = null;
let ttbr0Host = null;
let ttbr0RangeSize = 0;
let pendingHookEntries = [];
let trampSlots = [];
let cachedPadBounds = null;
let ttbr0DiscoveryAttempts = 0;
const MAX_TTBR0_DISCOVERY_ATTEMPTS = 8;
const reusedTramps = new Map(); // rel -> trampHost already populated with exact [relocInsn, branchBack]
let svcCModule = null;
let jsAgentCallback = null;
let svcSiteListener = null;

console.warn('[Compatibility]');
console.warn('Ryujinx AppleHv (macOS Hypervisor.framework)');

/**
 * Emit verbose internal diagnostics only when `globalThis.APPLEHV_DEBUG === true`.
 */
function debugLog(...args) {
    if (globalThis.APPLEHV_DEBUG === true) {
        console.log(...args);
    }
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

    for (let i = 0; i < 8192; i++) {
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
    debugLog('AppleHv guest DRAM block:', guestMemBase, 'size=0x' + guestMemSize.toString(16));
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
        const isValidW0 = w0 === 0 || w0 === 0xd503201f || ((w0 & 0xfc000000) >>> 0) === 0x14000000;
        if (!isValidW0) {
            return 0;
        }
        const modOff = addr.add(4).readU32();
        if (modOff < 8 || modOff > 0x100) {
            return 0;
        }
        const modAddr = addr.add(modOff);
        if (modAddr.readU32() !== 0x30444f4d) { // 'MOD0' LE
            return 0;
        }
        const bssStartOff = modAddr.add(8).readU32();
        return modOff + bssStartOff;
    } catch (_) {
        return 0;
    }
}

/**
 * Locate the `main` NSO inside the 4GB guest DRAM block (`0x7000000000..0x7100000000`).
 * @param {number[]} sampleOffsets Relative offsets from main NSO base to validate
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
        debugLog('NSO candidate: dram=0x' + cand.dramOff.toString(16) + ' host=' + cand.host + ' size=0x' + cand.imgSz.toString(16) + ' match=' + ok);
        if (ok) {
            matched.push(cand);
        }
    }

    if (matched.length === 0) {
        throw new Error('Failed to locate main NSO in guest DRAM. Is the game booted?');
    }
    if (matched.length > 1) {
        throw new Error(
            'Ambiguous main NSO candidates (' +
            matched.map((m) => '0x' + m.dramOff.toString(16)).join(', ') +
            ') matched hook offsets'
        );
    }

    mainDramHost = matched[0].host;
    mainDramOffset = matched[0].dramOff;

    return { host: mainDramHost, dramOffset: mainDramOffset };
}

/**
 * Reserve or reuse 8-byte executable trampoline slots inside verified unused header/alignment
 * padding immediately following `MOD0` (`modOff + 0x1c`) before the first `.text` instruction.
 * Reusing an existing matching trampoline lets detach + re-attach work in the same session
 * without clearing active trampolines or touching literal pools.
 * @param {NativePointer} mainHost
 * @param {number[]} targetRels
 */
function ensureTrampolineArena(mainHost, targetRels) {
    if (cachedPadBounds === null || !cachedPadBounds.host.equals(mainHost)) {
        const w0 = mainHost.readU32();
        const modOff = mainHost.add(4).readU32();
        const isForwardB = ((w0 & 0xfe000000) >>> 0) === 0x14000000;
        const isEmptyOrNopW0 = w0 === 0 || w0 === 0xd503201f;
        const hasMod0 = modOff >= 8 && modOff <= 0x100 && mainHost.add(modOff).readU32() === 0x30444f4d;
        if ((!isForwardB && !isEmptyOrNopW0) || !hasMod0) {
            throw new Error(
                'Cannot verify unused NSO header padding in page 0 (w0=0x' +
                w0.toString(16) + ', modOff=0x' + modOff.toString(16) + ')'
            );
        }
        cachedPadBounds = {
            host: mainHost,
            padStart: modOff + 0x1c,
            padLimit: isForwardB ? Math.min(0x1000, (w0 & 0x03ffffff) * 4) : 0x1000,
        };
    }

    const { padStart, padLimit } = cachedPadBounds;
    const dummyBase = uint64('0x100000000');

    // Precompute expected [relocInsn, branchBack] pairs for each target offset (ASLR-independent).
    const remainingRels = new Set();
    const expectedByRel = new Map();
    for (const rel of targetRels) {
        if (reusedTramps.has(rel)) {
            continue;
        }
        remainingRels.add(rel);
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
        for (const rel of remainingRels) {
            let exp = expectedByRel.get(rel);
            if (exp === undefined) {
                const origInsn = mainHost.add(rel).readU32();
                const fakeGuestVa = dummyBase.add(rel);
                const fakeTrampVa = dummyBase.add(off);
                try {
                    const rInsn = relocateTrampolineInsn(origInsn, fakeGuestVa, fakeTrampVa);
                    const bBack = encodeBranch(fakeTrampVa.add(4), fakeGuestVa.add(4));
                    exp = [rInsn, bBack];
                } catch (_) {
                    exp = null;
                }
                expectedByRel.set(rel, exp);
            }
            if (exp !== null && wA === exp[0] && wB === exp[1]) {
                return rel;
            }
            // Note: expected depends on tramp off for PC-rel, so recompute if another offset needed
            expectedByRel.delete(rel);
        }
        return null;
    };

    // Walk contiguous padding/existing-trampoline region from padStart, stopping as soon as
    // we hit an unrecognized non-zero word (the start of `.text`).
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

    if (trampSlots.length < remainingRels.size) {
        throw new Error(
            'Failed to reserve ' + remainingRels.size + ' 8-byte trampoline slot(s) in NSO page-0 padding [0x' +
            padStart.toString(16) + ', 0x' + off.toString(16) + ')'
        );
    }
}

/**
 * Walk `ttbr0Host` (L1 -> L2 -> L3) to resolve `mainGuestBase` from `mainDramOffset` if not yet known.
 */
function resolveMainGuestBaseFromL1() {
    if (mainGuestBase !== null || mainDramOffset === null || ttbr0Host === null) {
        return;
    }
    for (let i1 = 0; i1 < 512; i1++) {
        const l1e = ttbr0Host.add(i1 * 8).readU64();
        const l1Type = l1e.and(3).toNumber();
        if (l1Type === 1) {
            const blockPa = l1e.and(PA_L1_BLOCK_MASK);
            if (mainDramOffset.compare(blockPa) >= 0 && mainDramOffset.compare(blockPa.add(0x40000000)) < 0) {
                mainGuestBase = uint64(i1).shl(30).or(mainDramOffset.sub(blockPa));
                return;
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
        for (let i2 = 0; i2 < 512; i2++) {
            const l2e = l2Host.add(i2 * 8).readU64();
            const l2Type = l2e.and(3).toNumber();
            if (l2Type === 1) {
                const blockPa = l2e.and(PA_L2_BLOCK_MASK);
                if (mainDramOffset.compare(blockPa) >= 0 && mainDramOffset.compare(blockPa.add(0x200000)) < 0) {
                    mainGuestBase = uint64(i1).shl(30).or(uint64(i2).shl(21)).or(mainDramOffset.sub(blockPa));
                    return;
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
                if ((desc.and(3).toNumber() === 3) && desc.and(PA_MASK).equals(mainDramOffset)) {
                    mainGuestBase = uint64(i1).shl(30).or(uint64(i2).shl(21)).or(uint64(i3).shl(12));
                    return;
                }
            }
        }
    }
}

/**
 * Ryubing/CoreCLR path: locate the contiguous 32-byte `HvAddressSpace` mapping table
 * whose entry 0 is `(host=guestMemBase, ipa=0, size=guestMemSize)`, then populate `ipaToHost`.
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
        const patBuf = Memory.alloc(16);
        patBuf.writePointer(guestMemBase);
        patBuf.add(8).writeU64(0);
        const bytes = new Uint8Array(ArrayBuffer.wrap(patBuf, 16));
        const pat = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');

        const gcRanges = Process.enumerateRanges('rw-').filter((r) => !r.file && r.size === 0x400000);
        for (const r of gcRanges) {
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
 */
function refreshIpaToHostFromRoot() {
    if (ttbr0Ipa === null) {
        return false;
    }

    if (!isNativeAotRyu && tryRefreshFromFlatMappings()) {
        return true;
    }

    const ranges = Process.enumerateRanges('rw-').filter(
        (r) => r.base.compare(guestMemBase) < 0 || r.base.compare(guestMemBase.add(guestMemSize)) >= 0
    );

    // 1. Find the pinned 16KB..1MB host block containing the L1 table (if not cached yet)
    if (ttbr0Host === null) {
        const nextIpa = ttbr0Ipa.add(0x1000).or(3);
        const maxIpa = ttbr0Ipa.add(0x40000);
        for (const r of ranges) {
            if (r.size < 0x4000 || r.size > 0x100000) {
                continue;
            }
            for (let off = 0; off < r.size; off += 0x1000) {
                const p = r.base.add(off);
                const e0 = p.readU64();
                if (e0.equals(nextIpa) || (e0.and(0xfff).toNumber() === 3 && e0.compare(ttbr0Ipa) >= 0 && e0.compare(maxIpa) < 0 && p.add(8).readU64().equals(0))) {
                    ttbr0Host = p;
                    ttbr0RangeSize = r.size;
                    break;
                }
            }
            if (ttbr0Host !== null) {
                break;
            }
        }
        if (ttbr0Host === null) {
            throw new Error('Failed to locate TTBR0_EL1 L1 host block for IPA 0x' + ttbr0Ipa.toString(16));
        }
    }

    // 2. Locate the managed HvPageTable root object referencing `ttbr0Host`
    // MemoryBlock: +0x10 = Pointer, +0x18 = Size
    // AllocatorBlock: +0x08 = MemoryBlock, +0x28 = IpaBase
    // HvPageTable: +0x08 = children[], +0x20 = AllocatorBlock, +0x28 = Offset, +0x30 = Size (0x1000)
    const targetPattern = ttbr0Host.toMatchPattern();
    let rootPt = null;
    const heapRanges = ranges.filter((r) => r.size < 0x40000000);

    outer:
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
                if (!sz.equals(ttbr0RangeSize)) {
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
                                        try {
                                            if (pt.add(0x28).readU64().equals(0) && pt.add(0x30).readU32() === 0x1000) {
                                                const ch = pt.add(0x08).readPointer();
                                                if (!ch.isNull() && ch.add(8).readU32() === 512) {
                                                    rootPt = pt;
                                                    break outer;
                                                }
                                            }
                                        } catch (_) {}
                                    }
                                } catch (_) {}
                            }
                        }
                    } catch (_) {}
                }
            }
        } catch (_) {}
    }

    if (rootPt === null) {
        throw new Error('Failed to locate HvPageTable root object for TTBR0_EL1');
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
 * Look up a page table's host pointer by IPA, refreshing the HvPageTable map once on miss.
 * @param {UInt64} tableIpa
 * @param {boolean} allowRefresh
 * @returns {NativePointer|undefined}
 */
function getPtHost(tableIpa, allowRefresh) {
    const key = '0x' + tableIpa.toString(16);
    let host = ipaToHost.get(key);
    if (host === undefined && allowRefresh) {
        refreshIpaToHostFromRoot();
        host = ipaToHost.get(key);
    }
    return host;
}

/**
 * Translate a 64-bit Switch guest virtual address via cached pinned TTBR0_EL1 tables,
 * supporting 4KB L3 pages as well as 2MB (L2) and 1GB (L1) block descriptors.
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

    const i1 = va.shr(30).and(0x1ff).toNumber();
    const l1e = ttbr0Host.add(i1 * 8).readU64();
    const l1Type = l1e.and(3).toNumber();
    if (l1Type === 1) {
        return guestPaToHost(l1e.and(PA_L1_BLOCK_MASK).or(va.and(0x3fffffff)));
    }
    if (l1Type !== 3) {
        return NULL;
    }
    const l2Host = getPtHost(l1e.and(PA_MASK), true);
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
    const l3Host = getPtHost(l2e.and(PA_MASK), true);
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
    const l2Host = getPtHost(l1e.and(PA_MASK), false);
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
    const l3Host = getPtHost(l2e.and(PA_MASK), false);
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
 * Read guest register X0..X30, SP_EL0, and construct libYuzu-compatible regs + thiz.
 */
function buildGuestRegs(vcpu, guestPc, thiz) {
    const localRegBuf = Memory.alloc(8);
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
            const u = this._rawVm !== undefined ? this._rawVm : uint64(this._vm);
            if (isSysSp) {
                hv_vcpu_set_sys_reg(vcpu, HV_SYS_REG_SP_EL0, u);
            } else if (idx < 31) {
                hv_vcpu_set_reg(vcpu, idx, u);
            }
            return this;
        },
    });

    for (let i = 0; i < 31; i++) {
        hv_vcpu_get_reg(vcpu, i, localRegBuf);
        regs[i] = makeReg(i, localRegBuf.readU64(), false);
    }
    hv_vcpu_get_sys_reg(vcpu, HV_SYS_REG_SP_EL0, localRegBuf);
    regs[31] = makeReg(31, localRegBuf.readU64(), true);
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
 * Patch a single guest instruction using `rel` (offset from main NSO base) and guest VA.
 */
function installGuestHook(rel, op) {
    const guestVa = mainGuestBase.add(rel);
    const key = guestVa.toString(10);
    if (patchedHooks.has(key)) {
        patchedHooks.get(key).op = op;
        return;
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
        trampHost = trampSlots[0];
        trampRel = uint64(trampHost.sub(mainDramHost).toString());
        trampGuestVa = mainGuestBase.add(trampRel);
        relocatedInsn = relocateTrampolineInsn(origInsn, guestVa, trampGuestVa);
        branchBack = encodeBranch(trampGuestVa.add(4), guestVa.add(4));
        trampSlots.shift();
    }

    if (trampHost.readU32() !== relocatedInsn || trampHost.add(4).readU32() !== branchBack) {
        trampHost.writeU32(relocatedInsn);
        trampHost.add(4).writeU32(branchBack);
        flushIcache(trampHost, 8);
    }

    const tableIdx = nativeHookCount.readU32();
    if (tableIdx < MAX_HOOKS) {
        const rec = nativeHookTable.add(tableIdx * HOOK_ENTRY_SIZE);
        rec.add(0x00).writeU64(uint64(hostAddr.toString()));
        rec.add(0x08).writeU64(uint64(trampHost.toString()));
        rec.add(0x10).writeU32(origInsn);
        rec.add(0x14).writeU32(0);
        nativeHookCount.writeU32(tableIdx + 1);
    }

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

    debugLog(
        'AppleHv hook installed: guest=0x' + guestVa.toString(16) +
        ' host=' + hostAddr +
        ' orig=0x' + origInsn.toString(16).padStart(8, '0') +
        ' tramp=0x' + trampGuestVa.toString(16)
    );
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
                const diagBuf = Memory.alloc(8);
                hv_vcpu_get_sys_reg(vcpu, HV_SYS_REG_TTBR0_EL1, diagBuf);
                const curTtbr0 = diagBuf.readU64();
                const regSummary = [0, 1, 2, 3, 4]
                    .map((i) => `x${i}=0x${regs[i]._rawVm.toString(16)}(${explainGuestVa(regs[i]._rawVm)})`)
                    .join(' ');
                console.error(
                    'Hook handler error at 0x' + guestPc.toString(16) +
                    ' ttbr0=0x' + curTtbr0.toString(16) +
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

    const ttbr0InitFlag = Memory.alloc(4);
    ttbr0InitFlag.writeU32(0);
    const ttbr0InitLock = Memory.alloc(8);
    ttbr0InitLock.writeU64(0);

    const onTtbr0InitCb = new NativeCallback(
        (vcpuVal) => {
            if (mainGuestBase === null) {
                try {
                    const vcpu = uint64(vcpuVal.toString());
                    hv_vcpu_get_sys_reg(vcpu, HV_SYS_REG_TTBR0_EL1, regBuf);
                    ttbr0Ipa = regBuf.readU64();
                    refreshIpaToHostFromRoot();
                    if (mainGuestBase === null) {
                        throw new Error('Failed to map main NSO DRAM offset 0x' + mainDramOffset.toString(16) + ' in TTBR0_EL1');
                    }
                    debugLog(
                        'TTBR0_EL1 resolved: ipa=0x' + ttbr0Ipa.toString(16) +
                        ' host=' + ttbr0Host +
                        ' pages=' + ipaToHost.size +
                        ' mainGuestBase=0x' + mainGuestBase.toString(16)
                    );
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

            // Once address space is resolved, return 1 even if an individual hook fails
            // permanently (e.g., unsupported BL) so discovery is never retried in a loop.
            while (pendingHookEntries.length > 0) {
                const [rel, op] = pendingHookEntries.shift();
                const vaKey = mainGuestBase.add(rel).toString(10);
                try {
                    operations[vaKey] = op;
                    installGuestHook(rel, op);
                } catch (e) {
                    delete operations[vaKey];
                    reusedTramps.delete(rel);
                    console.error('Failed to install guest hook at rel=0x' + rel.toString(16) + ':', e);
                }
            }
            return 1;
        },
        'int',
        ['uint64']
    );
    // Pin callback, flag, and lock on globalThis so Frida's GC never collects them while svcCModule holds pointers.
    globalThis._appleHvTtbr0InitCb = onTtbr0InitCb;
    globalThis._appleHvTtbr0InitFlag = ttbr0InitFlag;
    globalThis._appleHvTtbr0InitLock = ttbr0InitLock;

    svcCModule = new CModule(`
#include <gum/guminterceptor.h>

typedef struct {
    guint64 vcpu;
    guint64 * elr_ptr;
    guint64 * esr_ptr;
} SvcThreadState;

typedef struct {
    guint8 is_esr;
} SvcInvState;

typedef struct {
    guint64 host_addr;
    guint64 tramp_host;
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
    for (guint32 i = 0; i < n; i++) {
        HookEntry * e = &hook_table[i];
        if (e->restored == 0 && e->host_addr != 0) {
            e->restored = 1;
            volatile guint32 * host = (volatile guint32 *)(guintptr)e->host_addr;
            if (*host == 0x${SVC_HOOK_INSN.toString(16)}u) {
                *host = e->orig_insn;
                if (icache_invalidate != NULL)
                    icache_invalidate((gpointer)host, 4);
            }
            /* Keep [relocatedInsn, branchBack] in tramp_host intact after restoring
             * orig_insn so any vCPU already redirected there finishes without UDF #0. */
        }
    }
}

void onEnter(GumInvocationContext * ic) {
    SvcInvState * inv = (SvcInvState *)gum_invocation_context_get_listener_invocation_data(ic, sizeof(SvcInvState));
    guint32 sys_reg = (guint32)(guintptr)gum_invocation_context_get_nth_argument(ic, 1);
    if (sys_reg != 0xc201u && sys_reg != 0xc290u) {
        inv->is_esr = 0;
        return;
    }

    SvcThreadState * st = (SvcThreadState *)gum_invocation_context_get_listener_thread_data(ic, sizeof(SvcThreadState));
    guint64 vcpu = (guint64)(guintptr)gum_invocation_context_get_nth_argument(ic, 0);
    guint64 * val_ptr = (guint64 *)gum_invocation_context_get_nth_argument(ic, 2);
    st->vcpu = vcpu;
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
    if (sys_reg == 0xc201u) {
        st->elr_ptr = val_ptr;
        inv->is_esr = 0;
    } else {
        st->esr_ptr = val_ptr;
        inv->is_esr = 1;
    }
}

void onLeave(GumInvocationContext * ic) {
    SvcInvState * inv = (SvcInvState *)gum_invocation_context_get_listener_invocation_data(ic, sizeof(SvcInvState));
    if (!inv->is_esr)
        return;

    SvcThreadState * st = (SvcThreadState *)gum_invocation_context_get_listener_thread_data(ic, sizeof(SvcThreadState));
    guint64 * esr_ptr = st->esr_ptr;
    guint64 * elr_ptr = st->elr_ptr;
    st->esr_ptr = NULL;
    if (esr_ptr == NULL || elr_ptr == NULL)
        return;

    guint64 esr = *esr_ptr;
    if ((esr >> 26) != 0x15u || (esr & 0xffffu) != 0x${SVC_HOOK_ID.toString(16)}u)
        return;

    guint64 guest_pc = (*elr_ptr) - 4;
    guint64 tramp_va = on_agent_svc(st->vcpu, guest_pc);
    if (tramp_va != 0) {
        /* Redirect HvExecutionContext to emulate a no-op MRS XZR, TPIDRRO_EL0
         * and advance ELR_EL1 = (tramp_va - 4) + 4 = tramp_va via its own path. */
        *elr_ptr = tramp_va - 4;
        *esr_ptr = 0x6030fbe1u;
    }
}
`, {
        on_agent_svc: jsAgentCallback,
        on_ttbr0_init: onTtbr0InitCb,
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
    debugLog('AppleHv Hypervisor hook attached at hv_vcpu_get_sys_reg:', hv_vcpu_get_sys_reg_ptr);
}

/**
 * Restore all patched guest instructions idempotently.
 */
function restoreAllHooks() {
    for (const entry of patchedHooks.values()) {
        try {
            if (entry.tableIdx < MAX_HOOKS) {
                const rec = nativeHookTable.add(entry.tableIdx * HOOK_ENTRY_SIZE);
                if (rec.add(0x14).readU32() !== 0) {
                    continue;
                }
                rec.add(0x14).writeU32(1);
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

Script.bindWeak(operations, restoreAllHooks);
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
 * @param {Record<string, Function>} object
 * @param {string=} dfVer
 */
function setHook(object, dfVer) {
    if (dfVer !== undefined) {
        object = object[dfVer];
    }

    const relativeOffsets = [];
    const entries = [];
    for (const key in object) {
        if (!Object.prototype.hasOwnProperty.call(object, key)) {
            continue;
        }
        if (key.startsWith('H')) {
            console.error('Skip: ' + key + ', Ryujinx JIT hash hooks are not supported on AppleHv.');
            continue;
        }
        const rel = uint64(key).toNumber();
        relativeOffsets.push(rel);
        entries.push([rel, object[key]]);
    }

    if (globalThis.gameVer) {
        console.warn('Game version: ' + globalThis.gameVer);
    }

    if (entries.length === 0) {
        return;
    }

    findGuestMemoryBlock();
    const { host } = findMainNsoDram(relativeOffsets);

    if (mainGuestBase !== null) {
        const unpatchedRels = relativeOffsets.filter(
            (rel) => !patchedHooks.has(mainGuestBase.add(rel).toString(10))
        );
        ensureTrampolineArena(host, unpatchedRels);
        for (const [rel, op] of entries) {
            operations[mainGuestBase.add(rel).toString(10)] = op;
            installGuestHook(rel, op);
        }
    } else {
        const distinctRels = Array.from(new Set([
            ...pendingHookEntries.map(([r]) => r),
            ...relativeOffsets,
        ]));
        ensureTrampolineArena(host, distinctRels);
        pendingHookEntries.push(...entries);
        installHvSvcHook();
    }
}

module.exports = exports = {
    setHook,
};
