"""View engagement: how long a shared page was open, and copy / print attempts.

Revision ID: 0015_view_engagement
Revises: 0014_visitor_notes
Create Date: 2026-12-23

Each open of a published page is one `page_views` row. The viewer's browser
sends a random `session_key` with it, then quietly reports back how long the
page stayed open and in view, how far it was read, and any copy or print
attempt. Those land in `engagement` (JSONB) and `last_seen`, updated in place
for the matching row. Only the page's owner ever sees any of this.
"""
from __future__ import annotations

from alembic import op

revision = "0015_view_engagement"
down_revision = "0014_visitor_notes"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("ALTER TABLE page_views ADD COLUMN IF NOT EXISTS session_key VARCHAR(64)")
    op.execute("ALTER TABLE page_views ADD COLUMN IF NOT EXISTS engagement JSONB")
    op.execute("ALTER TABLE page_views ADD COLUMN IF NOT EXISTS last_seen TIMESTAMPTZ")
    op.execute("CREATE INDEX IF NOT EXISTS pv_page_session_idx ON page_views (page_id, session_key, viewed_at DESC)")


def downgrade() -> None:
    op.execute("DROP INDEX IF EXISTS pv_page_session_idx")
    op.execute("ALTER TABLE page_views DROP COLUMN IF EXISTS session_key")
    op.execute("ALTER TABLE page_views DROP COLUMN IF EXISTS engagement")
    op.execute("ALTER TABLE page_views DROP COLUMN IF EXISTS last_seen")
