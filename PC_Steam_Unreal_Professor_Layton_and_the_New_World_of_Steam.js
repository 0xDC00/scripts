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
const OFFSET_TEXTDATA_STRING = 0x20;

function readFText(address) {
    const textData = address.readPointer();
    if (textData.isNull() === true) return "";
    const data = textData.add(OFFSET_TEXTDATA_STRING).readPointer();
    const num = textData.add(OFFSET_TEXTDATA_STRING + 8).readS32();
    if (data.isNull() === true || num <= 1) return "";
    return data.readUtf16String(num - 1);
}

function readUIText(uiText) {
    return readFText(uiText.add(OFFSET_CUSTOM_TEXT).readPointer().add(OFFSET_TEXT));
}

// <ruby text="furigana">base</> -> base; drop <img/> and other tags
function clean(s) {
    return s.replace(/<ruby[^>]*>(.*?)<\/>/g, "$1").replace(/<[^>]*>/g, "").trim();
}

// Puzzle widgets set a block one line at a time, furigana text boxes reveal a line in segments
// ("全", "全ての", "条件", "全ての条件を", ...), and the whole sequence may be replayed.
// Distinct values are collected per widget path; on flush, values contained in another value
// (segments, partial reveals) are dropped. The block is sent once the widgets stop updating.
const QUIZ_TITLE = "WBP_QuizUI_C.WidgetTree.furigana_quizTitle.WidgetTree.Text";
const QUIZ_RESULT = "WBP_QuizCorrect_C.WidgetTree.furiganaPanel_correct.WBP_FuriganaLTTextBox_C.WidgetTree.Text";
const QUIZ_QUESTION = "WBP_QuizUI_C.WidgetTree.furiganaPanel_quizText.WBP_FuriganaRichTextBox_C.WidgetTree.richText";
const pending = new Map();
let pendingTimer = null;

function collect(ctx, s) {
    if (s === "") return;
    let values = pending.get(ctx);
    if (values === undefined) {
        values = new Set();
        pending.set(ctx, values);
    }
    values.add(s);

    clearTimeout(pendingTimer);
    pendingTimer = setTimeout(flush, 500);
}

function flush() {
    pendingTimer = null;
    const blocks = [];
    for (const [ctx, values] of pending) {
        const all = [...values];
        const lines = all.filter(s => all.some(other => other !== s && other.includes(s)) === false);
        if (ctx.endsWith(QUIZ_TITLE) === true) blocks.unshift(lines.join("\n"));
        else blocks.push(lines.join("\n"));
    }
    pending.clear();
    if (blocks.length !== 0) handlerLine(blocks.join("\n\n"));
}

let lastName = "";
let lastSubtitle = "";

UE.setHook("/Script/L5LT_UE.UITextBase:SetText", {
    onEnter(args) {
        this.thiz = args[0];
    },
    onLeave() {
        const ctx = getObjectFullName(this.thiz);

        // talk window: the name is only set when the speaker changes; the line is set once, fully revealed
        if (ctx.endsWith("TalkWindowView.WidgetTree.NameText") === true) {
            lastName = readUIText(this.thiz);
        }
        else if (ctx.endsWith("TalkWindowView.WidgetTree.TalkText") === true) {
            const s = clean(readUIText(this.thiz));
            if (s === "") return;
            handlerLine(lastName === "" ? s : lastName + "\n" + s);
        }
        // puzzle title, puzzle result (correct / incorrect)
        else if (ctx.endsWith(QUIZ_TITLE) === true || ctx.endsWith(QUIZ_RESULT) === true) {
            collect(ctx, clean(readUIText(this.thiz)));
        }
        // else console.warn(JSON.stringify(ctx) + " " + JSON.stringify(readUIText(this.thiz)));
    }
});

UE.setHook("/Script/UMG.RichTextBlock:SetText", {
    onEnter(args) {
        this.thiz = args[0];
    },
    onLeave() {
        const ctx = getObjectFullName(this.thiz);

        // cutscene subtitles: one full line per call
        if (ctx.endsWith("CutsceneSubtitles.WidgetTree.furiganaTextPanel.WBP_FuriganaRichTextBox_C.WidgetTree.richText") === true) {
            const s = clean(readFText(this.thiz.add(OFFSET_TEXT)));
            if (s === "" || s === lastSubtitle) return;
            lastSubtitle = s;
            handlerLine(s);
        }
        // puzzle question
        else if (ctx.endsWith(QUIZ_QUESTION) === true) {
            collect(ctx, clean(readFText(this.thiz.add(OFFSET_TEXT))));
        }
        // else console.warn(JSON.stringify(ctx) + " " + JSON.stringify(readFText(this.thiz.add(OFFSET_TEXT))));
    }
});
