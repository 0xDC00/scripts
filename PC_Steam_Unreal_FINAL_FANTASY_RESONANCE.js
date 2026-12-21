// ==UserScript==
// @name         FINAL FANTASY RESONANCE
// @version      1.0
// @author       Mansive
// @description  Steam
// * Unreal Engine 5
// ==/UserScript==

const UE = require("./libUnrealEngine.js");

const LOG_UI = false; // Enable to discover widget contexts.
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
        if (!ctx.endsWith(".WBP_TalkEventLayout_C.WidgetTree.WBP_TalkWindow_C") &&
            !ctx.endsWith(".WBP_Chat_C.WidgetTree.WBP_ChatWindow_C")) {
            if (LOG_UI) logUI(ctx, thiz.add(OFFSET_BODY));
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

const sendTitle = trans.send(text => text, 200);
const titleContext = ".WBP_TitleLayout_C.WidgetTree.CommonTextBlock";
const setters = new Set();

UE.setHook("/Script/UMG.TextBlock:SetText", {
    onEnter(args) {
        this.thiz = args[0];
        if (LOG_UI) hookNativeLogger(this.thiz);
    },
    onLeave() {
        if (!UE.getObjectFullName(this.thiz).endsWith(titleContext)) return;
        const text = this.thiz.add(0x188).readFTextStringUE5().replace(/\r\n?/g, "\n").trim();
        if (text) sendTitle(text);
    }
});

function hookNativeLogger(thiz) {
    const setter = thiz.readPointer().add(0x358).readPointer();
    if (setters.has(setter.toString())) return;
    setters.add(setter.toString());
    Interceptor.attach(setter, {
        onEnter(args) {
            const ctx = UE.getObjectFullName(args[0]);
            if (!ctx.endsWith(titleContext)) logUI(ctx, args[1]);
        }
    });
}

function logUI(ctx, field) {
    const text = readUI(field);
    if (!text) return;
    console.warn("ctx:" + JSON.stringify(ctx));
    console.warn("ctxStr:" + JSON.stringify(text) + "\n");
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
