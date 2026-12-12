<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Local KS desktop app

After fixing a bug or adding a feature, run the relevant tests and automatically rebuild the macOS app with `pnpm tauri:build` before finishing.

Install `src-tauri/target/release/bundle/macos/KS.app` at `/Applications/KS.app` on this Mac. For a local build with only a linker signature, ad hoc sign the bundle with `codesign --force --sign - --options runtime --timestamp=none`. Verify the bundle with `codesign --verify --strict` before and after installation. Preserve the workspace, database, and settings. If verification fails, keep the working installation and report the failure.

If KS is running, restart it only when there are no active jobs or unsaved drafts. Otherwise leave the session open and mention that the new build takes effect on the next launch.
