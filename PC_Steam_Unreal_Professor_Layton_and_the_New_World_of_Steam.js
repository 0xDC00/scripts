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

// UITextBase (WBP_UIText_C) -> CustomText (UTextBlock) -> Text (FText)
const OFFSET_CUSTOM_TEXT = 0x350;
const OFFSET_TEXTBLOCK_TEXT = 0x1a0;
// FText -> ITextData: display FString { TCHAR* Data; int32 Num (incl. null); int32 Max } at +0x20
const OFFSET_TEXTDATA_STRING = 0x20;

function readText(uiText) {
    const textData = uiText.add(OFFSET_CUSTOM_TEXT).readPointer().add(OFFSET_TEXTBLOCK_TEXT).readPointer();
    if (textData.isNull() === true) return "";
    const data = textData.add(OFFSET_TEXTDATA_STRING).readPointer();
    const num = textData.add(OFFSET_TEXTDATA_STRING + 8).readS32();
    if (data.isNull() === true || num <= 1) return "";
    return data.readUtf16String(num - 1);
}

let lastName = "";

// the speaker name is only set when it changes; the line is set once, fully revealed
UE.setHook("/Script/L5LT_UE.UITextBase:SetText", {
    onEnter(args) {
        this.thiz = args[0];
    },
    onLeave() {
        const ctx = getObjectFullName(this.thiz);
        if (ctx.endsWith("TalkWindowView.WidgetTree.NameText") === true) {
            lastName = readText(this.thiz);
        }
        else if (ctx.endsWith("TalkWindowView.WidgetTree.TalkText") === true) {
            const s = readText(this.thiz).replace(/<[^>]*>/g, "").trim();
            if (s === "") return;
            handlerLine(lastName === "" ? s : lastName + "\n" + s);
        }
        // else console.warn(JSON.stringify(ctx) + " " + JSON.stringify(readText(this.thiz)));
    }
});
