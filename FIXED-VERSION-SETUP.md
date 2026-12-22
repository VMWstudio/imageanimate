# NiftyVid – patched version

This copy contains a targeted fix for the `Failed: null` error and more resilient
handling of the Hugging Face / Gradio event stream.

## Changes

- The browser now handles LF and CRLF Server-Sent Event (SSE) separators.
- It flushes and checks the final partial SSE event when the connection closes.
- A Gradio `error` event containing JSON `null`, an empty value, or an object is
  converted into a useful message instead of showing `Failed: null`.
- Unexpected connection closure now explains that the shared free GPU may be
  busy or the generation may have timed out.
- The Worker no longer turns a null exception into the literal string `null`.
- The Worker reports a clear configuration error if its Hugging Face settings
  are missing.

## Important

This is a source-code patch, not a deployment to the original owner's live
website. The Hugging Face Space is a shared ZeroGPU service, so an actual GPU
queue failure or upstream outage cannot be repaired by frontend code alone.

## Deploy your own copy

1. Download and extract this ZIP.
2. Fork the original repository on GitHub:
   https://github.com/IgorCSIS/nifty-vid
3. Put the extracted project files into your fork (GitHub Desktop is the easiest
   way to replace the project files and commit them).
4. In your fork, deploy the Worker from the `worker` folder:
   - Install Node.js 20+ and pnpm 9+.
   - Run `pnpm install` in `worker`.
   - Run `pnpm wrangler login`.
   - Run `pnpm wrangler deploy`.
5. Copy the Worker URL shown after deployment.
6. In your GitHub fork, open Settings → Secrets and variables → Actions →
   Variables and add `PUBLIC_WORKER_URL` with that Worker URL.
7. In the Worker configuration, set `ALLOWED_ORIGINS` to your GitHub Pages
   origin. The default in `worker/wrangler.toml` is the original owner's site,
   so change it to your own Pages URL before deploying.
8. Push the changes to `main`. The Pages workflow will build and publish the
   frontend.

For local development, the project instructions remain in `README.md`.
