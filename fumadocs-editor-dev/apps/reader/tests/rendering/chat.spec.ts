import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
const savedTransmissionLine = readFileSync(new URL("../../src/fixtures/omp-transmission-line.md", import.meta.url), "utf8");

const literalCode = String.raw`\[x = \frac{1}{2}\]`;
const response = [
  "# OMP response", "Readable paragraph with `inline code`.",
  "```python\nprint('hello')\n```",
  "```text\nPlain text stays readable\n```",
  "```tex\n" + literalCode + "\n```",
  String.raw`Có sóng phản xạ từ tải về nguồn; hệ số phản xạ là \frac{Z_L-Z_0}{Z_L+Z_0}.`,
  "Math: $E=mc^2$.", String.raw`\[ y = \sum_{i=1}^{n} x_i \]`,
  String.raw`[ K = \begin{bmatrix} 1 & 0 \\ 0 & 1 \end{bmatrix} ]`,
  "| Column | Value |\n| --- | --- |\n| Example | " + "long_value_".repeat(25) + " |",
  "A long link: https://example.com/" + "segment/".repeat(60),
].join("\n\n");

for (const theme of ["dark", "light", "paper"]) {
  for (const width of [300, 420, 640]) {
    test(`${theme}, chat width ${width}: source integrity, contrast and overflow`, async ({ page }, testInfo) => {
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await sendResponse(page, response, theme, width);
      const reply = page.locator(".reader-chat-markdown");
      await expect(reply.locator("pre code")).toHaveCount(3);
      const diagnostics = await reply.evaluate(root => {
        const background = getComputedStyle(root.closest(".reader-chat")!).backgroundColor;
        const style = (selector: string) => {
          const element = root.querySelector(selector)!;
          const computed = getComputedStyle(element);
          return { color: computed.color, background: computed.backgroundColor, width: element.clientWidth, scrollWidth: element.scrollWidth };
        };
        const feed = root.closest(".reader-chat-feed")!;
        return { background, heading: style("h1"), text: style("p"), code: style("pre code.hljs"), plain: style("code.language-text"), plainPre: style(".code-block:has(.language-text) pre"), feed: { width: feed.clientWidth, scrollWidth: feed.scrollWidth } };
      });
      await testInfo.attach("computed-rendering.json", { body: JSON.stringify(diagnostics, null, 2), contentType: "application/json" });
      // Check each independently so one rendering defect cannot conceal another.
      expect.soft(await reply.locator("code.language-tex").textContent(), "Markdown preprocessing must preserve literal code").toBe(literalCode + "\n");
      expect.soft(diagnostics.heading.color, "Heading must follow the active reader theme").toBe(diagnostics.text.color);
      expect.soft(diagnostics.feed.scrollWidth, "Wide tables and links must scroll locally without clipping the conversation").toBeLessThanOrEqual(diagnostics.feed.width + 1);
      expect.soft(diagnostics.plain.color).toBe("rgb(17, 17, 17)");
      expect.soft(diagnostics.plainPre.background).toBe("rgb(255, 255, 255)");
      expect.soft(await reply.locator(".math-display, .math-inline, .math-pending").allTextContents(), "Vietnamese prose must stay outside the math renderer").not.toEqual(expect.arrayContaining([expect.stringContaining("Có sóng phản xạ")]));
      await expect(reply.locator(".katex-display")).toHaveCount(2);
      await expect(reply.locator(".math-error")).toHaveCount(0);
      expect(errors).toEqual([]);
    });
  }
}

async function sendResponse(page: Page, source: string, theme: string, width: number) {
  await page.route("**/mock-bridge/agent", async route => {
    const events = [
      { type: "RUN_STARTED" },
      ...Array.from({ length: Math.ceil(source.length / 19) }, (_, i) => ({ type: "TEXT_MESSAGE_CONTENT", delta: source.slice(i * 19, (i + 1) * 19) })),
      { type: "RUN_FINISHED" },
    ];
    await route.fulfill({ contentType: "text/event-stream", body: events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") });
  });
  await page.goto(`/tests/rendering/?theme=${theme}&width=${width}`);
  await page.getByRole("textbox", { name: "Message OMP" }).fill("Render diagnostic response");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("Response complete", { exact: true })).toBeVisible();
}

for (const theme of ["dark", "light", "paper"]) {
  test(`${theme}: actual saved transmission-line response`, async ({ page }, testInfo) => {
    await sendResponse(page, savedTransmissionLine, theme, 420);
    const reply = page.locator(".reader-chat-markdown");
    await expect(reply.locator(".math-display:not(.math-inline)")).toHaveCount(6);
    await expect(reply.locator(".math-pending, .math-error")).toHaveCount(0);
    await expect(reply.locator("li")).toHaveCount(9);
    for (const formula of await reply.locator(".math-display").allTextContents()) {
      expect(formula).not.toMatch(/Hệ quả|Trên đường truyền|Điện áp và dòng|Các trường hợp/);
    }
    await expect(reply).toContainText("Cả hai đều phản xạ toàn phần");
    await testInfo.attach("saved-response.png", { body: await page.screenshot(), contentType: "image/png" });
  });
}
