<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Local KS desktop app

After fixing a bug or adding a feature, run the relevant tests and rebuild the macOS app with `pnpm tauri:build` before finishing. Use the same build command before reinstalling KS from the current checkout.

Install `src-tauri/target/release/bundle/macos/KS.app` at `/Applications/KS.app` on this Mac. For a local build with only a linker signature, ad hoc sign the bundle with `codesign --force --sign - --options runtime --timestamp=none`. Verify the built bundle with `codesign --verify --strict` before touching `/Applications/KS.app`; if verification fails, leave the existing installation untouched and report the failure. Once verified, replace `/Applications/KS.app` directly without creating or keeping backup bundles (e.g. `KS.app.prev`, `KS-previous.app`, or `.ks-*` dirs) in `/Applications`, then re-verify with `codesign --verify --strict /Applications/KS.app`. Preserve the workspace, database, and settings.

Before replacing the installed bundle, check whether KS is running and whether there are active (`queued` or `running`) jobs in `.data/knowledge-sea.db` or `/api/jobs`. If KS is running and there are no active jobs, quit the existing KS process normally (e.g. `osascript -e 'tell application "KS" to quit'` or `kill -TERM`), wait for the old process to exit, install the newly signed bundle at `/Applications/KS.app`, and relaunch `/Applications/KS.app` by its full path (`open /Applications/KS.app`). Do not leave the old process running solely because in-window UI state cannot be inspected.

After launching `/Applications/KS.app`, confirm that the running process loaded the new installed executable by comparing the executable's inode in `lsof` with the inode reported by `stat`, and verify `.data/runtime.json` / `GET /api/health` (or `ks doctor`) and the app window. The bundle path can stay the same while an old process is still running.

Only leave the existing session open if there are active (`queued` or `running`) jobs (unless the user explicitly asks to interrupt them). In that case, install the new bundle without overwriting the running executable in-place, and report that the current session is still on the previous build and will update on next launch.

## UI review mock

After any user-visible UI change and relaunching `KS.app`, refresh the standalone offline UI review mock using the `ui-review` skill and `prototypes/ui-review-plan.json` against the running `url` in `.data/runtime.json` (`--base "$url"`). Update `prototypes/ui-review-plan.json` when adding, removing, or renaming interactive screens or controls, verify the generated `ui-review-<timestamp>.html` offline, and open it for review.
