"""Run a tableau-plugin script on Windows: its path guards compare against '/', so normalize abspath.

  python winrun.py "<plugin>/scripts/wire_datasource.py" <its args...>

Use for apply_plan.py, wire_datasource.py, declare_origins.py. Run package_twbx.py directly, not through this.
"""
import os, runpy, sys
_abspath = os.path.abspath
os.path.abspath = lambda p: _abspath(p).replace(chr(92), '/')
script = sys.argv[1]
sys.path.insert(0, os.path.dirname(_abspath(script)))
sys.argv = sys.argv[1:]
runpy.run_path(script, run_name='__main__')
