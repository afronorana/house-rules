// Reads the last turn from the session transcript: the person's last message, and what Claude
// replied. Only text: tool calls and tool output are skipped.
import { readFileSync, existsSync } from "node:fs";
function textOf(content) {
    if (typeof content === "string")
        return { text: content, toolResult: false };
    if (!Array.isArray(content))
        return { text: "", toolResult: false };
    let text = "";
    let toolResult = false;
    for (const part of content) {
        if (part?.type === "text" && typeof part.text === "string")
            text += part.text + "\n";
        if (part?.type === "tool_result")
            toolResult = true;
    }
    return { text, toolResult };
}
/** Strips what Claude Code adds around a prompt: reminders, command wrappers. */
function personText(t) {
    return t
        .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
        .replace(/<(?:command-[\w-]+|local-command-[\w-]+)>[\s\S]*?<\/(?:command-[\w-]+|local-command-[\w-]+)>/g, "")
        .trim();
}
export function lastTurn(path, lastAssistant) {
    const turn = { user: "", assistant: lastAssistant || "" };
    if (!path || !existsSync(path))
        return turn;
    let lines;
    try {
        lines = readFileSync(path, "utf8").split("\n");
    }
    catch {
        return turn;
    }
    const assistantParts = [];
    for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].trim())
            continue;
        let e;
        try {
            e = JSON.parse(lines[i]);
        }
        catch {
            continue;
        }
        if (e.isSidechain)
            continue;
        if (e.type === "assistant") {
            const { text } = textOf(e.message?.content);
            if (text.trim())
                assistantParts.unshift(text);
        }
        else if (e.type === "user" && !e.isMeta) {
            const { text, toolResult } = textOf(e.message?.content);
            if (toolResult)
                continue;
            const t = personText(text);
            if (!t)
                continue;
            turn.user = t;
            break;
        }
    }
    if (!turn.assistant)
        turn.assistant = assistantParts.join("\n");
    else if (assistantParts.length)
        turn.assistant = assistantParts.join("\n");
    return turn;
}
