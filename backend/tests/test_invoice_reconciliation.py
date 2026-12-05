"""Invoice cards reconcile like for like: billed (GST included) equals cash
received + TDS kept back by clients + still to collect."""
from datetime import datetime, timezone

from app.services import invoice_query as Q


def rec(i, status, base, gross, received):
    return {"id": f"r{i}", "fields": {"Invoice Number": f"WM/{i}", "Payment Status": status,
                                     "Amount Raised": base, "Amount with Tax": gross,
                                     "Amount Received": received, "Raised Date": "2026-10-05"}}


def test_tds_is_settled_money_and_everything_adds_up():
    now = datetime(2026, 12, 5, tzinfo=timezone.utc)
    rows = [
        rec(1, "Paid", 160000, 188800, 172800),     # the example: 10% TDS on the base
        rec(2, "Pending", 100000, 118000, 0),       # still owed, GST included
        rec(3, "Cancelled", 50000, 59000, 0),       # left out everywhere
    ]
    out = Q.py_aggregates(rows, Q.build_query(), now)
    assert out["billed"] == 188800 + 118000
    assert out["collected"] == 172800
    assert out["tds"] == 16000
    assert out["to_collect"] == 118000
    assert out["billed"] == out["collected"] + out["tds"] + out["to_collect"]
    assert out["settled"] == 188800
    assert out["settled_rate"] == round(188800 / 306800 * 100, 2)
    assert out["tds_rate"] == 10.0
