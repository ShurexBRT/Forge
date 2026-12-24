#!/usr/bin/env python3
"""Replay the reviewed historical baseline in an empty, disposable PG17 fixture only."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parent.parent
BASE = json.loads((ROOT / "qa/forge-migration-baseline.json").read_text())
DIR = ROOT / "supabase/migrations"
FIXTURE_DB = "forge_replay"

def validate_files():
    files=sorted(DIR.glob("*.sql"))
    names=[p.name for p in files]
    expected=[m["file"] for m in BASE["migrations"]]
    if names[:len(expected)] != expected:
        raise SystemExit(f"Migration history mismatch: missing={sorted(set(expected)-set(names))}, unexpected historical={sorted(set(names[:len(expected)])-set(expected))}")
    for path,m in zip(files,BASE["migrations"]):
        if hashlib.sha256(path.read_bytes()).hexdigest()!=m["source_sha256"]:
            raise SystemExit(f"Historical migration changed: {path.name}")
    versions=[name.split("_",1)[0] for name in names]
    if any(not re.fullmatch(r"[0-9]{14}",v) for v in versions) or len(set(versions)) != len(versions):
        raise SystemExit("Invalid/duplicate migration versions")
    print(f"Verified {len(expected)} baseline migration files; {len(files)-len(expected)} newer migrations",flush=True)
    return files

def psql(*args, capture=False):
    # Do not accept any remote URL, linked project or inherited PG* variables.
    env={k:v for k,v in os.environ.items() if not k.startswith("PG")}
    env["PGPASSWORD"]="forge_fixture_only"
    result=subprocess.run(["psql","-X","-h","127.0.0.1","-p","5432","-U","postgres","-d",FIXTURE_DB,"-v","ON_ERROR_STOP=1",*args],env=env,text=True,check=True,capture_output=capture)
    return result.stdout if capture else None

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--check-files-only",action="store_true")
    args=parser.parse_args()
    files=validate_files()
    if args.check_files_only:
        return
    # The CI service owns this marker; never bootstrap an existing database.
    guard=psql("-At","-c","select current_database(), current_setting('server_version_num')::int / 10000, to_regnamespace('auth') is null, (select count(*) from pg_class c join pg_namespace n on c.relnamespace=n.oid where n.nspname='public' and c.relkind='r')",capture=True).strip()
    if guard!="forge_replay|17|t|0":
        raise SystemExit(f"Refusing non-empty or incompatible fixture: {guard}")
    psql("-1","-f",str(ROOT/"qa/forge-postgres-bootstrap.sql"))
    for path in files[:len(BASE["migrations"])]:
        print(f"Replaying {path.name}",flush=True)
        psql("-1","-f",str(path))
    actual={}
    for line in psql("-At","-f",str(ROOT/"qa/forge-catalog-signature.sql"),capture=True).splitlines():
        area,count,digest=line.split("|")
        actual[area]={"count":int(count),"sha256":digest}
    expected={m["area"]:{"count":m["count"],"sha256":m["sha256"]} for m in BASE["catalog"]}
    if actual!=expected:
        for area in sorted(set(actual)|set(expected)):
            if actual.get(area)!=expected.get(area):
                print(f"Catalog drift {area}: expected={expected.get(area)} actual={actual.get(area)}",flush=True)
        raise SystemExit("Historical schema replay differs from captured production catalog")
    print("All seven catalog signatures match the live baseline.",flush=True)
    psql("-1","-f",str(ROOT/"qa/forge-baseline-smoke.sql"))
    for path in files[len(BASE["migrations"]):]:
        print(f"Replaying newer migration {path.name}",flush=True)
        psql("-1","-f",str(path))
    print("Disposable PostgreSQL replay passed.",flush=True)

if __name__=="__main__":
    main()
