"""PLCopen XML analysis and isolated Git snapshots for CODESYS."""

from pathlib import Path
from hashlib import sha256
from collections import Counter
from defusedxml.ElementTree import fromstring
from mcp.server.fastmcp import FastMCP
from git_versions import register, start_watcher

app = FastMCP("codesys-offline")


def digest(b):
    return sha256(b).hexdigest()


def tag(n):
    return n.tag.split("}")[-1]


def tree(n):
    v = n.text or ""
    return [
        n.tag,
        sorted(n.attrib.items()),
        v if v.strip() else "",
        [(tree(c), c.tail if (c.tail or "").strip() else "") for c in n],
    ]


def read(path):
    p = Path(path)
    if not p.is_absolute() or p.suffix.lower() != ".xml" or not p.is_file():
        raise ValueError("Expected absolute PLCopen .xml file path")
    with p.open("rb") as f:
        raw = f.read(32 * 1024 * 1024 + 1)
    if len(raw) > 32 * 1024 * 1024:
        raise ValueError("XML exceeds 32 MiB")
    return index_xml(raw)


def index_xml(raw):
    root = fromstring(raw, forbid_dtd=True)
    ns = root.tag.removesuffix("project")
    if tag(root) != "project" or ns not in (
        "{http://www.plcopen.org/xml/tc6_0200}",
        "{http://www.plcopen.org/xml/tc6_0201}",
    ):
        raise ValueError("Unsupported PLCopen namespace")
    idx = {}
    mirrors = 0

    def walk(n, scope="", group=""):
        nonlocal mirrors
        t = tag(n)
        name = n.get("name", "")
        # CODESYS uses capitalized Method inside PLCopen addData.
        if t == "Method":
            t = "method"
        # MixedAttrsVarList repeats the GVL name for each storage class.
        # Keep those sections distinct without changing ordinary list paths.
        if t == "globalVars":
            for attr in ("retain", "nonretain", "constant", "persistent"):
                if n.get(attr, "").strip().lower() in ("true", "1"):
                    name += f"[{attr}]"
        if (
            t in ("resource", "configuration", "action", "transition", "method")
            and name
        ):
            scope += "/" + t + ":" + name
        if t.endswith("Vars") or t == "struct":
            group = t
        if (
            (t != "variable" or (name and group))
            and n.tag.startswith(ns)
            and t in ("pou", "globalVars", "dataType", "variable")
        ):
            kind = (
                ("field" if group == "struct" else "variable") if t == "variable" else t
            )
            key = (
                scope
                + "/"
                + kind
                + ":"
                + (group + ":" if t == "variable" else "")
                + name
            )
            sig = digest(repr(tree(n)).encode())
            obj = {"sha256": sig}
            if t == "variable":
                typ = n.find(ns + "type")
                if typ is not None and len(typ):
                    obj["type"] = typ[0].get("name", tag(typ[0]))
                obj["address"] = n.get("address")
            if key in idx:
                if idx[key] != obj:
                    raise ValueError("Ambiguous declarations: " + key)
                mirrors += 1
            idx[key] = obj
            scope = key
        for c in n:
            walk(c, scope, group)

    walk(root)
    if not idx:
        raise ValueError("EMPTY_INDEX: no supported objects, comparison unavailable")
    return {
        "sha256": digest(raw),
        "counts": dict(Counter(k.rsplit("/", 1)[-1].split(":")[0] for k in idx)),
        "identical_duplicates": mirrors,
        "status": "SUPPORTED_ONLY",
        "limits": "Structural XML only. Parent hashes include children, comments and layout. Vendor extensions not interpreted.",
    }, idx


@app.tool()
def codesys_catalog(folder: str, offset: int = 0) -> dict:
    """List up to 100 XML candidates recursively in an absolute local export directory."""
    p = Path(folder)
    if not p.is_absolute() or not p.is_dir() or offset < 0:
        raise ValueError("Expected an absolute directory and nonnegative offset")
    files = sorted(str(x) for x in p.rglob("*.xml") if x.is_file())
    return {"total": len(files), "files": files[offset : offset + 100]}


@app.tool()
def codesys_outline(path: str, contains: str = "", offset: int = 0) -> dict:
    """Index PLCopen XML by scoped name. Filter names, page by 100."""
    meta, items = read(path)
    keys = sorted(k for k in items if contains.casefold() in k.casefold())
    return dict(
        meta,
        matched=len(keys),
        objects={k: items[k] for k in keys[offset : offset + 100]},
    )


@app.tool()
def codesys_diff(before: str, after: str, offset: int = 0) -> dict:
    """Compare two absolute PLCopen XML paths. Structural changes, not logic equivalence. Page by 100."""
    return compare(read(before), read(after), offset)


def compare(left, right, offset=0):
    a, x = left
    b, y = right
    rows = []
    for k in sorted(x.keys() | y.keys()):
        if x.get(k) != y.get(k):
            op = "added" if k not in x else "removed" if k not in y else "changed"
            rows.append(dict(name=k, operation=op, before=x.get(k), after=y.get(k)))
    same = a["sha256"] == b["sha256"]
    return dict(
        before=a,
        after=b,
        bytes_equal=same,
        total=len(rows),
        status="UNINDEXED_DIFFERENCES" if not same and not rows else "SUPPORTED_ONLY",
        operations=dict(Counter(r["operation"] for r in rows)),
        changes=rows[offset : offset + 100],
    )


register(app, index_xml, compare)

if __name__ == "__main__":
    start_watcher(index_xml)
    app.run()
