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
            !ctx.endsWith(".WBP_Chat_C.WidgetTree.WBP_ChatWindow_C") &&
            !ctx.endsWith(".WBP_TalkEventLayout_C.WidgetTree.WBP_TalkEvent_Caption_OP_C") &&
            !ctx.endsWith(".WBP_TalkEventLayout_C.WidgetTree.WBP_TalkEvent_Caption_telop_C") &&
            !ctx.endsWith(".WBP_TalkEventLayout_C.WidgetTree.WBP_TalkEvent_Caption_C")) {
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
const sendTutorial = trans.send(text => text, "200+");
const tutorialKeys = { Unit_Move: "WASD", Unit_Dash: "L Shift" };
const setters = new Set();

UE.setHook("/Script/UMG.TextBlock:SetText", {
    onEnter(args) {
        this.thiz = args[0];
        if (LOG_UI) hookNativeLogger(this.thiz);
    },
    onLeave() {
        const ctx = UE.getObjectFullName(this.thiz);
        if (ctx.endsWith(".WBP_TutorialLayout_C.WidgetTree.WBP_Tutorial.WidgetTree.Text_Title")) {
            const title = this.thiz.add(0x188).readFTextStringUE5().trim();
            if (title) sendTutorial(title);
            return;
        }
        if (!ctx.endsWith(".WBP_TitleLayout_C.WidgetTree.CommonTextBlock")) return;
        const text = this.thiz.add(0x188).readFTextStringUE5().replace(/\r\n?/g, "\n").trim();
        if (text) sendTitle(text);
    }
});

UE.setHook("/Script/UMG.RichTextBlock:SetText", {
    onEnter(args) {
        this.thiz = args[0];
    },
    onLeave() {
        const ctx = UE.getObjectFullName(this.thiz);
        const field = this.thiz.add(0x188);
        if (!ctx.endsWith(".WBP_TutorialLayout_C.WidgetTree.WBP_Tutorial.WidgetTree.Text_Description")) {
            if (LOG_UI) logUI(ctx, field);
            return;
        }
        const body = field.readFTextStringUE5()
            .replace(/<IA tag="([^"]+)"\s*\/>/g, (_, tag) => "[" + (tutorialKeys[tag] || tag) + "]")
            .replace(/\r\n?/g, "\n").trim();
        if (body) sendTutorial(body);
    }
});

function hookNativeLogger(thiz) {
    const setter = thiz.readPointer().add(0x358).readPointer();
    if (setters.has(setter.toString())) return;
    setters.add(setter.toString());
    Interceptor.attach(setter, {
        onEnter(args) {
            const ctx = UE.getObjectFullName(args[0]);
            if (!ctx.endsWith(".WBP_TitleLayout_C.WidgetTree.CommonTextBlock") &&
                !ctx.endsWith(".WBP_TutorialLayout_C.WidgetTree.WBP_Tutorial.WidgetTree.Text_Title") &&
                !ctx.endsWith(".WBP_TutorialLayout_C.WidgetTree.WBP_Tutorial.WidgetTree.Text_Description") &&
                !ctx.endsWith(".WBP_TutorialLayout_C.WidgetTree.WBP_Tutorial.WidgetTree.Page")) {
                logUI(ctx, args[1]);
            }
        }
    });
}

function logUI(ctx, field) {
    const text = field.readFTextStringUE5();
    if (!text) return;
    console.warn("ctx:" + JSON.stringify(ctx));
    console.warn("ctxStr:" + JSON.stringify(text) + "\n");
}
