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
  getChatSession: vi.fn(async () => ({ threadId: "saved-thread", sectionId: "chapter", sectionTitle: "Chapter", title: "Saved question", createdAt: 1, updatedAt: 2, turnCount: 1, turns: [{ question: "Saved question", response: "Saved answer", error: null }] })),
  listChatSessions: vi.fn(async (_config: unknown, _docId: string, query = "") => query ? [] : [{ threadId: "saved-thread", sectionId: "chapter", sectionTitle: "Chapter", title: "Saved question", createdAt: 1, updatedAt: 2, turnCount: 1 }]),
  deleteChatSession: vi.fn(async () => {}),
  streamAgent: async (_config: unknown, _request: unknown, _signal: AbortSignal, onEvent: (event: { type: string; delta?: string }) => void) => {
    onEvent({ type: "TEXT_MESSAGE_CONTENT", delta: "# Summary\n\n- **Important** [guide](https://example.com)\n\n$E=mc^2$\n\n\\[ y = \\sum_{i,j} I_{i,j}K_{i,j} \\]\n\n[ K = \\begin{bmatrix} -1 & 0 & 1 \\\\ -1 & 0 & 1 \\\\ -1 & 0 & 1 \\end{bmatrix} ]\n\n```ts\nconst value = 1;\n```" });
    onEvent({ type: "RUN_FINISHED" });
  },
}));

import { listChatSessions } from "./chat-client";
import { ReaderChat } from "./reader-chat";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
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
  expect(response.querySelector(".katex")?.textContent).toContain("E=mc");
  expect(response.querySelectorAll(".katex-display")).toHaveLength(2);
});

it("keeps completed turns when the reader sends another question", async () => {
  await act(async () => {
    root.render(<ReaderChat open onClose={() => {}} context={{ docId: "book", sectionId: "chapter", title: "Chapter", outline: ["Chapter"], selection: null }} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  const send = async (question: string) => {
    await act(async () => {
      const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
      descriptor?.set?.call(textarea, question);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
  };

  await send("First question");
  await send("Second question");

  expect(Array.from(container.querySelectorAll(".reader-chat-user-turn p")).map((item) => item.textContent)).toEqual([
    "First question",
    "Second question",
  ]);
  expect(container.querySelectorAll(".reader-chat-markdown")).toHaveLength(2);
});

it("collapses a long sent prompt until the reader expands it", async () => {
  await act(async () => {
    root.render(<ReaderChat open onClose={() => {}} context={{ docId: "book", sectionId: "chapter", title: "Chapter", outline: ["Chapter"], selection: null }} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  const prompt = `Start ${"detail ".repeat(60)}End`;
  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  await act(async () => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
    descriptor?.set?.call(textarea, prompt);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    container.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });

  const question = container.querySelector(".reader-chat-user-turn p")!;
  const toggle = container.querySelector(".reader-chat-prompt-toggle") as HTMLButtonElement;
  expect(question.textContent).not.toBe(prompt);
  expect(question.textContent).toContain("…");
  expect(toggle.textContent).toBe("Show more");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");

  await act(async () => toggle.click());
  expect(question.textContent).toBe(prompt);
  expect(toggle.textContent).toBe("Show less");
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
});

it("restores a saved session and starts a fresh session", async () => {
  await act(async () => {
    root.render(<ReaderChat open onClose={() => {}} context={{ docId: "book", sectionId: "chapter", title: "Chapter", outline: ["Chapter"], selection: null }} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    (container.querySelector('[aria-label="Open chat history"]') as HTMLButtonElement).click();
    await Promise.resolve();
  });
  expect(container.textContent).toContain("Saved question");
  expect(container.textContent).toContain("Chapter");
  await act(async () => {
    (Array.from(container.querySelectorAll(".reader-chat-sessions li button")).at(0) as HTMLButtonElement).click();
    await Promise.resolve();
  });
  expect(Array.from(container.querySelectorAll(".reader-chat-user-turn p")).map((item) => item.textContent)).toEqual(["Saved question"]);
  expect(container.textContent).toContain("Saved answer");
  expect(localStorage.getItem("bookgraph-reader-chat-thread:book:chapter")).toBe("saved-thread");
  await act(async () => (container.querySelector('[aria-label="Start new session"]') as HTMLButtonElement).click());
  expect(container.querySelectorAll(".reader-chat-user-turn")).toHaveLength(0);
  expect(localStorage.getItem("bookgraph-reader-chat-thread:book:chapter")).not.toBe("saved-thread");
});

it("closes session history when its header button is pressed again", async () => {
  await act(async () => {
    root.render(<ReaderChat open onClose={() => {}} context={{ docId: "book", sectionId: "chapter", title: "Chapter", outline: ["Chapter"], selection: null }} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  const historyButton = container.querySelector('[aria-label="Open chat history"]') as HTMLButtonElement;
  await act(async () => {
    historyButton.click();
    await Promise.resolve();
  });
  expect(container.querySelector('[aria-label="Chat session history"]')).not.toBeNull();
  expect(historyButton.getAttribute("aria-expanded")).toBe("true");
  await act(async () => historyButton.click());
  expect(container.querySelector('[aria-label="Chat session history"]')).toBeNull();
  expect(historyButton.getAttribute("aria-expanded")).toBe("false");
});

it("does not reload history when its parent provides an equivalent context object", async () => {
  vi.mocked(listChatSessions).mockClear();
  const context = { docId: "book", sectionId: "chapter", title: "Chapter", outline: ["Chapter"], selection: null };
  await act(async () => {
    root.render(<ReaderChat open onClose={() => {}} context={context} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    (container.querySelector('[aria-label="Open chat history"]') as HTMLButtonElement).click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(listChatSessions).toHaveBeenCalledTimes(1);
  await act(async () => {
    root.render(<ReaderChat open onClose={() => {}} context={{ ...context }} />);
    await Promise.resolve();
  });
  expect(listChatSessions).toHaveBeenCalledTimes(1);
});

it("requires an explicit confirmation before deleting a saved session", async () => {
  await act(async () => {
    root.render(<ReaderChat open onClose={() => {}} context={{ docId: "book", sectionId: "chapter", title: "Chapter", outline: ["Chapter"], selection: null }} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    (container.querySelector('[aria-label="Open chat history"]') as HTMLButtonElement).click();
    await Promise.resolve();
  });
  await act(async () => (container.querySelector('[aria-label="Delete session: Saved question"]') as HTMLButtonElement).click());
  const confirmation = container.querySelector('[role="alertdialog"]') as HTMLDivElement;
  expect(confirmation.textContent).toContain("Delete this session permanently?");
  expect(container.querySelector('[aria-label="Delete session: Saved question"]')).toBeNull();
  await act(async () => {
    (Array.from(confirmation.querySelectorAll("button")).find((button) => button.textContent === "Delete") as HTMLButtonElement).click();
    await Promise.resolve();
  });
  expect(container.querySelector('[role="alertdialog"]')).toBeNull();
  expect(container.textContent).toContain("No saved sessions for this book.");
});

it("searches saved sessions from the history panel", async () => {
  await act(async () => {
    root.render(<ReaderChat open onClose={() => {}} context={{ docId: "book", sectionId: "chapter", title: "Chapter", outline: ["Chapter"], selection: null }} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    (container.querySelector('[aria-label="Open chat history"]') as HTMLButtonElement).click();
    await Promise.resolve();
  });
  const search = container.querySelector('[aria-label="Search sessions"]') as HTMLInputElement;
  await act(async () => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
    descriptor?.set?.call(search, "missing");
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
  expect(container.textContent).toContain("No sessions match your search.");
});

it("resizes the embedded pane with pointer drag and keyboard controls", async () => {
  await act(async () => {
    root.render(<ReaderChat open onClose={() => {}} context={{ docId: "book", sectionId: "chapter", title: "Chapter", outline: ["Chapter"], selection: null }} />);
  });
  const pane = container.querySelector(".reader-chat") as HTMLElement;
  const resizer = container.querySelector('[aria-label="Resize agent chat"]') as HTMLDivElement;
  expect(resizer.getAttribute("aria-valuenow")).toBe("420");
  await act(async () => {
    resizer.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX:500 }));
    window.dispatchEvent(new MouseEvent("pointermove", { clientX:450 }));
    window.dispatchEvent(new MouseEvent("pointerup", { clientX:450 }));
  });
  expect(resizer.getAttribute("aria-valuenow")).toBe("470");
  await act(async () => resizer.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
  expect(resizer.getAttribute("aria-valuenow")).toBe("454");
  expect(pane.style.getPropertyValue("--reader-chat-width")).toBe("454px");
});
