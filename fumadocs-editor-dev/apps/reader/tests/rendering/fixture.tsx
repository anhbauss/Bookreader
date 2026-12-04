import { createRoot } from "react-dom/client";
import { ReaderChat } from "../../src/reader-chat";
import type { DesktopApi } from "../../src/desktop";
import "katex/dist/katex.min.css";
// Keep the application's stylesheet order: specificity errors are part of this test.
import "../../src/reader-experience.css";
import "../../src/styles.css";

(window as Window & { __BOOKGRAPH_DESKTOP__?: Partial<DesktopApi> }).__BOOKGRAPH_DESKTOP__ = {
  getReaderApiConfig: async () => ({ bridgeUrl: location.origin + "/mock-bridge", bridgeCapabilityToken: "test-only" }),
};
const params = new URLSearchParams(location.search);
localStorage.setItem("bookgraph-reader-chat-width", params.get("width") ?? "420");
createRoot(document.getElementById("root")!).render(
  <div className="reader-experience" data-reader-theme={params.get("theme") ?? "dark"}>
    <header className="book-reader-header">Rendering regression fixture</header>
    <div className="reader-workspace">
      <main className="reader-reading-area" />
      <ReaderChat open onClose={() => {}} context={{ docId: "fixture", sectionId: "chapter", title: "Chapter", outline: [], selection: null }} />
    </div>
  </div>,
);
