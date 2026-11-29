// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ReaderErrorBoundary } from "./reader-error-boundary";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
function Section({ broken }: { broken: boolean }) {
  if (broken) throw new Error("Incomplete generated source position");
  return <article>Readable section</article>;
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(console, "error").mockImplementation(() => {});
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("shows recovery controls instead of an empty root and allows retry", async () => {
  const back = vi.fn();
  await act(async () => root.render(<ReaderErrorBoundary resetKey="a" onBackToLibrary={back}><Section broken /></ReaderErrorBoundary>));
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
  await act(async () => (container.querySelectorAll("button")[1] as HTMLButtonElement).click());
  expect(back).toHaveBeenCalledOnce();
  await act(async () => root.render(<ReaderErrorBoundary resetKey="a" onBackToLibrary={back}><Section broken={false} /></ReaderErrorBoundary>));
  await act(async () => (container.querySelector("button") as HTMLButtonElement).click());
  expect(container.querySelector("article")?.textContent).toBe("Readable section");
});

it("recovers when a different section route is requested", async () => {
  await act(async () => root.render(<ReaderErrorBoundary resetKey="a" onBackToLibrary={vi.fn()}><Section broken /></ReaderErrorBoundary>));
  await act(async () => root.render(<ReaderErrorBoundary resetKey="b" onBackToLibrary={vi.fn()}><Section broken={false} /></ReaderErrorBoundary>));
  expect(container.querySelector("article")?.textContent).toBe("Readable section");
});
