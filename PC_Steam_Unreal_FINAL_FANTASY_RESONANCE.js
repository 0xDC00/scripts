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
            const body = thiz.add(OFFSET_BODY).readFTextString().replace(/\r\n?/g, "\n").trim();
            if (!body) return;
            const speaker = thiz.add(OFFSET_SPEAKER).readFTextString().trim();
            sendPage(speaker ? speaker + "\n" + body : body);
        } catch (error) {
            if (!warned) console.warn("Unable to read TalkWindow FText: " + error);
            warned = true;
        }
    }
};

UE.setHook("/Script/mucha.CPP_WBP_TalkWindow:HandleOpenAnimationFinished", talkWindow);
UE.setHook("/Script/mucha.CPP_WBP_TalkWindow:Reflect", talkWindow);
