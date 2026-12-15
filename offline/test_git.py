"""Git integration checks over stdio. Temporary data only, no GitHub access."""
import asyncio
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from unittest.mock import patch

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

import git_versions as gv
from offline import index_xml

XML = """<project xmlns="http://www.plcopen.org/xml/tc6_0200">
<types><pous>
<pou name="Counter"><body><ST><text>x := 1;</text></ST></body></pou>
<pou name="Gate"><body><addData><data><CFC><block typeName="AND"/>
</CFC></data></addData></body></pou></pous></types></project>"""


async def check(tmp):
    project = tmp / "Пример.project"
    xml = tmp / "Пример.xml"
    raw = b"\x00before\r\n\xff"
    project.write_bytes(raw)
    xml.write_text(XML, encoding="utf8")
    server = StdioServerParameters(
        command=sys.executable, args=[str(Path(__file__).with_name("offline.py").resolve())],
        env={"CODESYS_GIT_HOME": str(tmp / "store"), "CODESYS_GIT_REMOTES": "{}"},
    )
    async with stdio_client(server) as (i, o), ClientSession(i, o) as s:
        await s.initialize()

        async def call(tool, fail=False, **kw):
            kw.setdefault("name", "Линия-1")
            r = await s.call_tool("codesys_git_" + tool, kw)
            assert bool(r.isError) == fail, r.content
            if not fail:
                return json.loads(r.content[0].text)
            return str(r.content)

        args = dict(message="Версия 1", project=str(project), xml=str(xml))
        await call("save", fail=True, name="../bad", **args)
        first = await call("save", **args)
        assert first["created"] and not (await call("save", **args))["created"]
        project.write_bytes(b"after")
        xml.write_text(XML.replace("1;", "2;").replace("AND", "OR"), encoding="utf8")
        second = await call("save", message="Second", project=str(project), xml=str(xml))
        history = (await call("history"))["commits"]
        assert [h["commit"] for h in history] == [second["commit"], first["commit"]]
        assert history[1]["message"] == "Версия 1"
        before = first["commit"]
        assert (await call("diff", before=before))["structural"]["operations"] == {"changed": 2}
        for pou, token in [("Counter", "x := 2"), ("Gate", 'typeName="OR"')]:
            rows = (await call("diff", before=before, pou=pou))["lines"]
            assert any(line.startswith("+") and token in line for line in rows)
        dest = tmp / "restored"
        result = await call("restore", revision=before, folder=str(dest))
        assert result["sha256"] == first["sha256"]
        assert (dest / "project.project").read_bytes() == raw
        await call("restore", revision="HEAD", folder=str(dest), fail=True)
        assert (dest / "project.project").read_bytes() == raw
        await call("diff", before="--help", fail=True)
        xml.write_text("<broken>")
        await call("save", fail=True, **args)
        assert (await call("history"))["head"] == second["commit"]
        await call("save", message="Binary only", project=str(project))
        assert (await call("diff", before=before))["status"] == "XML_REQUIRED_FOR_BLOCK_DIFF"
        error = await call("sync", target="test/demo", direction="push", confirm="", fail=True)
        assert "Remote disabled" in error


def remote_guards(tmp):
    with patch.dict(os.environ, CODESYS_GIT_REMOTES='{"demo":"sample/private"}',
                    CODESYS_GIT_HOME=str(tmp / "guard")), \
            patch.object(gv, "git") as git, \
            patch.object(gv.http.client, "HTTPSConnection") as connection:
        try:
            gv.sync("demo", "sample/private", "push", "")
        except ValueError as exc:
            assert "Confirm" in str(exc)
        else:
            raise AssertionError("Missing confirmation accepted")
        git.assert_not_called()
        response = connection.return_value.getresponse.return_value
        response.status = 200
        url = b"https://github.com/sample/private.git"
        for visibility, target in [("public", "sample/private"), ("private", "other/repo")]:
            git.side_effect = [url, b"password=test-only\n"]
            response.read.return_value = json.dumps(dict(visibility=visibility, full_name=target))
            try:
                gv.private_url(tmp, "sample/private")
            except ValueError as exc:
                assert "Only verified private" in str(exc)
            else:
                raise AssertionError("Invalid GitHub target accepted")


def local_sync(tmp):
    # Replace GitHub transport with a local, disposable bare repository.
    remote = tmp / "remote.git"
    remote.mkdir()
    gv.git(remote, "init", "-q", "--bare", ".")
    xml = tmp / "example.xml"
    xml.write_text(XML)
    original = gv.git

    def local_git(repo, *args, **kw):
        if args[0] in ("push", "fetch"):
            args = ("-c", "protocol.file.allow=always", *args)
        return original(repo, *args, **kw)

    def transfer(direction):
        return gv.sync("demo", "sample/private", direction, direction + " demo sample/private")

    with patch.dict(os.environ, CODESYS_GIT_REMOTES='{"demo":"sample/private"}',
                    CODESYS_GIT_HOME=str(tmp / "one")), \
            patch.object(gv, "private_url", return_value=str(remote)), \
            patch.object(gv, "git", local_git):
        rev = gv.snapshot("demo", "baseline", "", str(xml), index_xml)["commit"]
        assert transfer("push")["commit"] == rev
        os.environ["CODESYS_GIT_HOME"] = str(tmp / "two")
        assert transfer("pull")["commit"] == rev
        xml.write_text(XML.replace("1;", "3;"))
        new = gv.snapshot("demo", "next", "", str(xml), index_xml)["commit"]
        transfer("push")
        os.environ["CODESYS_GIT_HOME"] = str(tmp / "one")
        assert transfer("pull")["commit"] == new
        xml.write_text(XML.replace("1;", "4;"))
        local = gv.snapshot("demo", "local", "", str(xml), index_xml)["commit"]
        try:
            transfer("pull")
        except ValueError as exc:
            assert "fast-forward" in str(exc)
        else:
            raise AssertionError("Local history was rolled back")
        assert gv.head(gv.repository("demo")) == local


if __name__ == "__main__":
    with TemporaryDirectory() as folder:
        root = Path(folder).resolve()
        asyncio.run(check(root))
        remote_guards(root)
        local_sync(root)
        print("PASS")
