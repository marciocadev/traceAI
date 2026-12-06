import { beforeEach, describe, expect, it } from "vitest";
import { layoutKey, loadPositions, savePositions, withPositions } from "./layout";
import { parsePref, resolveDark } from "./theme";

const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  globalThis.localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  } as Storage;
});

describe("hand-placed node positions", () => {
  it("override the automatic layout only for the nodes the user moved", () => {
    const nodes = [{ id: "R1", position: { x: 0, y: 0 } }, { id: "R2", position: { x: 300, y: 0 } }];
    expect(withPositions(nodes, { R2: { x: 10, y: 400 } })).toEqual([{ id: "R1", position: { x: 0, y: 0 } }, { id: "R2", position: { x: 10, y: 400 } }]);
  });

  it("are kept per project, and cleared when empty", () => {
    savePositions("p1", { R1: { x: 1, y: 2 } });
    expect(loadPositions("p1")).toEqual({ R1: { x: 1, y: 2 } });
    expect(loadPositions("p2")).toEqual({});
    savePositions("p1", {});
    expect(store.has(layoutKey("p1"))).toBe(false);
  });

  it("ignore corrupt or hand-edited storage", () => {
    store.set(layoutKey("p"), "{not json");
    expect(loadPositions("p")).toEqual({});
    store.set(layoutKey("p"), JSON.stringify({ R1: { x: "a", y: 1 }, R2: null, R3: { x: 5, y: 6 } }));
    expect(loadPositions("p")).toEqual({ R3: { x: 5, y: 6 } });
  });
});

describe("theme", () => {
  it("follows the OS only while the choice is 'system'", () => {
    expect(resolveDark("system", true)).toBe(true);
    expect(resolveDark("system", false)).toBe(false);
    expect(resolveDark("light", true)).toBe(false);
    expect(resolveDark("dark", false)).toBe(true);
  });

  it("falls back to 'system' for anything unknown", () => {
    expect(parsePref("dark")).toBe("dark");
    expect(parsePref(null)).toBe("system");
    expect(parsePref("purple")).toBe("system");
  });
});

import { detectOS, titleBar } from "./platform";

describe("window chrome per OS", () => {
  it("reads the OS from each platform's webview user agent", () => {
    expect(detectOS("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)")).toBe("macos");
    expect(detectOS("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0")).toBe("windows");
    expect(detectOS("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)")).toBe("linux");
  });

  it("overlays the header with the traffic lights only on macOS; elsewhere the native bar is used as is", () => {
    expect(titleBar("linux")).toEqual({ overlay: false });
    expect(titleBar("windows")).toEqual({ overlay: false });
    expect(titleBar("macos")).toEqual({ overlay: true });
  });
});
