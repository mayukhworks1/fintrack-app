"""A PowerPoint attachment served as PDF for the in-app slide player."""
import asyncio

import pytest
from fastapi import HTTPException

import app.routers.pages as P
from app.services import slides, storage


def run(coro):
    return asyncio.run(coro)


@pytest.fixture
def store(monkeypatch):
    files = {"pages/2026/12/ab-deck.pptx": b"PPTX"}
    async def read_bytes(path):
        return files.get(path)
    async def upload_bytes(data, path, content_type="application/octet-stream"):
        files[path] = data
    monkeypatch.setattr(storage, "read_bytes", read_bytes)
    monkeypatch.setattr(storage, "upload_bytes", upload_bytes)
    return files


def test_converts_once_and_reuses_the_pdf(store, monkeypatch):
    calls = []
    async def to_pdf(data, ext):
        calls.append(ext)
        return b"%PDF-1.7 deck"
    monkeypatch.setattr(slides, "to_pdf", to_pdf)
    r = run(P.public_page_asset("pages/2026/12/ab-deck.pptx", as_="pdf"))
    assert r.media_type == "application/pdf" and r.body == b"%PDF-1.7 deck"
    assert store["pages/2026/12/ab-deck.pptx.pdf"] == b"%PDF-1.7 deck"
    run(P.public_page_asset("pages/2026/12/ab-deck.pptx", as_="pdf"))
    assert calls == ["pptx"]


def test_unconvertible_or_failed(store, monkeypatch):
    async def to_pdf(data, ext):
        return None
    monkeypatch.setattr(slides, "to_pdf", to_pdf)
    with pytest.raises(HTTPException) as e:
        run(P.public_page_asset("pages/2026/12/ab-deck.pptx", as_="pdf"))
    assert e.value.status_code == 503
    with pytest.raises(HTTPException) as e:
        run(P.public_page_asset("pages/2026/12/x.png", as_="pdf"))
    assert e.value.status_code == 400
    with pytest.raises(HTTPException) as e:
        run(P.public_page_asset("other/x.pptx", as_="pdf"))
    assert e.value.status_code == 400


@pytest.mark.skipif(not slides.available(), reason="LibreOffice not installed")
def test_real_conversion_of_a_tiny_file():
    import io, zipfile
    # A minimal Word document is enough to prove the converter runs.
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
        z.writestr("_rels/.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
        z.writestr("word/document.xml", '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>')
    pdf = asyncio.run(slides.to_pdf(buf.getvalue(), "docx"))
    assert pdf and pdf.startswith(b"%PDF")
