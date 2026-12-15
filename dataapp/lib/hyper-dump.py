"""Dump the first user table of a .hyper to CSV for the dataapp simulator.
usage: python hyper-dump.py <in.hyper> <out.csv>"""
import csv, sys
from tableauhyperapi import HyperProcess, Telemetry, Connection, CreateMode

src, out = sys.argv[1], sys.argv[2]
with HyperProcess(Telemetry.DO_NOT_SEND_USAGE_DATA_TO_TABLEAU, parameters={"log_config": ""}) as hp:
    with Connection(hp.endpoint, src, CreateMode.NONE) as cx:
        table = None
        for schema in cx.catalog.get_schema_names():
            names = cx.catalog.get_table_names(schema)
            if names:
                table = names[0]
                break
        if table is None:
            sys.exit("no tables in " + src)
        cols = [c.name.unescaped for c in cx.catalog.get_table_definition(table).columns]
        with open(out + ".tmp", "w", newline="", encoding="utf-8") as f:
            w = csv.writer(f)
            w.writerow(cols)
            with cx.execute_query(f"SELECT * FROM {table}") as rs:
                for row in rs:
                    w.writerow(["" if v is None else (v.to_datetime().isoformat() if hasattr(v, "to_datetime") else (v.to_date().isoformat() if hasattr(v, "to_date") else v)) for v in row])
import os
os.replace(out + ".tmp", out)
