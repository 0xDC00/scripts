// ==UserScript==
// @name         FINAL FANTASY RESONANCE
// @version      1.0
// @author       Mansive
// @description  Steam
// * Unreal Engine 5
// ==/UserScript==

const UE = require("./libUnrealEngine.js");

// WBP_TalkWindow_C fields (FText).
const OFFSET_BODY = 0x588;
const OFFSET_SPEAKER = 0x658;

// Resonance uses an indirect display string. Neither libUnrealEngine's UE4
// readFTextString() nor Layton's inline FString at ITextData + 0x20 fits here.
const OFFSET_HISTORY = 0x18;
const OFFSET_DISPLAY = 0x20;
const OFFSET_STRING = 0x10;

function readFText(address) {
    const textData = address.readPointer();
    if (textData.isNull()) return "";
    const history = textData.add(OFFSET_HISTORY).readPointer();
    if (history.isNull()) return "";
    const display = history.add(OFFSET_DISPLAY).readPointer();
    if (display.isNull()) return "";

    // FString stores a buffer pointer followed by int32 Num (including NUL) and Max.
    const fstr = display.add(OFFSET_STRING);
    const data = fstr.readPointer();
    const num = fstr.add(Process.pointerSize).readS32();
    if (data.isNull() || num <= 1 || num > 16384) return "";
    if (num > fstr.add(Process.pointerSize + 4).readS32()) return "";
    return data.readUtf16String(num - 1).replace(/\r\n?/g, "\n").trim();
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
            const body = readFText(thiz.add(OFFSET_BODY));
            if (!body) return;
            const speaker = readFText(thiz.add(OFFSET_SPEAKER));
            sendPage(speaker ? speaker + "\n" + body : body);
        } catch (error) {
            if (!warned) console.warn("Unable to read TalkWindow FText: " + error);
            warned = true;
        }
    }
};

UE.setHook("/Script/mucha.CPP_WBP_TalkWindow:HandleOpenAnimationFinished", talkWindow);
UE.setHook("/Script/mucha.CPP_WBP_TalkWindow:Reflect", talkWindow);
