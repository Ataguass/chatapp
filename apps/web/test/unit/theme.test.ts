import { deepEqual, equal } from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { parseTheme, themeBootstrap, themeStorageKey } from "../../lib/theme.ts";

test("validates saved appearance preferences", () => {
  deepEqual(["light", "dark", "system", "", null, "{bad}"].map(parseTheme),
    ["light", "dark", "system", "system", "system", "system"]);
});

test("sets an explicit theme before the body and leaves system mode to CSS", () => {
  for (const [saved, expected] of [["dark", "dark"], ["light", "light"], ["system", undefined], ["x", undefined]]) {
    const dataset: { theme?: string } = {};
    runInNewContext(themeBootstrap, {
      document: { documentElement: { dataset } },
      localStorage: { getItem: (key: string) => { equal(key, themeStorageKey); return saved; } },
    });
    equal(dataset.theme, expected);
  }
  runInNewContext(themeBootstrap, { localStorage: { getItem: () => { throw new Error("unavailable"); } } });
});
