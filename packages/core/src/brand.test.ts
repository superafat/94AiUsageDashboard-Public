import { describe, expect, it } from "vitest";
import {
  APP_VERSION,
  PRODUCT_NAME_EN,
  PRODUCT_NAME_ZH,
  RELEASE_NOTES,
} from "./brand";

describe("canonical product brand identity", () => {
  it("defines canonical English product name exact as 94AiUsageDashboard (lowercase i)", () => {
    expect(PRODUCT_NAME_EN).toBe("94AiUsageDashboard");
    expect(PRODUCT_NAME_EN).not.toBe("94AIUsageDashboard");
    expect(PRODUCT_NAME_EN).not.toBe("94AiUseageDashboard");
    expect(PRODUCT_NAME_EN).toMatch(/^94AiUsageDashboard$/);
  });

  it("defines canonical Chinese product name exact as 蜂神榜 Ai 額度儀表板 (lowercase i)", () => {
    expect(PRODUCT_NAME_ZH).toBe("蜂神榜 Ai 額度儀表板");
    expect(PRODUCT_NAME_ZH).not.toBe("蜂神榜 AI 額度儀表板");
    expect(PRODUCT_NAME_ZH).not.toBe("AI 額度儀表板");
    expect(PRODUCT_NAME_ZH).toMatch(/^蜂神榜 Ai 額度儀表板$/);
  });

  it("defines current working app version as 0.1.5", () => {
    expect(APP_VERSION).toBe("0.1.5");
  });
});

describe("sanitized release note model", () => {
  it("lists published releases in both languages with the current release first", () => {
    expect(RELEASE_NOTES.map(({ version }) => version)).toEqual(["0.1.5", "0.1.3", "0.1.2"]);
    expect(RELEASE_NOTES[0]?.version).toBe(APP_VERSION);
    for (const entry of RELEASE_NOTES) {
      expect(entry.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(entry.highlights.length).toBeGreaterThan(0);
      expect(entry.english.highlights.length).toBeGreaterThan(0);
    }
    const latest = RELEASE_NOTES[0];
    if (!latest) throw new Error('Missing published release');
    expect(latest.date).toBe("2026-12-06");
    expect(latest.highlights.join(" ")).toMatch(/180 天|通知|配對|簽章/);
    expect(latest.highlights.join(" ")).not.toMatch(/iPhone|Android|推播通知設定/);
  });

  it("strictly sanitizes user-facing release notes from private internals and secrets", () => {
    const forbiddenPatterns = [
      { name: "git commit hash", regex: /\b[0-9a-f]{7,40}\b/i },
      { name: "PR identifier", regex: /\bPR\s*#?\d+\b|#\d+/i },
      { name: "Issue identifier", regex: /\bissue\s*#?\d+\b/i },
      { name: "private local path", regex: /(?:\/Users\/|\/home\/|\/private\/|\.worktrees)/i },
      { name: "token / secret shape", regex: /(?:AIza|ya29\.|gh[oprsu]_|1\/\/|ey[A-Za-z0-9_-]{20,})/ },
      { name: "email address", regex: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/ },
      { name: "raw HTML tag", regex: /<[^>]+>/ },
    ];

    for (const entry of RELEASE_NOTES) {
      const textsToScan = [
        entry.version,
        entry.title,
        entry.date,
        ...(entry.highlights ?? []),
        ...(entry.details ?? []),
        entry.english.title,
        ...entry.english.highlights,
        ...(entry.english.details ?? []),
      ];

      for (const text of textsToScan) {
        for (const { regex } of forbiddenPatterns) {
          expect(regex.test(text)).toBe(false);
        }
      }
    }
  });
});
