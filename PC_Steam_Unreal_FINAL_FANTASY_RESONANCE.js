// ==UserScript==
// @name         FINAL FANTASY RESONANCE
// @version      1.0
// @author       Mansive
// @description  Steam
// * Unreal Engine 5
// ==/UserScript==

const UE = require("./libUnrealEngine.js");

const OFFSET_BODY = 0x588;
const OFFSET_SPEAKER = 0x658;

const sendPage = trans.send(page => page, "200+");

const talkWindow = {
    onEnter(args) {
        this.thiz = args[0];
    },
    onLeave() {
        const thiz = this.thiz;
        const ctx = UE.getObjectFullName(thiz);
        if (!ctx.endsWith(".WBP_TalkEventLayout_C.WidgetTree.WBP_TalkWindow_C")) {
            // Uncomment to find other talk window contexts.
            // console.warn("ctx:" + JSON.stringify(ctx));
            // console.warn("ctxStr:" + JSON.stringify(thiz.add(OFFSET_BODY).readFTextStringUE5()) + "\n");
            return;
        }
        const body = thiz.add(OFFSET_BODY).readFTextStringUE5().replace(/\r\n?/g, "\n").trim();
        if (!body) return;
        const speaker = thiz.add(OFFSET_SPEAKER).readFTextStringUE5().trim();
        sendPage(speaker ? speaker + "\n" + body : body);
    }
};

// Reflect skips the first page.
UE.setHook("/Script/mucha.CPP_WBP_TalkWindow:HandleOpenAnimationFinished", talkWindow);
UE.setHook("/Script/mucha.CPP_WBP_TalkWindow:Reflect", talkWindow);
