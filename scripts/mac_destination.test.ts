import { describe, expect, it } from "vitest";
import { macDestination } from "../apps/web/src/auth/macDestination";

function read(path: string) {
  return macDestination(new URL(path, "https://www.polynet.ai"));
}

describe("Mac browser destinations", () => {
  it.each([
    "/c/my-group/chat", "/c/my-group/chat/general/root_1", "/c/my-group/chat/other",
    "/c/my-group/home/talk", "/c/my-group/knowledge/course-id/lesson-id",
    "/c/my-group/events/event", "/c/my-group/events/event_1798941300000",
    "/settings/account", "/?dm=inbox", "/?dm=personal_ada",
  ])("retains only the member destination for %s", path => {
    expect(read(path + "#mac")).toBe(path);
    expect(read(path)).toBeNull();
    expect(read(path + (path.includes("?") ? "&" : "?") + "error=cancelled#mac")).toBeNull();
  });
  it.each([
    "/", "/login", "/c/my-group", "/c/my-group/settings/app", "/oauth/authorize",
    "/settings/account?returnTo=//elsewhere", "/c/my-group/chat?checkout=1",
    "/c/my-group/chat/general/a%2Fb", "/c/my-group/events/a/b", "/c/my-group/call",
    "/?dm=one&dm=two", "/?dm=//elsewhere", "/?dm=", "/?dm=a%23b",
  ])("leaves unrelated routes and extra parameters alone for %s", path => {
    expect(read(path + "#mac")).toBeNull();
  });
});
