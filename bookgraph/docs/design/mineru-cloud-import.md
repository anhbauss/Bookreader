# Desktop MinerU API import

The Library's **Add a book** action prepares the existing workspace and PDF batches,
then opens automatic MinerU import. The first import asks for the user's own MinerU
Precision API token. Later imports use the saved token. No browser automation or
language-model calls are used to control parsing.

The token is stored by the desktop host in the OS credential store under
`com.bookgraph.reader` / `mineru-api-token`, separately from the translation key.
The dialog supports replacing and removing it. Credentials cross the Python service
boundary only through stdin, decoded as UTF-8 bytes independently of the Windows
console encoding; they are absent from command arguments and workspaces.
The PDF is uploaded to the third-party MinerU service.

The host runs `bookgraph.mineru_cloud` in development and the bundled service's
`--desktop-mineru-step` entry point in installed builds. Each invocation performs
one step: create/upload a batch, poll/download its result, or build the final book.
Network operations and book preparation run outside the desktop UI thread.

`mineru/cloud-state.json` stores remote job IDs, upload completion and downloaded
batch completion. An uncompleted upload also stores its signed, expiring upload URL;
the checkpoint is written atomically with owner-only permissions on POSIX systems.
An OS file lock prevents concurrent imports of the same workspace.

The scheduler keeps up to three remote batch jobs in flight. It fills free slots
before waiting for an earlier parse job. Upload requests are streamed one at a time;
MinerU can parse an earlier upload while the next is being sent. Once the window is
full, the worker polls every active batch and downloads the first completed result
it finds, even when an earlier batch is still processing. Each completed download
frees a slot for the next batch. The final build follows manifest order, independent
of download completion order. MinerU queueing and account priority still determine
the actual parsing throughput.

While the dialog is open, it checks progress every five seconds after a pending or
running result. Closing the dialog stops local checks; already submitted remote
tasks continue on MinerU. Reopen **Parse document** to resume. Completed batches
are reused. Failed remote tasks do not block other in-flight results. After the
remaining work finishes, the dialog reports the failed batches. **Retry import**
records retry intent for those failed batches and resubmits them as slots become
available; completed batches are reused. Connection failures retain the existing job
and its upload state. Existing serial-import checkpoints use the same job IDs and
can resume with the new scheduler.
When an upload acknowledgement was not saved, BookGraph polls the existing job
before uploading again. A replacement upload URL is requested only after the remote
job confirms it is still waiting for a file and the old URL has expired locally.
An unknown result or network error preserves the existing job rather than resubmitting.
Choosing manual import also prevents a delayed credential-store response from
starting an automatic upload.

The API adapter uses these official endpoints:

- `POST /api/v4/file-urls/batch` requests a signed upload URL for each PDF batch.
- `PUT <signed URL>` streams the PDF without forwarding the API credential.
  Its HTTPS handler removes urllib's implicit form Content-Type, which would
  change the signed OSS upload request. Storage errors are reported separately
  from API authentication failures, without exposing signatures or raw XML.
- `GET /api/v4/extract-results/batch/{batch_id}` polls the submitted job.
- The returned ZIP is downloaded and validated, retaining one `layout.json` or
  `*_middle.json` with `pdf_info`, one Markdown file and the ZIP for image import.

BookGraph's existing reading-workspace builder preserves page offsets, source
provenance, Markdown and image links. Unsupported output formats fail explicitly.
Archive paths, sizes, page counts and consecutive zero-based page indexes are
checked before normalization. Incomplete results cannot mark a batch complete;
older checkpoints without this validation are checked before reuse. Downloads are staged
before publication. The existing manual web export import remains available.

API reference: <https://mineru.net/doc/docs/index_en/>. This implementation retains
200-page upload batches; it rejects any batch over the service's 200 MB file limit.
Live service verification requires a user-supplied token; automated tests mock
network traffic and exercise the real workspace builder.
