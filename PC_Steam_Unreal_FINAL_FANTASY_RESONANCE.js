// ==UserScript==
// @name         FINAL FANTASY RESONANCE
// @version      1.0
// @author       Mansive
// @description  Steam
// * Unreal Engine 5
// ==/UserScript==

const UE = require("./libUnrealEngine.js");

const LOG_UI = false;
const sendPage = trans.send(page => page, "200+");
const talk = ".WBP_TalkEventLayout_C.WidgetTree.WBP_TalkWindow_C.WidgetTree.";
let speaker = "";

// TextBlock and RichTextBlock share this SetText prologue.
const pattern = "48 89 5C 24 10 48 89 74 24 18 57 48 83 EC 50 48 8B F9 48 8B F2 48 8B 0A 48 8B 9F ?? ?? ?? ?? 48 3B D9 74 25";
const setters = Process.enumerateModules()[0].enumerateRanges("r-x").flatMap(r => Memory.scanSync(r.base, r.size, pattern));
if (setters.length !== 2) throw new Error("Expected two SetText functions, found " + setters.length);
for (const { address } of setters) {
    Interceptor.attach(address, { onEnter: onText });
}

function onText(args) {
    const ctx = UE.getObjectFullName(args[0]);
    if (ctx.endsWith(talk + "Text_Name")) {
        speaker = readUI(args[1]).trim();
    } else if (ctx.endsWith(talk + "m_pTextBlock")) {
        const body = readUI(args[1]).replace(/\r\n?/g, "\n").trim();
        if (!body) return;
        sendPage(speaker ? speaker + "\n" + body : body);
        speaker = "";
    } else if (LOG_UI) {
        const text = readUI(args[1]);
        if (!text) return;
        console.warn("ctx:" + JSON.stringify(ctx));
        console.warn("ctxStr:" + JSON.stringify(text) + "\n");
    }
}

function readUI(field) {
    const data = field.readPointer();
    const num = data.add(0x20).readS32();
    let str;
    if (data.add(0x18).readS32() === -1) {
        const display = data.add(0x30).readPointer();
        str = display.isNull() ? data.add(0x20) : display.add(8);
    } else if (num > 0 && num <= data.add(0x24).readS32()) {
        str = data.add(0x18);
    } else {
        return field.readFTextStringUE5();
    }
    const length = str.add(8).readU32();
    return length === 0 ? "" : str.readPointer().readUtf16String(length - 1);
}
