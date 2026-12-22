/**
 * studio.ts, client-side wiring for the NiftyVid generator.
 *
 * Lifecycle:
 *   1. User drops or picks an image. We preview it and stash the File object.
 *   2. User types a prompt and tweaks duration/steps (optional).
 *   3. User clicks "Generate". We POST the image + prompt to our Worker.
 *   4. Worker uploads the image, submits the job, and streams the upstream
 *      Gradio SSE back to us. We parse events as they arrive.
 *   5. When we see "complete", we pull the video URL out and display it.
 *
 * Why streaming: long generations (5s+ video) push past Cloudflare's per-call
 * limit if the Worker tries to consume the SSE itself. By piping the upstream
 * stream through, the Worker spends ~zero CPU and the browser holds the open
 * connection, which has no comparable wall-clock cap.
 *
 * Why no framework: this is one form with about five interactive elements.
 * A vanilla module is faster to load, easier to read, and forces us to
 * understand each DOM update instead of letting React paper over the details.
 */

// Type-safe handle on the Worker URL injected at build time via import.meta.env.
// Falls back to localhost so `pnpm dev` works without a .env file.
const WORKER_URL = import.meta.env.PUBLIC_WORKER_URL || "http://localhost:8787";

// ---------- DOM lookup helpers ----------

// querySelector with non-null assertion, every selector below is in our own
// HTML, so a missing element is a bug, not a runtime case we need to handle.
// Throwing early is more helpful than a silent null.
const $ = <T extends Element>(sel: string, root: ParentNode = document): T => {
  const el = root.querySelector<T>(sel);
  if (!el) throw new Error(`Missing element: ${sel}`);
  return el;
};

const dropzone     = $<HTMLLabelElement>("[data-dropzone]");
const fileInput    = $<HTMLInputElement>("[data-file-input]");
const dropEmpty    = $<HTMLDivElement>("[data-dropzone-empty]");
const dropPreview  = $<HTMLImageElement>("[data-dropzone-preview]");
const promptEl     = $<HTMLTextAreaElement>("[data-prompt]");
const durationEl   = $<HTMLInputElement>("[data-duration]");
const durationVal  = $<HTMLSpanElement>("[data-duration-value]");
const stepsEl      = $<HTMLInputElement>("[data-steps]");
const stepsVal     = $<HTMLSpanElement>("[data-steps-value]");
const generateBtn  = $<HTMLButtonElement>("[data-generate]");
const buttonLabel  = $<HTMLSpanElement>("[data-button-label]");
const spinnerEl    = $<HTMLSpanElement>("[data-spinner]");
const statusEl     = $<HTMLParagraphElement>("[data-status]");
const resultEmpty  = $<HTMLDivElement>("[data-result-empty]");
const resultLoad   = $<HTMLDivElement>("[data-result-loading]");
const loadingMsg   = $<HTMLParagraphElement>("[data-loading-message]");
const resultVideo  = $<HTMLVideoElement>("[data-result-video]");
const downloadLink = $<HTMLAnchorElement>("[data-download]");
const historyWrap  = $<HTMLDivElement>("[data-history-wrap]");
const historyList  = $<HTMLUListElement>("[data-history]");

// ---------- Local state ----------

// Kept in a tiny mutable object so handlers can read/write it without
// chasing globals. For one screen this is fine, a state machine would
// be overkill.
const state = {
  file: null as File | null,
  busy: false,
};

// ---------- File handling ----------

/**
 * Accept a File, validate it, and update the preview.
 * Rejecting early with a status message is friendlier than letting a bad
 * file reach the Worker and bouncing back as an opaque error.
 */
function acceptFile(file: File) {
  const MAX_BYTES = 8 * 1024 * 1024; // 8 MB. HF Spaces choke on much larger uploads.
  if (!file.type.startsWith("image/")) {
    setStatus("That doesn't look like an image. PNG, JPG, or WEBP please.", "error");
    return;
  }
  if (file.size > MAX_BYTES) {
    setStatus("Image is over 8 MB. Try compressing it.", "error");
    return;
  }

  state.file = file;

  // Show a preview by reading the file as a data URL.
  // URL.createObjectURL would be marginally faster, but a data URL means we
  // don't have to remember to revokeObjectURL later.
  const reader = new FileReader();
  reader.onload = () => {
    dropPreview.src = reader.result as string;
    dropPreview.classList.remove("hidden");
    dropEmpty.classList.add("hidden");
  };
  reader.readAsDataURL(file);

  refreshGenerateButton();
  setStatus("Ready. Write a prompt and click generate.");
}

// Click-to-browse (handled by the <input> being inside the <label>) just needs
// us to listen to the file input's change event.
fileInput.addEventListener("change", () => {
  const f = fileInput.files?.[0];
  if (f) acceptFile(f);
});

// Drag-and-drop. We prevent the default on dragover so the browser doesn't
// open the image in a new tab when dropped.
["dragenter", "dragover"].forEach((evt) =>
  dropzone.addEventListener(evt, (e) => {
    e.preventDefault();
    dropzone.setAttribute("data-active", "true");
  }),
);
["dragleave", "drop"].forEach((evt) =>
  dropzone.addEventListener(evt, () => dropzone.setAttribute("data-active", "false")),
);
dropzone.addEventListener("drop", (e) => {
  e.preventDefault();
  const f = e.dataTransfer?.files?.[0];
  if (f) acceptFile(f);
});

// Paste an image from the clipboard. Nice ergonomic win on Windows where you
// can hit Shift+Win+S and paste straight in.
window.addEventListener("paste", (e: ClipboardEvent) => {
  const f = e.clipboardData?.files?.[0];
  if (f) acceptFile(f);
});

// ---------- Slider value display ----------

// Wire the duration/steps sliders to their numeric readouts. Simple input
// listeners, but defined as a helper so we don't repeat ourselves.
function bindRange(input: HTMLInputElement, display: HTMLSpanElement, suffix = "") {
  const sync = () => (display.textContent = input.value + suffix);
  input.addEventListener("input", sync);
  sync();
}
bindRange(durationEl, durationVal, "s");
bindRange(stepsEl, stepsVal);

promptEl.addEventListener("input", refreshGenerateButton);

// ---------- UI state helpers ----------

function refreshGenerateButton() {
  const ready = !!state.file && promptEl.value.trim().length > 0 && !state.busy;
  generateBtn.disabled = !ready;
}

type StatusTone = "info" | "error" | "success";
function setStatus(text: string, tone: StatusTone = "info") {
  statusEl.textContent = text;
  statusEl.classList.remove("text-rose-400", "text-mint-glow", "text-slate-500");
  statusEl.classList.add(
    tone === "error" ? "text-rose-400" : tone === "success" ? "text-mint-glow" : "text-slate-500",
  );
}

function setBusy(busy: boolean) {
  state.busy = busy;
  spinnerEl.classList.toggle("hidden", !busy);
  buttonLabel.textContent = busy ? "Generating..." : "Generate video";
  refreshGenerateButton();
}

function showResultState(s: "empty" | "loading" | "ready") {
  resultEmpty.classList.toggle("hidden", s !== "empty");
  resultLoad.classList.toggle("hidden", s !== "loading");
  resultVideo.classList.toggle("hidden", s !== "ready");
  downloadLink.classList.toggle("hidden", s !== "ready");
}

// ---------- Generate flow ----------

generateBtn.addEventListener("click", async () => {
  if (!state.file) return;

  setBusy(true);
  showResultState("loading");
  setStatus("Submitting job to the GPU pool. This may take a minute or two.");

  // Rotate friendly loading messages on a timer. We don't get real-time
  // progress from the upstream Space in this design, so this is mostly a
  // "we're still alive" signal for the user. Two minutes of "Loading..."
  // feels broken; rotating text feels intentional.
  const stopMessages = startLoadingMessages();

  try {
    // Build the multipart payload. We send the raw file plus JSON params as
    // a single string field. The Worker parses both.
    const form = new FormData();
    form.append("image", state.file);
    form.append(
      "params",
      JSON.stringify({
        prompt: promptEl.value.trim(),
        duration_seconds: parseFloat(durationEl.value),
        steps: parseInt(stepsEl.value, 10),
      }),
    );

    // Open the streaming connection. The Worker uploads + submits, then pipes
    // the upstream Gradio SSE through to us. We consume events as they arrive.
    const res = await fetch(`${WORKER_URL}/generate`, {
      method: "POST",
      body: form,
    });
    if (!res.ok || !res.body) {
      throw new Error(await readErrorMessage(res));
    }

    const video_url = await consumeSseUntilComplete(res.body);

    // Success.
    resultVideo.src = video_url;
    downloadLink.href = video_url;
    downloadLink.setAttribute("download", `nifty-vid-${Date.now()}.mp4`);
    showResultState("ready");
    setStatus("Done. Saved a thumb in history below.", "success");
    addToHistory(video_url);
  } catch (err) {
    // Surface the upstream message verbatim, for a single-purpose tool, the
    // actual failure ("queue full", "Space sleeping", "image too large") is
    // far more useful than a generic "something went wrong".
    const msg =
      err instanceof Error
        ? err.message
        : err === null || err === undefined
          ? "The animation server returned an empty error."
          : String(err);
    setStatus(`Failed: ${msg} You can try again in a minute; the free GPU may be busy.`, "error");
    showResultState("empty");
  } finally {
    stopMessages();
    setBusy(false);
  }
});

/**
 * Rotate the loading message every few seconds so the UI doesn't look frozen.
 * Returns a stop() function that cancels the rotation, used in the finally
 * block above to clean up no matter what.
 */
function startLoadingMessages(): () => void {
  const messages = [
    "Uploading image...",
    "Waiting in the GPU queue...",
    "Warming up Wan 2.2 weights...",
    "Diffusing frames...",
    "Stitching the video together...",
    "Almost there. First runs can take a minute or two...",
  ];
  let i = 0;
  loadingMsg.textContent = messages[0]!;
  const handle = window.setInterval(() => {
    i = Math.min(i + 1, messages.length - 1);
    loadingMsg.textContent = messages[i]!;
  }, 8000);
  return () => window.clearInterval(handle);
}

/**
 * Read the upstream Gradio SSE stream and return the video URL when the job
 * finishes. Gradio v4 emits events shaped like:
 *
 *   event: generating
 *   data: ...
 *
 *   event: complete
 *   data: [{path, url, ...}, ..., seed]
 *
 *   event: error
 *   data: "...message..."
 *
 * Events are blank-line delimited. We buffer raw bytes until we have a full
 * event, parse it, and act. Heartbeats and generating events update the
 * loading message but don't resolve.
 */
async function consumeSseUntilComplete(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const handleEvent = (raw: string): string | null => {
    const evt = parseSseEvent(raw);
    if (!evt) return null;

    if (evt.name === "complete") {
      let payload: unknown;
      try {
        payload = JSON.parse(evt.data);
      } catch {
        throw new Error("The animation server returned an unreadable video result.");
      }
      const first = Array.isArray(payload) ? payload[0] : null;
      const url = extractVideoUrl(first);
      if (!url) {
        throw new Error("The animation finished, but the server did not provide a playable video. Please try again.");
      }
      return url;
    }

    if (evt.name === "error") {
      throw new Error(formatUpstreamError(evt.data));
    }

    return null;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();

      if (value) {
        buffer += decoder.decode(value, { stream: true });
      }

      // SSE permits CRLF as well as LF line endings. Normalise before looking
      // for event boundaries so both formats are handled consistently.
      buffer = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

      const parts = buffer.split("\n\n");
      buffer = parts.pop() ?? "";

      for (const raw of parts) {
        const videoUrl = handleEvent(raw);
        if (videoUrl) return videoUrl;
      }

      if (done) {
        // Flush any bytes still held by TextDecoder and process a final event
        // even if the upstream omitted the trailing blank line.
        buffer += decoder.decode();
        buffer = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        if (buffer.trim()) {
          const videoUrl = handleEvent(buffer);
          if (videoUrl) return videoUrl;
        }
        break;
      }
    }
  } finally {
    // Release the reader lock on success and failure.
    reader.releaseLock();
  }

  throw new Error(
    "The animation server closed the connection before returning a video. Its free GPU may be busy or the generation may have timed out. Please try again with a shorter duration."
  );
}

/**
 * Turn Gradio's different error payload shapes into a useful message.
 * Some ZeroGPU failures arrive as the literal JSON value `null`; displaying
 * that value to the user as "Failed: null" is not actionable.
 */
function formatUpstreamError(raw: string): string {
  const emptyMessage =
    "The animation server returned an empty error. The free Hugging Face GPU may be busy, restarting, or timing out. Please wait a minute and try again.";

  if (!raw.trim()) return emptyMessage;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw.trim();
  }

  if (parsed === null || parsed === undefined) return emptyMessage;
  if (typeof parsed === "string") return parsed.trim() || emptyMessage;

  if (typeof parsed === "object") {
    const value = parsed as Record<string, unknown>;
    for (const key of ["error", "message", "detail", "description"]) {
      const candidate = value[key];
      if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
    }
    try {
      return JSON.stringify(parsed);
    } catch {
      return emptyMessage;
    }
  }

  return String(parsed);
}

/** Parse a single SSE event chunk into { name, data }. */
function parseSseEvent(raw: string): { name: string; data: string } | null {
  let name = "message";
  const dataLines: string[] = [];

  for (const line of raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n")) {
    if (!line || line.startsWith(":")) continue; // blank line / SSE comment
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    if (field === "event") {
      name = value.trim() || "message";
    } else if (field === "data") {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0) return null;
  return { name, data: dataLines.join("\n") };
}

// Hardcoded because the browser doesn't know the Space URL and we'd rather
// not round-trip just to fall back. If the upstream Space ever moves, this is
// the one constant to update.
const HF_SPACE_BASE = "https://cbensimon-wan2-2-fp8da-aoti-preview2.hf.space";

/**
 * Get a playable absolute URL from whatever Gradio returned. v4 wraps files
 * in FileData objects with `url` and `path`; older code returns bare strings.
 * Belt-and-suspenders so a Gradio upgrade upstream doesn't silently break us.
 */
function extractVideoUrl(fileData: unknown): string | null {
  if (!fileData) return null;
  if (typeof fileData === "string") {
    return `${HF_SPACE_BASE}/gradio_api/file=${fileData}`;
  }
  if (typeof fileData === "object") {
    const f = fileData as { url?: string; path?: string };
    if (f.url) return f.url;
    if (f.path) return `${HF_SPACE_BASE}/gradio_api/file=${f.path}`;
  }
  return null;
}

/**
 * Read an error message from a Response. The Worker sends `{error: string}`
 * but if something deeper barfs (CORS, gateway, network), we'll just get text.
 * Either way, return something printable.
 */
async function readErrorMessage(res: Response): Promise<string> {
  try {
    const body = await res.clone().json();
    if (body && typeof body.error === "string") return body.error;
  } catch {
    /* fallthrough */
  }
  const text = await res.text().catch(() => "");
  return text || `${res.status} ${res.statusText}`;
}

// ---------- History ----------

function addToHistory(url: string) {
  historyWrap.classList.remove("hidden");
  const li = document.createElement("li");
  li.className =
    "shrink-0 rounded-md border border-ink-700 overflow-hidden cursor-pointer hover:border-mint-dim transition";
  const v = document.createElement("video");
  v.src = url;
  v.muted = true;
  v.loop = true;
  v.playsInline = true;
  v.className = "w-32 h-20 object-cover";
  // Show a frame on hover. Cheap UX win, no thumbnailing required.
  li.addEventListener("mouseenter", () => v.play().catch(() => {}));
  li.addEventListener("mouseleave", () => {
    v.pause();
    v.currentTime = 0;
  });
  // Click to bring it back into the main result slot.
  li.addEventListener("click", () => {
    resultVideo.src = url;
    downloadLink.href = url;
    showResultState("ready");
  });
  li.appendChild(v);
  historyList.prepend(li);
}

// Initial UI state
showResultState("empty");
refreshGenerateButton();
