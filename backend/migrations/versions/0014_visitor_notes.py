"""Visitor notes: notes people leave on cells of a shared database.

Revision ID: 0014_visitor_notes
Revises: 0013_security_state
Create Date: 2026-12-19

A visitor to a published database selects cells (one, or a range of rows
and columns) and leaves a note there. The note, its anchor and the visitor's
name are shown to everyone who opens the page; where it came from (IP, the
place the IP or the browser's location points to, the device) is kept for
the page's owner only.
"""
from __future__ import annotations

from alembic import op

revision = "0014_visitor_notes"
down_revision = "0013_security_state"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        """
        CREATE TABLE IF NOT EXISTS page_visitor_notes (
          id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
          page_id      UUID        NOT NULL REFERENCES published_pages(id) ON DELETE CASCADE,
          anchor       JSONB       NOT NULL DEFAULT '{}'::jsonb,
          body         TEXT        NOT NULL,
          name         VARCHAR(80) NOT NULL,
          email        VARCHAR(200),
          visitor_id   VARCHAR(64),
          ip           VARCHAR(64),
          user_agent   VARCHAR(400),
          referer      VARCHAR(500),
          location     JSONB,
          created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          resolved_at  TIMESTAMPTZ,
          deleted_at   TIMESTAMPTZ
        )
        """
    )
    op.execute("CREATE INDEX IF NOT EXISTS pvn_page_created_idx ON page_visitor_notes (page_id, created_at)")


def downgrade() -> None:
    op.execute("DROP TABLE IF EXISTS page_visitor_notes")
