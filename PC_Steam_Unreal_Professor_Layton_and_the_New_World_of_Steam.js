// ==UserScript==
// @name         Professor Layton and the New World of Steam
// @version      1.0.0
// @author       blakedgross
// @description  Steam
// * LEVEL-5
//
// https://store.steampowered.com/app/3384600/
// ==/UserScript==

const UE = require("./libUnrealEngine.js");
const { getObjectFullName } = UE;

const handlerLine = trans.send((s) => s, "250+");

// UITextBase (WBP_UIText_C) -> CustomText (UTextBlock)
const OFFSET_CUSTOM_TEXT = 0x350;
// UTextBlock / URichTextBlock -> Text (FText)
const OFFSET_TEXT = 0x1a0;
// FText -> ITextData: display FString { TCHAR* Data; int32 Num (incl. null); int32 Max } at +0x20
// (UE5 layout; libUnrealEngine's readFTextString() hardcodes UE4 ITextData offsets, so it is not used here)
const OFFSET_TEXTDATA_STRING = 0x20;

function readFText(address) {
    try {
        const textData = address.readPointer();
        if (textData.isNull() === true) return "";
        const fstr = textData.add(OFFSET_TEXTDATA_STRING);
        const data = fstr.readPointer();
        const num = fstr.add(Process.pointerSize).readS32();
        if (data.isNull() === true || num <= 1) return "";
        return data.readUtf16String(num - 1);
    }
    catch {
        // ITextData subclass without an FString at +0x20
        return "";
    }
}

function readUIText(uiText) {
    const customText = uiText.add(OFFSET_CUSTOM_TEXT).readPointer();
    return customText.isNull() === true ? "" : readFText(customText.add(OFFSET_TEXT));
}

function readRichText(richText) {
    return readFText(richText.add(OFFSET_TEXT));
}

const ENTITIES = { quot: "\"", lt: "<", gt: ">", amp: "&" };

// <text_align text="..."/> -> text; <ruby text="furigana">base</> -> base; drop <img/> and other tags
function clean(s) {
    return s.replace(/<text_align text="([^"]*)"[^>]*\/>/g, "$1")
        .replace(/<[^>]*>/g, "")
        .replace(/&(quot|lt|gt|amp);/g, (_, e) => ENTITIES[e])
        .trim();
}

const TALK_NAME = "TalkWindowView.WidgetTree.NameText";
const TALK_TEXT = "TalkWindowView.WidgetTree.TalkText";
const SUBTITLE = "CutsceneSubtitles.WidgetTree.furiganaTextPanel.WBP_FuriganaRichTextBox_C.WidgetTree.richText";
const QUIZ_TITLE = "WBP_QuizUI_C.WidgetTree.furigana_quizTitle.WidgetTree.Text";
// typewriter copy of TALK_TEXT; furigana reading labels;
// talk/cutscene control guides (auto, pause, log, skip, quick save), set while hidden
const IGNORED = [
    "TalkWindowView.WidgetTree.furigana.", "canvas_furigana",
    ".WidgetTree.UIText_Auto", ".WidgetTree.UIText_Pause", ".WidgetTree.UIText_GuidePause",
    ".WidgetTree.UIText_Log", ".WidgetTree.UIText_Skip", ".WidgetTree.UIText_QuickSave",
];
const NUMERIC = /^[\s\d０-９.,:：\/／%％+\-×]+$/;

// All other UI text (puzzles, hints, menus, dialogs, locations, quest/journal entries) is collected:
// widgets set a block one line at a time, furigana text boxes reveal a line in segments
// ("全", "全ての", "条件", "全ての条件を", ...), and the whole sequence may be replayed.
// Distinct values are collected per widget path; on flush, values contained in another value
// (segments, partial reveals) are dropped, and a block identical to the last one sent for the same
// widget path (e.g. the pause label on every conversation) is skipped.
// Everything set until the UI stops updating (500 ms) is sent as one message.
const pending = new Map();
const lastBlock = new Map();

const flush = trans.send(() => {
    const blocks = [];
    for (const [ctx, values] of pending) {
        const all = [...values];
        const block = all.filter(s => all.some(other => other !== s && other.includes(s)) === false).join("\n");
        if (lastBlock.get(ctx) === block) continue;
        lastBlock.set(ctx, block);
        if (blocks.includes(block) === true) continue;
        if (ctx.endsWith(QUIZ_TITLE) === true) blocks.unshift(block);
        else blocks.push(block);
    }
    pending.clear();
    return blocks.length !== 0 ? blocks.join("\n\n") : null;
}, 500);

function collect(ctx, s) {
    if (NUMERIC.test(s) === true) return;
    let values = pending.get(ctx);
    if (values === undefined) {
        values = new Set();
        pending.set(ctx, values);
    }
    values.add(s);
    flush();
}

// name set for the next talk line; "" once it has been sent
let pendingName = "";
let lastSubtitle = "";

// ctx is already filtered against IGNORED (hookSetText)
function onText(ctx, raw) {
    // talk window: the name is set when a bubble / speaker starts; each line of the bubble is set
    // once, fully revealed. The name is sent with the first line only.
    if (ctx.endsWith(TALK_NAME) === true) {
        pendingName = clean(raw);
        return;
    }

    const s = clean(raw);
    if (s === "") return;
    if (ctx.endsWith(TALK_TEXT) === true) {
        handlerLine(pendingName === "" ? s : pendingName + "\n" + s);
        pendingName = "";
    }
    // cutscene subtitles: one full line per call
    else if (ctx.endsWith(SUBTITLE) === true) {
        if (s === lastSubtitle) return;
        lastSubtitle = s;
        handlerLine(s);
    }
    else {
        collect(ctx, s);
    }
}

function hookSetText(fnName, readText) {
    UE.setHook(fnName, {
        onEnter(args) {
            this.thiz = args[0];
        },
        onLeave() {
            const ctx = getObjectFullName(this.thiz);
            // skip ignored widgets before reading their text
            if (IGNORED.some(x => ctx.includes(x)) === true) return;
            onText(ctx, readText(this.thiz));
        }
    });
}

hookSetText("/Script/L5LT_UE.UITextBase:SetText", readUIText);
hookSetText("/Script/UMG.RichTextBlock:SetText", readRichText);
