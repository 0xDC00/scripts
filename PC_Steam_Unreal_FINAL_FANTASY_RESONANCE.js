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

trans.replace(text => text.replace(/\r\n?/g, "\n").trim());

const genericHandler = trans.send(text => text, "200+");
const scrollHandler = trans.send(text => text, 200);

const talkWindow = source => ({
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
            if (LOG_UI) {
                logUI(source, ctx, thiz.add(OFFSET_BODY));
            }
            return;
        }
        const body = thiz.add(OFFSET_BODY).readFTextStringUE5();
        if (!body) {
            return;
        }
        const speaker = thiz.add(OFFSET_SPEAKER).readFTextStringUE5();
        genericHandler(speaker ? speaker + "\n" + body : body);
    }
});

// Reflect skips the first page.
for (const method of ["HandleOpenAnimationFinished", "Reflect"]) {
    UE.setHook("/Script/mucha.CPP_WBP_TalkWindow:" + method, talkWindow("TalkWindow:" + method));
}

const setters = new Set();

UE.setHook("/Script/UMG.TextBlock:SetText", {
    onEnter(args) {
        this.thiz = args[0];
        if (LOG_UI) {
            hookNativeLogger(this.thiz);
        }
    },
    onLeave() {
        const ctx = UE.getObjectFullName(this.thiz);
        const isDifficulty = ctx.endsWith(".WBP_TitleLayout_C.WidgetTree.CommonTextBlock");
        if (!isDifficulty && !ctx.endsWith(".WBP_TutorialLayout_C.WidgetTree.WBP_Tutorial.WidgetTree.Text_Title")) {
            return;
        }
        const text = this.thiz.add(0x188).readFTextStringUE5();
        if (!text) {
            return;
        }
        if (isDifficulty) {
            scrollHandler(text);
        } else {
            genericHandler(text);
        }
    }
});

UE.setHook("/Script/UMG.RichTextBlock:SetText", {
    onEnter(args) {
        this.thiz = args[0];
    },
    onLeave() {
        const ctx = UE.getObjectFullName(this.thiz);
        const field = this.thiz.add(0x188);
        const isSkill = ctx.endsWith(".WBP_BattleLayout_C.WidgetTree.WBP_Btl_SkillMsg.WidgetTree.Text") ||
            ctx.endsWith(".WBP_Tooltip.WidgetTree.WBP_Tooltip_Skill_C.WidgetTree.Text_Description");
        if (!isSkill && !ctx.endsWith(".WBP_TutorialLayout_C.WidgetTree.WBP_Tutorial.WidgetTree.Text_Description")) {
            if (LOG_UI) {
                logUI("RichTextBlock:SetText", ctx, field);
            }
            return;
        }
        const body = field.readFTextStringUE5()
            .replace(/<IA\s+tag="[^"]+"\s*\/>/g, "▢");
        if (!body) {
            return;
        }
        if (isSkill) {
            scrollHandler(body);
        } else {
            genericHandler(body);
        }
    }
});

function hookNativeLogger(thiz) {
    const setter = thiz.readPointer().add(0x358).readPointer();
    if (setters.has(setter.toString())) {
        return;
    }
    setters.add(setter.toString());
    Interceptor.attach(setter, {
        onEnter(args) {
            const ctx = UE.getObjectFullName(args[0]);
            if (!ctx.endsWith(".WBP_TitleLayout_C.WidgetTree.CommonTextBlock") &&
                !ctx.endsWith(".WBP_TutorialLayout_C.WidgetTree.WBP_Tutorial.WidgetTree.Text_Title") &&
                !ctx.endsWith(".WBP_TutorialLayout_C.WidgetTree.WBP_Tutorial.WidgetTree.Text_Description") &&
                !ctx.endsWith(".WBP_TutorialLayout_C.WidgetTree.WBP_Tutorial.WidgetTree.Page")) {
                logUI("TextBlock:SetText native", ctx, args[1]);
            }
        }
    });
}

function logUI(source, ctx, field) {
    const text = field.readFTextStringUE5();
    if (!text) {
        return;
    }
    console.warn(`[${source}] ctx:${JSON.stringify(ctx)}`);
    console.warn(`[${source}] ctxStr:${JSON.stringify(text)}\n`);
}
