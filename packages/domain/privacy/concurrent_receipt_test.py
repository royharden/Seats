"""Local SQLite contract checks. Two connections share one ephemeral synthetic database."""
import sqlite3
import unittest
from pathlib import Path
from uuid import uuid4


class ConcurrentReceipts(unittest.TestCase):
    def test_overlapping_ward_writers_preserve_first_signer(self):
        ddl = Path(__file__).with_name("proposed-policy-acceptance.sql").read_text(encoding="utf-8")
        start = ddl.index("CREATE TABLE public.privacy_policy_receipt")
        statement = ddl[start:ddl.index(");", start) + 2]
        for first, second in (("alpha", "beta"), ("beta", "alpha")):
            with self.subTest(first=first):
                uri = f"file:{uuid4()}?mode=memory&cache=shared"
                a, b = [sqlite3.connect(uri, uri=True, isolation_level=None) for _ in range(2)]
                try:
                    for conn in (a, b):
                        conn.execute("PRAGMA foreign_keys=ON")
                    a.execute("CREATE TABLE dispatch_policy_acceptance(tenant_id text,policy_digest text,"
                              "PRIMARY KEY(tenant_id,policy_digest))")
                    a.execute(statement.replace("public.", "").replace("DEFAULT clock_timestamp()", "DEFAULT CURRENT_TIMESTAMP"))
                    a.execute("INSERT INTO dispatch_policy_acceptance VALUES ('ward-A','edition-2')")
                    sql = ("INSERT INTO privacy_policy_receipt(tenant_id,policy_digest,person_id,authority_id) "
                           "VALUES ('ward-A','edition-2',?,?) ON CONFLICT (tenant_id,policy_digest) DO NOTHING")
                    a.execute("BEGIN")
                    self.assertEqual(a.execute(sql, (first, first)).rowcount, 1)
                    b.execute("BEGIN")
                    with self.assertRaises(sqlite3.OperationalError) as refusal:
                        b.execute(sql, (second, second))
                    self.assertEqual(refusal.exception.sqlite_errorcode & 255, sqlite3.SQLITE_LOCKED)
                    b.rollback()
                    a.commit()
                    b.execute("BEGIN")
                    self.assertEqual(b.execute(sql, (second, second)).rowcount, 0)
                    b.commit()
                    self.assertEqual(b.execute("SELECT person_id,authority_id FROM privacy_policy_receipt").fetchall(),
                                     [(first, first)])
                finally:
                    b.close()
                    a.close()


if __name__ == "__main__":
    unittest.main()
