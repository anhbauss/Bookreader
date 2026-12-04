// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MarkdownArticle } from "./markdown";
import savedTransmissionLine from "./fixtures/omp-transmission-line.md?raw";

describe("OMP transmission-line rendering regression", () => {
  it.each([
    String.raw`Có sóng phản xạ từ tải về nguồn; hệ số phản xạ là \frac{Z_L-Z_0}{Z_L+Z_0}.`,
    String.raw`Vì điện áp và dòng phụ thuộc vào \lambda, sóng đứng xuất hiện.`,
    String.raw`Z_L\ne Z_0
Có sóng phản xạ từ tải về nguồn; hệ số là \frac{Z_L-Z_0}{Z_L+Z_0}.`,
    String.raw`| Nội dung | Giải thích |
| --- | --- |
| Phản xạ | Có sóng phản xạ với hệ số \frac{Z_L-Z_0}{Z_L+Z_0}. |`,
  ])("preserves Vietnamese prose: %s", (source) => {
    const html = renderToStaticMarkup(<MarkdownArticle source={source} />);
    expect(html).not.toContain("math-pending");
    expect(html).not.toContain("math-display");
    expect(new DOMParser().parseFromString(html, "text/html").body.textContent).toContain(source.includes("Vì") ? "Vì điện áp và dòng" : "Có sóng phản xạ");
  });

  it("still renders explicitly delimited Vietnamese formula labels", () => {
    const html = renderToStaticMarkup(<MarkdownArticle source={String.raw`$\text{điện áp} = V$`} />);
    expect(html).toContain("math-pending");
  });

  it("renders the bare mismatch equation as math without swallowing following prose", () => {
    const html = renderToStaticMarkup(<MarkdownArticle source={String.raw`Z_L\ne Z_0

Có sóng phản xạ từ tải về nguồn.`} />);
    const document = new DOMParser().parseFromString(html, "text/html");
    expect(document.querySelectorAll(".katex-display")).toHaveLength(1);
    expect(document.querySelector("p")?.textContent).toBe("Có sóng phản xạ từ tải về nguồn.");
    expect(document.querySelector(".math-display")?.textContent).not.toContain("Có sóng");
  });
});

it("preserves every prose paragraph in the actual saved OMP response", () => {
  const html = renderToStaticMarkup(<MarkdownArticle source={savedTransmissionLine} />);
  const document = new DOMParser().parseFromString(html, "text/html");
  expect(document.querySelectorAll(".katex-display, .math-pending")).toHaveLength(6);
  for (const formula of document.querySelectorAll(".math-display, .math-inline, .math-pending")) {
    expect(formula.textContent).not.toMatch(/Hệ quả|Trên đường truyền|Điện áp và dòng|Các trường hợp/);
  }
  expect(document.querySelectorAll("li")).toHaveLength(9);
  expect(document.body.textContent).toContain("Cả hai đều phản xạ toàn phần");
});
