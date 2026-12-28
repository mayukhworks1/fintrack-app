"""Visitor intelligence: a persistent visitor id and per-section read times.

Revision ID: 0016_visitor_intel
Revises: 0015_view_engagement
Create Date: 2026-12-28

Each page open already records engagement (time, scroll, copies). This adds a
`visitor_id` the browser keeps between visits, so repeat visits by the same
person group into one visitor, and lets per-section read time (stored inside
engagement) power a "which parts were read" heatmap. The id is a random value
in the visitor's own browser — no account, no personal data.
"""
from __future__ import annotations

from alembic import op

revision = "0016_visitor_intel"
down_revision = "0015_view_engagement"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("ALTER TABLE page_views ADD COLUMN IF NOT EXISTS visitor_id VARCHAR(64)")
    op.execute("CREATE INDEX IF NOT EXISTS pv_page_visitor_idx ON page_views (page_id, visitor_id, viewed_at DESC)")


def downgrade() -> None:
    op.execute("DROP INDEX IF EXISTS pv_page_visitor_idx")
    op.execute("ALTER TABLE page_views DROP COLUMN IF EXISTS visitor_id")
