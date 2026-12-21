// ==UserScript==
// @name         FINAL FANTASY RESONANCE
// @version      1.0
// @author       Mansive
// @description  Steam
// * Unreal Engine 5
// ==/UserScript==

const UE = require("./libUnrealEngine.js");

// This build stores localized FText differently from UE.readFTextString.
// Follow the display string to its FString and exclude the terminating NUL.
function readText(field) {
    const data = field.readPointer();
    if (data.isNull()) return "";
    const history = data.add(0x18).readPointer();
    if (history.isNull()) return "";
    const display = history.add(0x20).readPointer();
    if (display.isNull()) return "";
    const str = display.add(0x10);
    const length = str.add(8).readS32();
    if (length <= 1 || length > 16384 || length > str.add(12).readS32()) return "";
    return str.readPointer().readUtf16String(length - 1).replace(/\r\n?/g, "\n").trim();
}

// Collapse consecutive repeats while keeping distinct pages during fast advance.
const sendPage = trans.send(page => page, "200+");
let warned = false;

// The initial page is populated natively before the opening animation ends.
// Later pages go through the Reflect VM wrapper.
const talkWindow = {
    onEnter(args) {
        this.thiz = args[0];
    },
    onLeave() {
        try {
            const thiz = this.thiz;
            const ctx = UE.getObjectFullName(thiz);
            if (!ctx.endsWith(".WBP_TalkEventLayout_C.WidgetTree.WBP_TalkWindow_C")) return;
            const ptext = thiz.add(0x588);
            const body = readText(ptext);
            if (!body) return;
            const speaker = readText(thiz.add(0x658));
            sendPage(speaker ? speaker + "\n" + body : body);
        } catch (error) {
            if (!warned) console.warn("Unable to read TalkWindow FText: " + error);
            warned = true;
        }
    }
};

UE.setHook("/Script/mucha.CPP_WBP_TalkWindow:HandleOpenAnimationFinished", talkWindow);
UE.setHook("/Script/mucha.CPP_WBP_TalkWindow:Reflect", talkWindow);
