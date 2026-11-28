#!/usr/bin/env python3
"""Fetch Gradle Module Metadata (.module) files for every artifact in a local
Maven repo, and follow `available-at` redirects (Kotlin Multiplatform
artifacts such as androidx.annotation:annotation:1.6.0 redirect their JVM
variant to a -jvm module, e.g. androidx.annotation:annotation-jvm:1.6.0,
whose JAR holds the real classes; the plain .jar is an empty stub).

Usage: python3 fetch-modules.py <repo-dir>
"""
import json, os, re, subprocess, sys, xml.etree.ElementTree as ET

REPOS = [
    "https://dl.google.com/dl/android/maven2",
    "https://repo1.maven.org/maven2",
    "https://plugins.gradle.org/m2",
]
NS = "{http://maven.apache.org/POM/4.0.0}"

def curl(url):
    r = subprocess.run(["curl", "-sfL", "--max-time", "60", url],
                       capture_output=True)
    return r.stdout if r.returncode == 0 else None

def gp(g):
    return g.replace(".", "/")

class Repo:
    def __init__(self, repo):
        self.repo = repo
        self.done_modules = set()
        self.done_artifacts = set()
        self.stats = {"modules": 0, "redirects": 0, "failed": []}

    def path(self, g, a, v, fn):
        return os.path.join(self.repo, gp(g), a, v, fn)

    def fetch(self, g, a, v, fn):
        p = self.path(g, a, v, fn)
        if os.path.exists(p):
            with open(p, "rb") as f:
                return f.read()
        for base in REPOS:
            data = curl(f"{base}/{gp(g)}/{a}/{v}/{fn}")
            if data is not None:
                os.makedirs(os.path.dirname(p), exist_ok=True)
                with open(p, "wb") as f:
                    f.write(data)
                return data
        return None

    def packaging(self, g, a, v):
        pom = self.fetch(g, a, v, f"{a}-{v}.pom")
        if pom is None:
            return "jar"
        try:
            root = ET.fromstring(pom)
            el = root.find(f"{NS}packaging")
            return (el.text.strip() if el is not None and el.text else "jar")
        except Exception:
            return "jar"

    def fetch_module(self, g, a, v):
        key = (g, a, v)
        if key in self.done_modules:
            return
        self.done_modules.add(key)
        data = self.fetch(g, a, v, f"{a}-{v}.module")
        if data is None:
            return
        self.stats["modules"] += 1
        try:
            mod = json.loads(data)
        except Exception:
            return
        for variant in mod.get("variants", []):
            avail = variant.get("available-at")
            if not avail:
                continue
            attrs = variant.get("attributes", {})
            # Only follow JVM library variants (java-api / java-runtime).
            if attrs.get("org.jetbrains.kotlin.platform.type") != "jvm":
                continue
            if attrs.get("org.gradle.usage") not in ("java-api", "java-runtime"):
                continue
            tg, ta, tv = avail.get("group"), avail.get("module"), avail.get("version")
            if not (tg and ta and tv):
                continue
            self.stats["redirects"] += 1
            print(f"  redirect {g}:{a}:{v} [{variant.get('name')}] -> {tg}:{ta}:{tv}")
            # Fetch the target module's metadata, pom and artifact.
            self.fetch_module(tg, ta, tv)
            self.fetch(tg, ta, tv, f"{ta}-{tv}.pom")
            pkg = self.packaging(tg, ta, tv)
            ext = {"aar": "aar", "jar": "jar", "pom": "pom"}.get(pkg, "jar")
            if ext != "pom":
                akey = (tg, ta, tv, ext)
                if akey not in self.done_artifacts:
                    self.done_artifacts.add(akey)
                    d = self.fetch(tg, ta, tv, f"{ta}-{tv}.{ext}")
                    if d is None:
                        self.stats["failed"].append(f"{tg}:{ta}:{tv}.{ext}")

    def run(self):
        # Enumerate every artifact version dir in the repo.
        coords = []
        for root, dirs, files in os.walk(self.repo):
            rel = os.path.relpath(root, self.repo)
            parts = rel.split(os.sep)
            if len(parts) >= 3 and files:
                g = "/".join(parts[:-2]).replace("/", ".")
                a, v = parts[-2], parts[-1]
                coords.append((g, a, v))
        print(f"scanning {len(coords)} artifact versions for .module files ...")
        for (g, a, v) in coords:
            self.fetch_module(g, a, v)
        print(f"DONE: {self.stats['modules']} .module files, "
              f"{self.stats['redirects']} redirects followed")
        if self.stats["failed"]:
            print(f"FAILED ({len(self.stats['failed'])}):")
            for f in self.stats["failed"][:20]:
                print("  -", f)

if __name__ == "__main__":
    Repo(sys.argv[1]).run()
