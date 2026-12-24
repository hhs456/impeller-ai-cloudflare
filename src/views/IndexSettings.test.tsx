import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { IndexSettings } from "./IndexSettings";

const workspaces = [{ id: "first", name: "個人" }, { id: "other", name: "專案" }];

describe("index workspace selection", () => {
  it.each([["", "first"], ["removed", "first"], ["other", "other"]])(
    "selects the available workspace when opened from %s", (initialId, selected) => {
      const html = renderToStaticMarkup(<IndexSettings workspaces={workspaces} initialId={initialId} credentialReady />);
      expect(html).toContain('value="' + selected + '" selected=""');
      expect(html).toContain("個人");
      expect(html).toContain("專案");
      expect(html).toContain("本機索引");
    });
  it("gives creation guidance without a workspace", () => {
    const html = renderToStaticMarkup(<IndexSettings workspaces={[]} initialId="" credentialReady={false} />);
    expect(html).toContain("建立工作區");
    expect(html).not.toContain("<select");
  });
});
