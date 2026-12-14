"""Office files (PowerPoint, Word) turned into PDF, so the app can show them
with its own slide player instead of a third-party viewer.

The conversion runs LibreOffice headless in a fresh profile, one at a time,
with a time limit; the PDF is stored next to the original and reused.
"""
from __future__ import annotations

import asyncio
import os
import shutil
import tempfile

CONVERTIBLE = {"pptx", "ppt", "ppsx", "pps", "odp", "docx", "doc", "odt"}
_LOCK = asyncio.Semaphore(1)
TIMEOUT_S = 120


def available() -> bool:
    return bool(shutil.which("soffice") or shutil.which("libreoffice"))


async def to_pdf(data: bytes, ext: str) -> bytes | None:
    """The file as PDF, or None when it can't be converted here."""
    exe = shutil.which("soffice") or shutil.which("libreoffice")
    if not exe or ext not in CONVERTIBLE:
        return None
    async with _LOCK:
        with tempfile.TemporaryDirectory(prefix="slides-") as tmp:
            src = os.path.join(tmp, f"in.{ext}")
            with open(src, "wb") as fh:
                fh.write(data)
            proc = await asyncio.create_subprocess_exec(
                exe, f"-env:UserInstallation=file://{tmp}/profile", "--headless", "--norestore",
                "--convert-to", "pdf", "--outdir", tmp, src,
                stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
            )
            try:
                await asyncio.wait_for(proc.wait(), TIMEOUT_S)
            except asyncio.TimeoutError:
                proc.kill()
                return None
            out = os.path.join(tmp, "in.pdf")
            if not os.path.exists(out):
                return None
            with open(out, "rb") as fh:
                return fh.read()
