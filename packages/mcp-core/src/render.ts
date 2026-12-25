/**
 * Client for the page renderer — a separate service that turns PDF bytes into
 * PNGs of selected pages. It stores nothing: the Worker puts the returned PNGs
 * in its own R2 bucket, because a tool returns object keys and sizes, not image
 * bytes.
 *
 * Contract (verified live before this module was written):
 *   POST <RENDER_URL>/render   multipart: file, pages, dpi   X-Render-Token
 *   200 -> { pageCount, rendered: [{ page, width, height, pngBase64 }] }
 *   400/413/415 relayed as the caller's mistake, 401 as the deployment's,
 *   504 and a dead connection as "rendering is unavailable".
 *
 * The service is single-flight on a shared VPS, so one call can take seconds:
 * the timeout is generous and bounded, and a 4xx is never retried.
 */

import type { McpCoreEnv } from './env';

/** Hard cap per call: every page costs a slot in the single-flight queue and an R2 object. */
export const MAX_RENDER_PAGES = 5;
/**
 * Raw PNG bytes `zotero_pdf_pages` will attach as images in one result (`inline`). Base64 adds a third on the wire, so this
 * keeps one result near 5.5 MB however many pages are asked for. A page that does not fit is named, not dropped silently.
 */
export const MAX_INLINE_BYTES = 4 * 1024 * 1024;
/**
 * Raw bytes of a whole PDF `zotero_download_pdf` will embed in a result (`inline`). A paper is usually 1 to 5 MB; this is
 * above that and well under the 50 MB download cap, so a scanned book is stored and named, never embedded.
 */
export const MAX_INLINE_PDF_BYTES = 8 * 1024 * 1024;
export const DEFAULT_RENDER_DPI = 120;
/** The renderer's own ceiling; asking for more is refused before the request is made. */
export const MAX_RENDER_DPI = 150;

/** Bounded, not short: the renderer renders one page at a time behind a queue. */
const RENDER_TIMEOUT_MS = 90_000;

export interface RenderedPage {
  page: number;
  width: number;
  height: number;
  png: Uint8Array;
}

export interface RenderResult {
  /** Pages the PDF has in total, as the renderer counted them. */
  pageCount: number;
  pages: RenderedPage[];
}

/** Both the URL and the secret are configuration; either missing is a deployment fault, not a caller's. */
function rendererConfig(env: McpCoreEnv): { endpoint: string; token: string } {
  const url = String(env.RENDER_URL ?? '').trim();
  const token = String(env.RENDER_TOKEN ?? '').trim();
  if (url === '' || token === '') {
    throw new Error(
      'Page rendering is not configured on this Worker: RENDER_URL and the RENDER_TOKEN secret are both required. ' +
        'zotero_download_pdf still works and stores the whole PDF, but pages cannot be rendered until this is set.',
    );
  }
  return { endpoint: `${url.replace(/\/+$/, '')}/render`, token };
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/**
 * Base64 for an image content block. Chunked, because spreading a 450 KB page
 * into `String.fromCharCode` at once overflows the argument limit.
 */
export function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

/** The renderer's own explanation, whether it answers as JSON `{error}` or as plain text. */
async function detailOf(response: Response): Promise<string> {
  const text = (await response.text()).slice(0, 300);
  try {
    const parsed = JSON.parse(text) as { error?: unknown; message?: unknown };
    const message = typeof parsed.error === 'string' ? parsed.error : parsed.message;
    if (typeof message === 'string' && message.trim() !== '') return message.trim();
  } catch {
    // Not JSON: the raw text is the best explanation there is.
  }
  return text.trim() === '' ? 'no explanation given' : text.trim();
}

function unavailable(reason: string): Error {
  return new Error(
    `Page rendering is unavailable right now: ${reason}. Rendering is a separate service, so this call stored nothing; ` +
      'retry later, or use zotero_download_pdf, which still works and stores the whole PDF in R2.',
  );
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/**
 * Render `pages` (a 1-based comma-separated list, or "first") of a PDF. The
 * bytes come from the caller — this module never reads Zotero — and nothing is
 * written anywhere; the caller owns storage.
 */
export async function renderPdfPages(
  env: McpCoreEnv,
  bytes: Uint8Array,
  pages: string,
  dpi: number,
  signal?: AbortSignal,
): Promise<RenderResult> {
  const { endpoint, token } = rendererConfig(env);

  const form = new FormData();
  // The cast is for the type only: Node's typings want a plain `ArrayBuffer`, the Workers runtime accepts any view.
  form.set('file', new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/pdf' }), 'attachment.pdf');
  form.set('pages', pages);
  form.set('dpi', String(dpi));

  // One controller for two reasons to stop: the caller hung up, or the renderer
  // went past the bounded wait. They are reported differently.
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, RENDER_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'X-Render-Token': token },
      body: form,
      signal: controller.signal,
    });
  } catch (error) {
    if (signal?.aborted) throw new Error('The request was cancelled before the renderer answered; nothing was stored.');
    const reason = timedOut
      ? `it did not answer within ${RENDER_TIMEOUT_MS / 1000} seconds`
      : `the request failed (${error instanceof Error ? error.message : String(error)})`;
    throw unavailable(reason);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }

  if (response.status === 401) {
    response.body?.cancel().catch(() => {});
    throw new Error(
      "The page renderer rejected this Worker's credentials (401). This is a deployment problem, not a bad request: " +
        'RENDER_TOKEN does not match the renderer. zotero_download_pdf still works and stores the whole PDF.',
    );
  }

  if (response.status === 400 || response.status === 413 || response.status === 415) {
    // The caller's request: relay the renderer's own words, which name the
    // actual problem (out-of-range page, too many pages, not a PDF).
    const detail = await detailOf(response);
    throw new Error(`The page renderer refused this request (${response.status}): ${detail}. Nothing was stored.`);
  }

  if (response.status === 504) {
    const detail = await detailOf(response);
    throw unavailable(`the renderer ran out of time (504: ${detail})`);
  }

  if (!response.ok) {
    const detail = await detailOf(response);
    throw unavailable(`the renderer answered ${response.status} (${detail})`);
  }

  let payload: { pageCount?: unknown; rendered?: unknown };
  try {
    payload = (await response.json()) as { pageCount?: unknown; rendered?: unknown };
  } catch {
    throw new Error('The page renderer answered 200 but not with JSON; nothing was stored.');
  }

  if (!isPositiveInt(payload.pageCount) || !Array.isArray(payload.rendered)) {
    throw new Error('The page renderer answered 200 without a usable pageCount/rendered payload; nothing was stored.');
  }
  if (payload.rendered.length === 0) {
    throw new Error('The page renderer returned no pages; nothing was stored.');
  }

  const rendered: RenderedPage[] = payload.rendered.map((entry) => {
    const page = entry as { page?: unknown; width?: unknown; height?: unknown; pngBase64?: unknown };
    if (
      !isPositiveInt(page.page) ||
      !isPositiveInt(page.width) ||
      !isPositiveInt(page.height) ||
      typeof page.pngBase64 !== 'string' ||
      page.pngBase64 === ''
    ) {
      throw new Error('The page renderer returned a page without page/width/height/pngBase64; nothing was stored.');
    }
    return {
      page: page.page,
      width: page.width,
      height: page.height,
      png: decodeBase64(page.pngBase64),
    };
  });

  return { pageCount: payload.pageCount, pages: rendered.sort((a, b) => a.page - b.page) };
}
