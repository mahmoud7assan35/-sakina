#!/usr/bin/env python3
"""Fetch a Maven dependency closure into a local file-based Maven repo.

Resolves POMs (parents, properties, dependencyManagement incl. BOM imports,
version ranges, exclusions, optional deps) from Google Maven / Maven Central /
plugins.gradle.org using curl (which works through the sandbox egress proxy),
and downloads each artifact (.pom + .aar/.jar) into a local Maven repo layout
so Gradle can build --offline from it via an init script.

Usage: python3 fetch-deps.py <repo-dir> <group:artifact:version> [...]
"""
import os, re, subprocess, sys, xml.etree.ElementTree as ET
from collections import deque

REPOS = [
    "https://dl.google.com/dl/android/maven2",
    "https://repo1.maven.org/maven2",
    "https://plugins.gradle.org/m2",
]
NS = "{http://maven.apache.org/POM/4.0.0}"

def curl(url):
    r = subprocess.run(["curl", "-sfL", "--max-time", "60", url],
                       capture_output=True)
    if r.returncode != 0:
        return None
    return r.stdout

def group_path(g):
    return g.replace(".", "/")

class Pom:
    def __init__(self, g, a, v, xml_bytes):
        self.g, self.a, self.v = g, a, v
        self.root = ET.fromstring(xml_bytes)
        self.props = {}
        self.parent = None
        self.dep_mgmt = {}   # (g,a) -> version
        self.deps = []       # dicts
        self.packaging = "jar"
        self.relocation = None
        self._parse()

    def _text(self, el, tag):
        c = el.find(f"{NS}{tag}")
        return c.text.strip() if c is not None and c.text else None

    def _parse(self):
        r = self.root
        self.packaging = self._text(r, "packaging") or "jar"
        # relocation
        dm = r.find(f"{NS}distributionManagement")
        if dm is not None:
            rel = dm.find(f"{NS}relocation")
            if rel is not None:
                self.relocation = (self._text(rel, "groupId"),
                                   self._text(rel, "artifactId"),
                                   self._text(rel, "version"))
        # parent
        p = r.find(f"{NS}parent")
        if p is not None:
            self.parent = (self._text(p, "groupId"), self._text(p, "artifactId"),
                           self._text(p, "version"))
        # properties
        props = r.find(f"{NS}properties")
        if props is not None:
            for ch in props:
                tag = ch.tag.replace(NS, "")
                if ch.text:
                    self.props[tag] = ch.text.strip()
        # dependencyManagement
        dm = r.find(f"{NS}dependencyManagement")
        if dm is not None:
            deps = dm.find(f"{NS}dependencies")
            if deps is not None:
                for d in deps.findall(f"{NS}dependency"):
                    self._record_mgmt(d)
        # dependencies
        deps = r.find(f"{NS}dependencies")
        if deps is not None:
            for d in deps.findall(f"{NS}dependency"):
                self.deps.append(self._dep_dict(d))

    def _dep_dict(self, d):
        def t(tag):
            c = d.find(f"{NS}{tag}")
            return c.text.strip() if c is not None and c.text else None
        excl = set()
        ex = d.find(f"{NS}exclusions")
        if ex is not None:
            for e in ex.findall(f"{NS}exclusion"):
                excl.add((t2(e, "groupId"), t2(e, "artifactId")))
        return {"g": t("groupId"), "a": t("artifactId"), "v": t("version"),
                "scope": t("scope") or "compile", "type": t("type") or "jar",
                "optional": (t("optional") == "true"), "exclusions": excl}

    def _record_mgmt(self, d):
        g, a, v = (self._t(d, "groupId"), self._t(d, "artifactId"),
                   self._t(d, "version"))
        scope = self._t(d, "scope")
        typ = self._t(d, "type")
        if scope == "import" and typ == "pom" and g and a and v:
            self.dep_mgmt[(g, a)] = ("__import__", v)
        elif g and a and v:
            self.dep_mgmt[(g, a)] = ("version", v)

    @staticmethod
    def _t(el, tag):
        c = el.find(f"{NS}{tag}")
        return c.text.strip() if c is not None and c.text else None

def t2(el, tag):
    c = el.find(f"{NS}{tag}")
    return c.text.strip() if c is not None and c.text else None


class Resolver:
    def __init__(self, repo_dir):
        self.repo = repo_dir
        self.pom_cache = {}      # (g,a,v) -> Pom
        self.fetched = set()     # (g,a,v) artifact files written
        self.pom_written = set()
        self.stats = {"poms": 0, "artifacts": 0, "failed": []}

    def fetch_bytes(self, path):
        for base in REPOS:
            data = curl(base + "/" + path)
            if data is not None:
                return data
        return None

    def repo_path(self, g, a, v, filename):
        return os.path.join(self.repo, group_path(g), a, v, filename)

    def write_file(self, g, a, v, filename, data):
        p = self.repo_path(g, a, v, filename)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "wb") as f:
            f.write(data)
        return p

    def get_pom(self, g, a, v):
        key = (g, a, v)
        if key in self.pom_cache:
            return self.pom_cache[key]
        path = f"{group_path(g)}/{a}/{v}/{a}-{v}.pom"
        # Re-use a POM already on disk (fast re-runs).
        disk = os.path.join(self.repo, path)
        if os.path.exists(disk):
            with open(disk, "rb") as f:
                data = f.read()
        else:
            data = self.fetch_bytes(path)
        if data is None:
            self.stats["failed"].append(f"pom {g}:{a}:{v}")
            return None
        try:
            pom = Pom(g, a, v, data)
        except Exception as e:
            self.stats["failed"].append(f"parse pom {g}:{a}:{v}: {e}")
            return None
        self.pom_cache[key] = pom
        if key not in self.pom_written:
            self.write_file(g, a, v, f"{a}-{v}.pom", data)
            self.pom_written.add(key)
            self.stats["poms"] += 1
        if pom.relocation:
            rg, ra, rv = pom.relocation
            if rg and ra:
                rv = rv or v
                print(f"  relocate {g}:{a}:{v} -> {rg}:{ra}:{rv}")
                return self.get_pom(rg, ra, rv)
        return pom

    def get_metadata_versions(self, g, a):
        path = f"{group_path(g)}/{a}/maven-metadata.xml"
        data = self.fetch_bytes(path)
        if data is None:
            return []
        try:
            root = ET.fromstring(data)
            vers = []
            for v in root.iter("version"):
                if v.text:
                    vers.append(v.text.strip())
            return vers
        except Exception:
            return []

    _RANGE_RE = re.compile(r"^([\[\(])([^,]*),([^,\]\)]*)?([\]\)])$")

    def resolve_version(self, ver, g, a):
        ver = ver.strip()
        # Single-version range "[x]" means exactly version x.
        m1 = re.match(r"^\[([^\[\],]+)\]$", ver)
        if m1:
            return m1.group(1).strip()
        m = self._RANGE_RE.match(ver)
        if not m:
            return ver
        lo_bracket, lo, hi, hi_bracket = m.groups()
        cands = self.get_metadata_versions(g, a)
        def keyfn(x):
            parts = re.split(r"[.\-]", x)
            out = []
            for p in parts:
                out.append((0, int(p)) if p.isdigit() else (1, p))
            return out
        best = None
        for c in cands:
            if lo and (keyfn(c) < keyfn(lo) or (lo_bracket == "(" and keyfn(c) == keyfn(lo))):
                continue
            if hi and (keyfn(c) > keyfn(hi) or (hi_bracket == ")" and keyfn(c) == keyfn(hi))):
                continue
            if best is None or keyfn(c) > keyfn(best):
                best = c
        return best

    def subst(self, text, props):
        if text is None:
            return None
        def repl(m):
            k = m.group(1)
            return props.get(k, m.group(0))
        prev = None
        cur = text
        for _ in range(10):
            if cur == prev:
                break
            prev = cur
            cur = re.sub(r"\$\{([^}]+)\}", repl, cur)
        return cur

    def collect_props_and_mgmt(self, pom):
        """Walk parent chain, merging properties (child wins) and
        dependencyManagement (nearest wins), expanding BOM imports."""
        props = {}
        mgmt = {}
        chain = []
        cur = pom
        seen = set()
        while cur is not None and (cur.g, cur.a, cur.v) not in seen:
            seen.add((cur.g, cur.a, cur.v))
            chain.append(cur)
            if cur.parent:
                pg, pa, pv = cur.parent
                cur = self.get_pom(pg, pa, pv)
            else:
                cur = None
        # parents first so child overrides
        for p in reversed(chain):
            props.update(p.props)
            for k, val in p.dep_mgmt.items():
                if k not in mgmt:
                    mgmt[k] = val
        # Maven built-ins for the project whose deps we are resolving.
        props["project.version"] = chain[0].v
        props["project.groupId"] = chain[0].g
        props["project.artifactId"] = chain[0].a
        # expand BOM imports (iterate until stable)
        for _ in range(5):
            changed = False
            for k, val in list(mgmt.items()):
                if val[0] == "__import__":
                    bom = self.get_pom(k[0], k[1], self.subst(val[1], props))
                    if bom is not None:
                        bprops, bmgmt = self.collect_props_and_mgmt(bom)
                        for bk, bv in bmgmt.items():
                            if bk not in mgmt:
                                mgmt[bk] = bv
                                changed = True
                        for bk, bv in bprops.items():
                            props.setdefault(bk, bv)
                    mgmt[k] = ("version", val[1])
                    changed = True
            if not changed:
                break
        # Substitute placeholders in dependencyManagement keys/values so
        # lookups with resolved coordinates match (e.g. groupId
        # "${project.groupId}" in a parent's dependencyManagement).
        norm_mgmt = {}
        for (mg, ma), val in mgmt.items():
            ng = self.subst(mg, props)
            na = self.subst(ma, props)
            nv = (val[0], self.subst(val[1], props))
            if ng and na:
                norm_mgmt[(ng, na)] = nv
        mgmt = norm_mgmt
        return props, mgmt

    def download_artifact(self, g, a, v, packaging):
        ext = {"aar": "aar", "jar": "jar", "pom": "pom",
               "bundle": "jar", "apk": "apk", "zip": "zip"}.get(packaging, "jar")
        if ext == "pom":
            return True
        key = (g, a, v)
        if key in self.fetched:
            return True
        # Re-use an artifact file already on disk.
        disk = os.path.join(self.repo, group_path(g), a, v, f"{a}-{v}.{ext}")
        if os.path.exists(disk):
            self.fetched.add(key)
            return True
        path = f"{group_path(g)}/{a}/{v}/{a}-{v}.{ext}"
        data = self.fetch_bytes(path)
        if data is None:
            self.stats["failed"].append(f"artifact {g}:{a}:{v}.{ext}")
            return False
        self.write_file(g, a, v, f"{a}-{v}.{ext}", data)
        self.fetched.add(key)
        self.stats["artifacts"] += 1
        return True

    def resolve(self, roots):
        """roots: list of (g,a,v). Breadth-first over the dependency graph."""
        queue = deque()
        for (g, a, v) in roots:
            queue.append((g, a, v, "compile", set(), 0))
        seen_edge = set()
        while queue:
            g, a, v, scope, exclusions, depth = queue.popleft()
            v = self.resolve_version(v, g, a)
            if v is None:
                self.stats["failed"].append(f"no version for range {g}:{a}")
                continue
            edge = (g, a, v)
            pom = self.get_pom(g, a, v)
            if pom is None:
                continue
            self.download_artifact(g, a, v, pom.packaging)
            if scope in ("test", "provided"):
                continue  # no transitive deps
            props, mgmt = self.collect_props_and_mgmt(pom)
            # Maven built-ins for the current project.
            props.setdefault("project.version", v)
            props.setdefault("project.groupId", g)
            props.setdefault("project.artifactId", a)
            for d in pom.deps:
                dg, da = self.subst(d["g"], props), self.subst(d["a"], props)
                if dg is None or da is None:
                    continue
                if d["optional"]:
                    continue
                if (dg, da) in exclusions:
                    continue
                if (dg, "*") in exclusions or ("*", da) in exclusions:
                    continue
                ds = d["scope"]
                if ds not in ("compile", "runtime", "provided", "test"):
                    continue
                dv = d["v"]
                if dv is None:
                    mv = mgmt.get((dg, da))
                    if mv is None:
                        continue
                    dv = mv[1]
                dv = self.subst(dv, props)
                if dv is None:
                    continue
                dv = self.resolve_version(dv, dg, da)
                if dv is None:
                    continue
                new_excl = set(exclusions) | set(d["exclusions"])
                key = (dg, da, dv, ds)
                if key in seen_edge:
                    continue
                seen_edge.add(key)
                queue.append((dg, da, dv, ds, new_excl, depth + 1))
        return self.stats


if __name__ == "__main__":
    repo = sys.argv[1]
    roots = []
    for spec in sys.argv[2:]:
        g, a, v = spec.split(":")
        roots.append((g, a, v))
    r = Resolver(repo)
    stats = r.resolve(roots)
    print(f"\nDONE: {stats['poms']} poms, {stats['artifacts']} artifacts")
    if stats["failed"]:
        print(f"FAILED ({len(stats['failed'])}):")
        for f in stats["failed"][:50]:
            print("  -", f)
