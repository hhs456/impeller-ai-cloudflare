import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PublicWelcomeView } from "./PublicWelcomeView";

describe("PublicWelcomeView", () => {
  it("uses the shared welcome content and branded logo without private workspace data", () => {
    const html = renderToStaticMarkup(<PublicWelcomeView />);

    expect(html).toContain("讓想法");
    expect(html).toContain("Markdown 正本");
    expect(html).toContain("有脈絡的 AI 對話");
    expect(html).toContain("資料帶得走");
    expect(html).toContain("class=\"logo-plate\"");
    expect(html).toContain("class=\"logo-blades\"");
    expect(html).toContain("https://impeller-ai.tinkerpump.workers.dev/");
    expect(html).not.toContain("home-workspace-card");
    expect(html).not.toContain("/api/");
  });
});
