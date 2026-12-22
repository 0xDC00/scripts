// ==UserScript==
// @name         FINAL FANTASY RESONANCE
// @version      1.0.2.0
// @author       Mansive
// @description  Steam
// * Unreal Engine 5
// ==/UserScript==

const UE = require("./libUnrealEngine.js");

const LOG_UI = false; // Enable to discover widget contexts.

trans.replace(text => text
    .replace(/<text\s+color="[^"]+">([\s\S]*?)<\/>/g, "$1")
    .replace(/\r\n?/g, "\n").trim() || null);

const genericHandler = trans.send(text => text, "200+");
const chapterHandler = trans.send(text => text, "200+ +");
const scrollHandler = trans.send(text => text, 200);

const activeWindows = new Set();
let speakerWindow = NULL;
let speaker = "";

function sendDialogue(thiz) {
    const body = thiz.add(0x588).readFTextStringUE5();
    genericHandler(speaker && thiz.equals(speakerWindow) ? speaker + "\n" + body : body);
}

// The VM wrapper tail-calls native Reflect, which also runs for preloaded pages.
function findNativeReflect() {
    let address = UE.findFunction("/Script/mucha.CPP_WBP_TalkWindow:Reflect");
    for (let i = 0; address && i < 15; i++) {
        const instruction = Instruction.parse(address);
        if (instruction.mnemonic === "jmp") {
            return instruction.operands[0].type === "imm" ? ptr(instruction.opStr) : null;
        }
        if (instruction.mnemonic === "ret") {
            break;
        }
        address = instruction.next;
    }
    return null;
}

const nativeReflect = findNativeReflect();
if (nativeReflect) {
    Interceptor.attach(nativeReflect, {
        onEnter(args) {
            this.thiz = args[0];
        },
        onLeave() {
            if (activeWindows.has(this.thiz.toString())) {
                sendDialogue(this.thiz);
            }
        }
    });
} else {
    console.error("Could not resolve native TalkWindow:Reflect");
}

UE.setHook("/Script/mucha.CPP_WBP_TalkWindow:HandleCloseAnimationFinished", {
    onEnter(args) {
        activeWindows.delete(args[0].toString());
    }
});

UE.setHook("/Script/mucha.CPP_WBP_TalkWindow:HandleOpenAnimationFinished", {
    onEnter(args) {
        this.thiz = args[0];
    },
    onLeave() {
        const thiz = this.thiz;
        const ctx = UE.getObjectFullName(thiz);
        if (!ctx.endsWith(".WBP_TalkEventLayout_C.WidgetTree.WBP_TalkEvent_Caption_telop_C") &&
            !ctx.endsWith(".WBP_TalkEventLayout_C.WidgetTree.WBP_TalkWindow_C") &&
            !ctx.endsWith(".WBP_Chat_C.WidgetTree.WBP_ChatWindow_C") &&
            !ctx.endsWith(".WBP_TalkEventLayout_C.WidgetTree.WBP_TalkEvent_Caption_OP_C") &&
            !ctx.endsWith(".WBP_TalkEventLayout_C.WidgetTree.WBP_TalkEvent_Caption_C") &&
            !ctx.endsWith(".WBP_Btl_UnitUILayout_C:DelaySetEntyVM") &&
            !ctx.endsWith(".WBP_Btl_UnitUILayout_C:SetCPP_VM_Battle")
        ) {
            if (LOG_UI) {
                logUI("TalkWindow:HandleOpenAnimationFinished", ctx, thiz.add(0x588));
            }
            return;
        }
        activeWindows.add(thiz.toString());
        sendDialogue(thiz);
    }
});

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
        let handler;
        if (ctx.endsWith(".WBP_ChapterBegin_C.WidgetTree.WBP_ChapterTitle.WidgetTree.Text_ChapterNo") ||
            ctx.endsWith(".WBP_ChapterBegin_C.WidgetTree.WBP_ChapterTitle.WidgetTree.Text_ChapterName")) {
            handler = chapterHandler;
        } else if (ctx.endsWith(".WBP_TitleLayout_C.WidgetTree.CommonTextBlock")) {
            handler = scrollHandler;
        } else if (ctx.endsWith(".WBP_TalkEventLayout_C.WidgetTree.WBP_TalkWindow_C.WidgetTree.Text_Name")) {
            speakerWindow = this.thiz.add(0x20).readPointer().add(0x20).readPointer();
            speaker = this.thiz.add(0x188).readFTextStringUE5();
            return;
        } else if (ctx.endsWith(".WBP_TutorialLayout_C.WidgetTree.WBP_Tutorial.WidgetTree.Text_Title")) {
            handler = genericHandler;
        } else {
            return;
        }
        handler(this.thiz.add(0x188).readFTextStringUE5());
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
        if (!isSkill &&
            !ctx.endsWith(".WBP_TutorialLayout_C.WidgetTree.WBP_Tutorial.WidgetTree.Text_Description") &&
            !ctx.endsWith(".WBP_DialogChoiceEntry_C.WidgetTree.Text") &&
            !ctx.endsWith(".WBP_DialogLayout_C.WidgetTree.WBP_DialogBox.WidgetTree.Text_Message")
        ) {
            if (LOG_UI) {
                logUI("RichTextBlock:SetText", ctx, field);
            }
            return;
        }
        const body = field.readFTextStringUE5().replace(/<IA\s+tag="[^"]+"\s*\/>/g, "▢");
        isSkill ? scrollHandler(body) : genericHandler(body);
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
            logUI("TextBlock:SetText native", ctx, args[1]);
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
