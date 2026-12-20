"""Render selected pages of an uploaded PDF to PNG.

Poppler lives inside this image because the caller (a Cloudflare Worker) cannot
run it. The surface is deliberately small: one health probe and one batched
render call. Requests are serialised through a single slot so a shared host
never runs two renders at once; the pages *inside* one request run side by side,
because a page is an independent process and doing five in series is what made a
five-page render cost five page-times.
"""

from __future__ import annotations

import asyncio
import base64
import logging
import os
import secrets
import struct
import tempfile
from pathlib import Path

from fastapi import FastAPI, File, Form, Header, Request, UploadFile
from fastapi.responses import JSONResponse

LOG = logging.getLogger("pdf-render")
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(message)s",
)

MAX_BYTES = 50 * 1024 * 1024
MAX_PAGES = 5
MIN_DPI = 36
MAX_DPI = 150
DEFAULT_DPI = 120
REQUEST_TIMEOUT = 60.0
PDF_MAGIC = b"%PDF-"
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
TOKEN_ENV = "RENDER_TOKEN"

app = FastAPI(title="pdf-render", docs_url=None, redoc_url=None, openapi_url=None)


def _page_concurrency() -> int:
    raw = os.environ.get("RENDER_PAGE_CONCURRENCY", "").strip()
    if not raw:
        return MAX_PAGES
    try:
        value = int(raw)
    except ValueError:
        LOG.warning("RENDER_PAGE_CONCURRENCY=%r is not an integer; using %d", raw, MAX_PAGES)
        return MAX_PAGES
    return max(1, min(MAX_PAGES, value))


# One render at a time: poppler is CPU-heavy and this is a shared host.
RENDER_SLOT = asyncio.Semaphore(1)

# Pages within a render run side by side, capped at the per-request maximum.
# Measured on this host: a five-page render goes from 4.7s in series to 1.3s
# with five processes, and the container peaks at 228MB of its 512MB bound.
PAGE_CONCURRENCY = _page_concurrency()
PAGE_SLOT = asyncio.Semaphore(PAGE_CONCURRENCY)


class ApiError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


class RenderTimeout(Exception):
    pass


@app.exception_handler(ApiError)
async def _api_error_handler(_: Request, exc: ApiError) -> JSONResponse:
    return JSONResponse(status_code=exc.status, content={"error": exc.message})


@app.exception_handler(RenderTimeout)
async def _timeout_handler(_: Request, exc: RenderTimeout) -> JSONResponse:
    LOG.warning("render timed out: %s", exc)
    return JSONResponse(
        status_code=504,
        content={"error": "rendering timed out"},
    )


def _token() -> str:
    return os.environ.get(TOKEN_ENV, "")


def _check_token(header_value: str | None) -> None:
    expected = _token()
    if not expected:
        # Fail closed: an unconfigured token must never mean an open endpoint.
        LOG.error("%s is not set; refusing the request", TOKEN_ENV)
        raise ApiError(500, "render token is not configured")
    given = header_value or ""
    if not secrets.compare_digest(given.encode("utf-8"), expected.encode("utf-8")):
        raise ApiError(401, "invalid or missing X-Render-Token")


async def _run(cmd: list[str], budget: float) -> tuple[int, bytes, bytes]:
    proc = await asyncio.create_subprocess_exec(
        *cmd,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        out, err = await asyncio.wait_for(proc.communicate(), timeout=budget)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        raise RenderTimeout(f"{cmd[0]} exceeded {budget:.1f}s")
    return proc.returncode or 0, out, err


async def _spool(upload: UploadFile, dest: Path) -> int:
    """Copy the upload to disk, refusing anything past the size cap."""
    total = 0
    with dest.open("wb") as handle:
        while True:
            chunk = await upload.read(1024 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_BYTES:
                raise ApiError(413, f"body exceeds {MAX_BYTES // (1024 * 1024)} MB")
            handle.write(chunk)
    return total


def _parse_pages(raw: str, page_count: int) -> list[int]:
    spec = (raw or "").strip().lower()
    if spec in ("", "first"):
        return [1]

    parts = [part.strip() for part in spec.split(",")]
    if not parts or any(not part for part in parts):
        raise ApiError(400, "pages must be comma-separated page numbers")

    requested: list[int] = []
    for part in parts:
        if not part.isdigit():
            raise ApiError(400, f"invalid page number: {part!r}")
        value = int(part)
        if value < 1:
            raise ApiError(400, "page numbers are 1-based")
        requested.append(value)

    unique = list(dict.fromkeys(requested))
    if len(unique) > MAX_PAGES:
        raise ApiError(400, f"at most {MAX_PAGES} pages may be rendered per request")
    for value in unique:
        if value > page_count:
            raise ApiError(400, f"page {value} is out of range (document has {page_count})")
    return unique


def _parse_dpi(raw: str) -> int:
    spec = (raw or "").strip()
    if not spec:
        return DEFAULT_DPI
    if not spec.isdigit():
        raise ApiError(400, "dpi must be an integer")
    value = int(spec)
    if value < MIN_DPI or value > MAX_DPI:
        raise ApiError(400, f"dpi must be between {MIN_DPI} and {MAX_DPI}")
    return value


def _png_size(data: bytes) -> tuple[int, int]:
    if len(data) < 24 or not data.startswith(PNG_MAGIC):
        raise ApiError(400, "renderer produced an invalid PNG")
    width, height = struct.unpack(">II", data[16:24])
    return width, height


async def _page_count(pdf: Path, budget: float) -> int:
    code, out, err = await _run(["pdfinfo", str(pdf)], budget)
    if code != 0:
        LOG.warning("pdfinfo failed (%d): %s", code, err.decode("utf-8", "replace").strip())
        raise ApiError(400, "could not read the PDF")
    for line in out.decode("utf-8", "replace").splitlines():
        if line.startswith("Pages:"):
            digits = line.split(":", 1)[1].strip()
            if digits.isdigit() and int(digits) > 0:
                return int(digits)
    raise ApiError(400, "could not read the PDF")


async def _render_page(pdf: Path, page: int, dpi: int, workdir: Path, budget: float) -> bytes:
    prefix = workdir / f"page-{page}"
    code, _, err = await _run(
        [
            "pdftoppm",
            "-f",
            str(page),
            "-l",
            str(page),
            "-r",
            str(dpi),
            "-png",
            "-singlefile",
            str(pdf),
            str(prefix),
        ],
        budget,
    )
    output = prefix.with_suffix(".png")
    if code != 0 or not output.exists():
        LOG.warning("pdftoppm failed (%d): %s", code, err.decode("utf-8", "replace").strip())
        raise ApiError(400, f"could not render page {page}")
    data = output.read_bytes()
    output.unlink(missing_ok=True)
    return data


@app.get("/health")
async def health() -> dict:
    return {"ok": True}


@app.post("/render")
async def render(
    request: Request,
    file: UploadFile | None = File(default=None),
    pages: str = Form("first"),
    dpi: str = Form(str(DEFAULT_DPI)),
    x_render_token: str | None = Header(default=None),
) -> JSONResponse:
    # Authenticate before touching the body, so a caller that sends nothing at
    # all still learns it is unauthorised rather than learning it sent no file.
    _check_token(x_render_token)
    if file is None:
        raise ApiError(400, "file is required")

    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > MAX_BYTES:
        raise ApiError(413, f"body exceeds {MAX_BYTES // (1024 * 1024)} MB")

    dpi_value = _parse_dpi(dpi)

    try:
        payload = await asyncio.wait_for(
            _process(file, pages, dpi_value), timeout=REQUEST_TIMEOUT
        )
    except asyncio.TimeoutError:
        raise RenderTimeout("request exceeded the 60s budget")
    return JSONResponse(status_code=200, content=payload)


async def _process(file: UploadFile, pages: str, dpi: int) -> dict:
    async with RENDER_SLOT:
        with tempfile.TemporaryDirectory(prefix="render-") as tmp:
            workdir = Path(tmp)
            pdf = workdir / "input.pdf"
            size = await _spool(file, pdf)
            if size == 0:
                raise ApiError(400, "empty upload")
            with pdf.open("rb") as handle:
                if handle.read(len(PDF_MAGIC)) != PDF_MAGIC:
                    raise ApiError(415, "uploaded file is not a PDF")

            loop = asyncio.get_running_loop()
            deadline = loop.time() + REQUEST_TIMEOUT

            def remaining() -> float:
                left = deadline - loop.time()
                if left <= 0:
                    raise RenderTimeout("request exceeded the 60s budget")
                return left

            total = await _page_count(pdf, remaining())
            wanted = _parse_pages(pages, total)

            async def render_one(number: int) -> dict[str, object]:
                async with PAGE_SLOT:
                    data = await _render_page(pdf, number, dpi, workdir, remaining())
                width, height = _png_size(data)
                return {
                    "page": number,
                    "width": width,
                    "height": height,
                    "pngBase64": base64.b64encode(data).decode("ascii"),
                }

            # Pages are independent processes, so they render together; gather
            # keeps the requested order. A failure in one page is re-raised as
            # the same ApiError/RenderTimeout a caller already knows, after the
            # others settle, so the refusal shape does not change.
            results = await asyncio.gather(
                *(render_one(number) for number in wanted), return_exceptions=True
            )
            for result in results:
                if isinstance(result, BaseException):
                    raise result
            rendered: list[dict[str, object]] = list(results)

            if not rendered:
                raise ApiError(500, "no pages were rendered")

            LOG.info(
                "rendered %d page(s) at %ddpi (%d bytes each) from a %d-byte upload",
                len(rendered),
                dpi,
                len(base64.b64decode(rendered[0]["pngBase64"])),
                size,
            )
            return {"pageCount": total, "rendered": rendered}
