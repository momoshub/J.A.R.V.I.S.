import { describe, expect, test } from "bun:test";
import { languageNote, threadLanguage } from "../../src/domain/threadLanguage.ts";

describe("threadLanguage", () => {
  test("a Vietnamese thread is named", () => {
    expect(threadLanguage(["Anh ơi, em cần deploy bản mới lên production", "Được rồi, em chờ kết quả nhé"])).toBe("vi");
  });

  test("an English thread is not", () => {
    expect(threadLanguage(["Please promote the backend to production", "Thanks, waiting for the result"])).toBeUndefined();
  });

  test("plain accented Latin (French, Spanish) is not Vietnamese", () => {
    expect(threadLanguage(["Peux-tu déployer la version à l'étape suivante, s'il te plaît ?", "Está listo, gracias por la ayuda"])).toBeUndefined();
  });

  test("only the recent messages count, and the older English does not outvote them", () => {
    const old = Array.from({ length: 10 }, () => "Please check the build status for me");
    const recent = Array.from({ length: 6 }, () => "Em kiểm tra giúp anh kết quả build nhé");
    expect(threadLanguage([...old, ...recent])).toBe("vi");
  });

  test("a short mixed Vietnamese message may go undetected and falls back to the generic rule", () => {
    expect(threadLanguage(["Anh ơi, deploy production giúp em nhé"])).toBeUndefined();
  });

  test("too little text says nothing", () => {
    expect(threadLanguage([])).toBeUndefined();
    expect(threadLanguage(["ok", "   "])).toBeUndefined();
  });

  test("the note names Vietnamese, or falls back to the thread's own language", () => {
    expect(languageNote("vi")).toContain("Vietnamese");
    expect(languageNote(undefined)).toContain("language of the thread");
  });
});
