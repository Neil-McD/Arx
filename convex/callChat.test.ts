import { describe, expect, test } from "vitest";
import { formatCallChatForModel, parseRealtimeKitChatExport } from "../shared/callChat";

describe("shared/callChat", () => {
  test("reads the RealtimeKit CSV chat dump by header, keeping public text messages", () => {
    const csv = [
      "id,participantId,sessionId,meetingId,displayName,pinned,isEdited,payloadType,payload,createdAt",
      'm2,p2,s1,mt1,Priya,false,false,TEXT_MESSAGE,"Can we record pod calls, too?",2026-12-04T18:21:40.000Z',
      'm1,p1,s1,mt1,Maya,false,false,TEXT_MESSAGE,"Here\'s the event:\nhttps://www.polynet.ai/c/builders/events",2026-12-04T18:18:02.000Z',
      "m3,p3,s1,mt1,Jordan,false,false,IMAGE_MESSAGE,https://img.example/x.png,2026-12-04T18:22:00.000Z",
      'm4,p1,s1,mt1,Maya,false,false,TEXT_MESSAGE,"   ",2026-12-04T18:23:00.000Z',
    ].join("\n");
    const messages = parseRealtimeKitChatExport(csv);
    expect(messages.map((m) => m.name)).toEqual(["Maya", "Priya"]);
    expect(messages[0]!.text).toBe("Here's the event:\nhttps://www.polynet.ai/c/builders/events");
    expect(messages[0]!.at_ms).toBe(Date.parse("2026-12-04T18:18:02.000Z"));
    expect(messages[1]!.text).toBe("Can we record pod calls, too?");
  });

  test("reads a JSON export and drops private messages", () => {
    const json = JSON.stringify({
      messages: [
        { type: "text", displayName: "Neil", message: "Welcome everyone", timeMs: 1796407200000 },
        { type: "text", displayName: "Sam", message: "just to you", timeMs: 1796407260000, targetUserIds: ["u1"] },
        { type: "file", displayName: "Sam", name: "deck.pdf", link: "https://x", timeMs: 1796407300000 },
      ],
    });
    const messages = parseRealtimeKitChatExport(json);
    expect(messages).toEqual([{ at_ms: 1796407200000, name: "Neil", text: "Welcome everyone" }]);
  });

  test("formats chat for the recap model as [mm:ss] lines from the call start", () => {
    const start = Date.parse("2026-12-04T18:00:00.000Z");
    const text = formatCallChatForModel(
      [{ at_ms: start + 65_000, name: "Maya", text: "line one\nline two" }],
      start,
    );
    expect(text).toBe("[01:05] Maya: line one line two");
  });

  test("returns nothing for an empty or header-only export", () => {
    expect(parseRealtimeKitChatExport("")).toEqual([]);
    expect(parseRealtimeKitChatExport("id,displayName,payloadType,payload,createdAt\n")).toEqual([]);
  });
});
