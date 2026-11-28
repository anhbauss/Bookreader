// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MinerUImport } from "./mineru-import";
import type { MinerUPreparation } from "../desktop";

const info: MinerUPreparation = { bookId: "book", title: "My Book", workspacePath: "/books/book", uploadDirectory: "/books/book/mineru/upload-batches", downloadsDirectory: "/books/book/mineru/downloads", normalizedDirectory: "/books/book/mineru/normalized", batches: [] };
const api = { getMinerUCredentialStatus: vi.fn(), saveMinerUToken: vi.fn(), deleteMinerUToken: vi.fn(), importMinerUStep: vi.fn(), openMinerUWeb: vi.fn(), openLocalFolder: vi.fn() };
let container: HTMLDivElement;
let root: Root;
const onReady = vi.fn();
const onManualImport = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__BOOKGRAPH_DESKTOP__", api);
  api.getMinerUCredentialStatus.mockResolvedValue({ configured: false, maskedSuffix: null });
  onManualImport.mockResolvedValue(undefined);
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); vi.useRealTimers(); });
const render = () => act(async () => root.render(<MinerUImport info={info} onClose={vi.fn()} onReady={onReady} onManualImport={onManualImport} manualBusy={false} />));
async function click(label: string) {
  const button = [...container.querySelectorAll("button")].find((item) => item.textContent === label);
  expect(button).toBeTruthy();
  await act(async () => button!.click());
}

it("uses a saved token and completes without browser automation", async () => {
  api.getMinerUCredentialStatus.mockResolvedValue({ configured: true, maskedSuffix: "1234" });
  api.importMinerUStep.mockResolvedValue({ status: "ready", message: "Ready", completedBatches: 1, totalBatches: 1 });
  await render();
  expect(api.importMinerUStep).toHaveBeenCalledWith(info.workspacePath, false);
  expect(onReady).toHaveBeenCalledTimes(1);
  expect(api.openMinerUWeb).not.toHaveBeenCalled();
});

it("stores a new token through the desktop host and clears the password field", async () => {
  await render();
  const input = container.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "my-secret");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  api.saveMinerUToken.mockResolvedValue({ configured: true, maskedSuffix: "cret" });
  api.importMinerUStep.mockRejectedValue(new Error("Network unavailable"));
  await click("Save token and start import");
  expect(api.saveMinerUToken).toHaveBeenCalledWith("my-secret");
  expect(container.querySelector("input")).toBeNull();
  expect(container.textContent).not.toContain("my-secret");
  expect(container.textContent).toContain("Network unavailable");
});

it("stops after a failure and resumes only when the user retries", async () => {
  api.getMinerUCredentialStatus.mockResolvedValue({ configured: true, maskedSuffix: null });
  api.importMinerUStep.mockResolvedValueOnce({ status: "failed", message: "Parse failed", completedBatches: 1, totalBatches: 2 })
    .mockResolvedValue({ status: "ready", message: "Ready", completedBatches: 2, totalBatches: 2 });
  await render();
  expect(api.importMinerUStep).toHaveBeenCalledTimes(1);
  expect(onReady).not.toHaveBeenCalled();
  await click("Retry import");
  expect(api.importMinerUStep).toHaveBeenLastCalledWith(info.workspacePath, true);
  expect(onReady).toHaveBeenCalledTimes(1);
});

it("polls without overlapping requests and stops scheduling when closed", async () => {
  vi.useFakeTimers();
  api.getMinerUCredentialStatus.mockResolvedValue({ configured: true, maskedSuffix: null });
  let resolve!: (result: object) => void;
  api.importMinerUStep.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
  await render();
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(api.importMinerUStep).toHaveBeenCalledTimes(1);
  await act(async () => resolve({ status: "running", message: "Processing", completedBatches: 0, totalBatches: 1 }));
  await act(async () => root.render(null));
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(api.importMinerUStep).toHaveBeenCalledTimes(1);
});

it("keeps manual import available without requiring a saved API token", async () => {
  await render();
  await click("Import results manually instead");
  await click("I added all MinerU results");
  expect(onManualImport).toHaveBeenCalledTimes(1);
  expect(api.importMinerUStep).not.toHaveBeenCalled();
});

it("shows manual import failures inside the dialog", async () => {
  onManualImport.mockRejectedValue(new Error("Missing batch results"));
  await render();
  await click("Import results manually instead");
  await click("I added all MinerU results");
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Missing batch results");
});

it("does not auto-start when saved credentials arrive after choosing manual import", async () => {
  let connected!: (status: object) => void;
  api.getMinerUCredentialStatus.mockImplementation(() => new Promise(resolve => { connected = resolve; }));
  api.importMinerUStep.mockResolvedValue({ status: "running", message: "Processing", completedBatches: 0, totalBatches: 1 });
  await render();
  await click("Import results manually instead");
  await act(async () => connected({ configured: true, maskedSuffix: "1234" }));
  expect(container.textContent).toContain("I added all MinerU results");
  expect(api.importMinerUStep).not.toHaveBeenCalled();
  await click("Use automatic API import");
  expect(api.importMinerUStep).not.toHaveBeenCalled();
  await click("Resume import");
  expect(api.importMinerUStep).toHaveBeenCalledTimes(1);
});
