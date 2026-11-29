import { LoaderCircle, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { desktopApi, type CredentialStatus, type MinerUPreparation, type MinerUProgress } from "../desktop";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === "string" ? error : "MinerU import failed. Try again.";
}

export function MinerUImport({ info, onClose, onReady, onManualImport, manualBusy }: {
  info: MinerUPreparation; onClose: () => void; onReady: () => void;
  onManualImport: () => Promise<void>; manualBusy: boolean;
}) {
  const [credential, setCredential] = useState<CredentialStatus | null>(null);
  const [token, setToken] = useState("");
  const [editingToken, setEditingToken] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [running, setRunning] = useState(false);
  const [inFlight, setInFlight] = useState(false);
  const [manual, setManual] = useState(false);
  const manualMode = useRef(false);
  const [progress, setProgress] = useState<MinerUProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const retryNext = useRef(false);
  const readyCallback = useRef(onReady);
  readyCallback.current = onReady;

  useEffect(() => {
    let active = true;
    void desktopApi().getMinerUCredentialStatus().then((status) => {
      if (active) { setCredential(status); setRunning(status.configured && !manualMode.current); }
    }).catch((reason: unknown) => { if (active) setError(errorMessage(reason)); });
    return () => { active = false; };
  }, [info.workspacePath]);

  useEffect(() => {
    if (!running || manual) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const step = async () => {
      setInFlight(true);
      try {
        const retry = retryNext.current;
        retryNext.current = false;
        const next = await desktopApi().importMinerUStep(info.workspacePath, retry);
        if (!active) return;
        setProgress(next);
        if (next.status === "ready") {
          setRunning(false);
          readyCallback.current();
        } else if (next.status === "failed") {
          setRunning(false);
          setError(next.message);
        } else {
          timer = setTimeout(() => void step(), next.status === "running" ? 5000 : 250);
        }
      } catch (reason) {
        if (active) { setError(errorMessage(reason)); setRunning(false); }
      } finally { if (active) setInFlight(false); }
    };
    void step();
    return () => { active = false; clearTimeout(timer); };
  }, [running, manual, info.workspacePath]);

  const connect = async () => {
    setConnecting(true); setError(null);
    try {
      setCredential(await desktopApi().saveMinerUToken(token.trim()));
      setToken(""); setEditingToken(false); setRunning(true);
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setConnecting(false); }
  };
  const disconnect = async () => {
    setError(null);
    try {
      await desktopApi().deleteMinerUToken();
      setCredential({ configured: false, maskedSuffix: null }); setToken("");
    } catch (reason) { setError(errorMessage(reason)); }
  };
  const externalAction = (action: () => Promise<unknown>) => {
    void action().catch((reason: unknown) => setError(errorMessage(reason)));
  };
  const busy = running || connecting || inFlight || manualBusy;

  return <div className="add-book-backdrop" role="presentation"><section className="add-book-modal mineru-paths" role="dialog" aria-modal="true" aria-labelledby="mineru-import-title">
    <header><div><p>MINERU IMPORT</p><h2 id="mineru-import-title">{info.title}</h2></div><button type="button" aria-label="Close MinerU import" disabled={inFlight || connecting || manualBusy} onClick={onClose}><X size={19} /></button></header>
    <p>Your PDF is uploaded to MinerU for parsing. BookGraph downloads the results and adds the book to your library automatically. Close this window between steps and use Parse document to resume later.</p>
    {error && <p role="alert">{error}</p>}
    {!manual && <>
      {!credential && !error && <p role="status">Checking MinerU connection…</p>}
      {credential?.configured && <p>MinerU connected{credential.maskedSuffix ? ` · ••••${credential.maskedSuffix}` : ""}.</p>}
      {(!credential?.configured || editingToken) && <>
        <p>Get your API token from <a href="https://mineru.net/apiManage/token" onClick={(event) => { event.preventDefault(); externalAction(() => desktopApi().openMinerUTokenPage()); }}>MinerU API management</a>. It is stored in your operating system’s secure credential store, separately from your translation key.</p>
        <label>MinerU API token<input type="password" autoComplete="off" value={token} disabled={busy} onChange={(event) => setToken(event.target.value)} placeholder="Paste your MinerU token" /></label>
        <button type="button" className="modal-primary" disabled={busy || !token.trim()} onClick={() => void connect()}>{connecting ? "Connecting…" : "Save token and start import"}</button>
      </>}
      {progress && <p role="status" aria-live="polite">{progress.message}<br />{progress.completedBatches} / {progress.totalBatches} batches downloaded.</p>}
      {running && <p role="status"><LoaderCircle className="spin" size={16} /> Importing your book…</p>}
      {credential?.configured && !running && <button type="button" className="modal-primary" disabled={busy} onClick={() => { retryNext.current = true; setError(null); setRunning(true); }}>{error ? "Retry import" : "Resume import"}</button>}
      {credential?.configured && <><button type="button" className="modal-secondary" disabled={busy} onClick={() => setEditingToken(!editingToken)}>Replace MinerU token</button><button type="button" className="modal-secondary" disabled={busy} onClick={() => void disconnect()}>Remove saved MinerU token</button></>}
    </>}
    <button type="button" className="modal-secondary" disabled={busy} onClick={() => { manualMode.current = !manual; setManual(!manual); setRunning(false); }}>{manual ? "Use automatic API import" : "Import results manually instead"}</button>
    {manual && <>
      <p>Upload each PDF batch on MinerU Web. Download JSON, Markdown and the image ZIP into the download folder.</p>
      <button type="button" className="modal-secondary" onClick={() => externalAction(() => desktopApi().openMinerUWeb())}>Open MinerU Web</button>
      <button type="button" className="modal-secondary" onClick={() => externalAction(() => desktopApi().openLocalFolder(info.uploadDirectory))}>Open upload folder</button>
      <div className="mineru-batches">{info.batches.map((batch) => <span key={batch.batchId}>Pages {batch.startPage}–{batch.endPage}</span>)}</div>
      <button type="button" className="modal-secondary" onClick={() => externalAction(() => desktopApi().openLocalFolder(info.downloadsDirectory))}>Open download folder</button>
      <button type="button" className="modal-primary" disabled={manualBusy} onClick={() => externalAction(onManualImport)}>{manualBusy ? "Creating book…" : "I added all MinerU results"}</button>
    </>}
  </section></div>;
}
