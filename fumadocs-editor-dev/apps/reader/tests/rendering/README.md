# OMP rendering regression checks

Run from `fumadocs-editor-dev/apps/reader`:

```sh
pnpm exec playwright install --with-deps chromium webkit
pnpm test
pnpm test:rendering
pnpm exec playwright show-report
```

The fixture mounts the real `ReaderChat`, stylesheet order and Markdown renderer.
Only the desktop connection and bridge HTTP response are simulated; the SSE parser,
text accumulation and rendering use production code. No model credentials are needed.
The fixture is a separate HTML entry for Vite development and is not included in the
production app build.

`src/fixtures/omp-transmission-line.md` contains the actual failing educational
response from the local chat history. The original `normalizeAgentMath` rewrote
indented `\[...\]` inside list items to `$$` blocks with unindented bodies and
closing delimiters. Markdown then treated later prose as math. Replaying the old
normalizer against this fixture reproduced the failure: the math node contained
"Điện áp và dòng" and the next heading. Removing whole-document rewriting and
recognizing alternate delimiters in the parsed Markdown preserves the list layout.

An independent bare-math heuristic also misclassified Vietnamese paragraphs
starting with short words such as "Có" or "Vì" if they contained a TeX command.
Regression tests now require prose to remain outside the formula renderer while
still allowing explicitly delimited math and bare equations such as `Z_L\ne Z_0`.

Browser checks cover dark/light/paper themes, chat widths of 300/420/640 px,
syntax-highlighted and plain-text blocks, literal TeX in code, long tables/links,
and the real saved response. On failure, `test-results/` and `playwright-report/`
contain screenshots, traces and computed CSS/layout measurements. The saved-response
cases also attach screenshots on success. The GitHub Actions rendering workflow runs
these checks for reader changes and retains the report for seven days.
