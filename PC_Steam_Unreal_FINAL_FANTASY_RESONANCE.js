// ==UserScript==
// @name         FINAL FANTASY RESONANCE
// @version      1.0.2.0
// @author       Mansive
// @description  Steam
// * Unreal Engine 5
// ==/UserScript==

const UE = require("./libUnrealEngine.js");
const ui = require("./libUI.js");

ui.title = "FINAL FANTASY RESONANCE";
ui.description = /*html*/ `
<small class='text-muted'>Game Version: <code>1.0.2.0</code></small>
<br>Configure hooks and text output.
`;
ui.options = [
    {
        id: "dialogueOnly",
        type: "checkbox",
        label: "Dialogue only",
        help: "Keep dialogue, chat and captions. Hide menus, prompts, tutorials and other UI text."
    },
    {
        id: "hideSpeakerNames",
        type: "checkbox",
        label: "Hide speaker names",
        help: "Omit speaker names from dialogue output."
    },
    {
        id: "debugLogs",
        type: "checkbox",
        label: "Show debugging information in console",
        defaultValue: false
    }
];
ui.open();

const genericHandler = trans.send(text => text, "200+");
const chapterHandler = trans.send(text => text, "200+ +");
const scrollHandler = trans.send(text => text, 200);

const speakerContext = ".WBP_TalkEventLayout_C.WidgetTree.WBP_TalkWindow_C.WidgetTree.Text_Name";
const activeWindows = new Set();
let speakerWindow = NULL;
let speaker = "";

function sendDialogue(thiz) {
    const body = thiz.add(0x588).readFTextStringUE5();
    const showSpeaker = !ui.config.hideSpeakerNames && speaker && thiz.equals(speakerWindow);
    genericHandler(showSpeaker ? `${speaker}\n${body}` : body);
}

// The VM wrapper tail-calls native Reflect, which also runs for preloaded pages.
const reflect = UE.findFunction("/Script/mucha.CPP_WBP_TalkWindow:Reflect");
const nativeReflect = ptr(Instruction.parse(reflect.add(0x15)).opStr);
Interceptor.attach(nativeReflect, {
    onEnter(args) {
        this.thiz = args[0];
    },
    onLeave() {
        const { thiz } = this;
        if (activeWindows.has(thiz.toString())) {
            sendDialogue(thiz);
        }
    }
});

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
        const { thiz } = this;
        const ctx = UE.getObjectFullName(thiz);
        if (!ctx.endsWith(".WBP_TalkEventLayout_C.WidgetTree.WBP_TalkEvent_Caption_telop_C") &&
            !ctx.endsWith(".WBP_TalkEventLayout_C.WidgetTree.WBP_TalkWindow_C") &&
            !ctx.endsWith(".WBP_Chat_C.WidgetTree.WBP_ChatWindow_C") &&
            !ctx.endsWith(".WBP_TalkEventLayout_C.WidgetTree.WBP_TalkEvent_Caption_OP_C") &&
            !ctx.endsWith(".WBP_TalkEventLayout_C.WidgetTree.WBP_TalkEvent_Caption_C") &&
            !ctx.endsWith(".WBP_Btl_UnitUILayout_C:DelaySetEntyVM") &&
            !ctx.endsWith(".WBP_Btl_UnitUILayout_C:SetCPP_VM_Battle")
        ) {
            shouldLogUI() && logUI("TalkWindow:HandleOpenAnimationFinished", ctx, thiz.add(0x588));
            return;
        }
        activeWindows.add(thiz.toString());
        sendDialogue(thiz);
    }
});

UE.setHook("/Script/UMG.TextBlock:SetText", {
    onEnter(args) {
        this.thiz = args[0];
        shouldLogUI() && hookNativeLogger(this.thiz);
    },
    onLeave() {
        const { thiz } = this;
        const ctx = UE.getObjectFullName(thiz);
        if (ctx.endsWith(speakerContext)) {
            speakerWindow = thiz.add(0x20).readPointer().add(0x20).readPointer();
            speaker = thiz.add(0x188).readFTextStringUE5();
            return;
        }
        if (ui.config.dialogueOnly) {
            return;
        }
        let handler;
        if (ctx.endsWith(".WBP_ChapterBegin_C.WidgetTree.WBP_ChapterTitle.WidgetTree.Text_ChapterNo") ||
            ctx.endsWith(".WBP_ChapterBegin_C.WidgetTree.WBP_ChapterTitle.WidgetTree.Text_ChapterName")) {
            handler = chapterHandler;
        } else if (ctx.endsWith(".WBP_TitleLayout_C.WidgetTree.CommonTextBlock") ||
            ctx.endsWith(".WBP_EquipDetail.WidgetTree.Text_Description")
        ) {
            handler = scrollHandler;
        } else if (ctx.endsWith(".WBP_TutorialLayout_C.WidgetTree.WBP_Tutorial.WidgetTree.Text_Title")) {
            handler = genericHandler;
        } else {
            return;
        }
        handler(thiz.add(0x188).readFTextStringUE5());
    }
});

UE.setHook("/Script/UMG.RichTextBlock:SetText", {
    onEnter(args) {
        this.thiz = args[0];
    },
    onLeave() {
        if (ui.config.dialogueOnly) {
            return;
        }
        const { thiz } = this;
        const ctx = UE.getObjectFullName(thiz);
        const field = thiz.add(0x188);
        const isSkill = ctx.endsWith(".WBP_BattleLayout_C.WidgetTree.WBP_Btl_SkillMsg.WidgetTree.Text") ||
            ctx.endsWith(".WBP_Tooltip.WidgetTree.WBP_Tooltip_Skill_C.WidgetTree.Text_Description");
        if (!isSkill &&
            !ctx.endsWith(".WBP_TutorialLayout_C.WidgetTree.WBP_Tutorial.WidgetTree.Text_Description") &&
            !ctx.endsWith(".WBP_DialogChoiceEntry_C.WidgetTree.Text") &&
            !ctx.endsWith(".WBP_DialogLayout_C.WidgetTree.WBP_DialogBox.WidgetTree.Text_Message")
        ) {
            shouldLogUI() && logUI("RichTextBlock:SetText", ctx, field);
            return;
        }
        const body = field.readFTextStringUE5().replace(/<IA\s+tag="[^"]+"\s*\/>/g, "▢");
        isSkill ? scrollHandler(body) : genericHandler(body);
    }
});

function shouldLogUI() {
    return ui.config.debugLogs && !ui.config.dialogueOnly;
}

const setters = new Set();
function hookNativeLogger(thiz) {
    const setter = thiz.readPointer().add(0x358).readPointer();
    if (setters.has(setter.toString())) {
        return;
    }
    setters.add(setter.toString());
    Interceptor.attach(setter, {
        onEnter(args) {
            shouldLogUI() && logUI("TextBlock:SetText native", UE.getObjectFullName(args[0]), args[1]);
        }
    });
}

function logUI(source, ctx, field) {
    if (ui.config.hideSpeakerNames && ctx.endsWith(speakerContext)) {
        return;
    }
    const text = field.readFTextStringUE5();
    if (!text) {
        return;
    }
    console.warn(`[${source}] ctx:${JSON.stringify(ctx)}`);
    console.warn(`[${source}] ctxStr:${JSON.stringify(text)}\n`);
}

trans.replace(text => text
    .replace(/<text\s+color="[^"]+">([\s\S]*?)<\/>/g, "$1")
    .replace(/\r\n?/g, "\n")
    .replace(/^\{MapName\}(.+)\n(.+\n.+)\n(.+\1)$/gm, "$3\n$2").trim() || null);