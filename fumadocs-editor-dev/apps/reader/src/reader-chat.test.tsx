// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("./desktop", () => ({
  desktopApi: () => ({
    getReaderApiConfig: async () => ({ bridgeUrl: "http://bridge", bridgeCapabilityToken: "capability" }),
  }),
}));
vi.mock("./chat-client", () => ({
  approvePermission: vi.fn(),
  cancelRun: vi.fn(),
  createAgentRequest: vi.fn(),
  streamAgent: async (_config: unknown, _request: unknown, _signal: AbortSignal, onEvent: (event: { type: string; delta?: string }) => void) => {
    onEvent({ type: "TEXT_MESSAGE_CONTENT", delta: "# Summary\n\n- **Important** [guide](https://example.com)\n\n```ts\nconst value = 1;\n```" });
    onEvent({ type: "RUN_FINISHED" });
  },
}));

import { ReaderChat } from "./reader-chat";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

it("renders streamed agent replies as GFM Markdown", async () => {
  await act(async () => {
    root.render(<ReaderChat open onClose={() => {}} context={{ docId: "book", sectionId: "chapter", title: "Chapter", outline: ["Chapter"], selection: null }} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    (Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Summarize this section") as HTMLButtonElement).click();
  });
  await act(async () => {
    container.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });

  const response = container.querySelector(".reader-chat-markdown")!;
  expect(response.querySelector("h1")?.textContent).toBe("Summary");
  expect(response.querySelector("li strong")?.textContent).toBe("Important");
  expect(response.querySelector('a[href="https://example.com"]')?.textContent).toBe("guide");
  expect(response.querySelector("pre code")?.textContent).toContain("const value = 1;");
});

it("resizes the embedded pane with its accessible separator", async () => {
  await act(async () => {
    root.render(<ReaderChat open onClose={() => {}} context={{ docId: "book", sectionId: "chapter", title: "Chapter", outline: ["Chapter"], selection: null }} />);
  });
  const pane = container.querySelector(".reader-chat") as HTMLElement;
  const resizer = container.querySelector('[aria-label="Resize agent chat"]') as HTMLDivElement;
  expect(resizer.getAttribute("aria-valuenow")).toBe("420");
  await act(async () => resizer.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
  expect(resizer.getAttribute("aria-valuenow")).toBe("436");
  expect(pane.style.getPropertyValue("--reader-chat-width")).toBe("436px");
});
