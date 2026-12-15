import sys, asyncio, json
from pathlib import Path
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


async def main():
    async with (
        stdio_client(
            StdioServerParameters(
                command=sys.executable,
                args=[str(Path(__file__).with_name("offline.py").resolve())],
            )
        ) as (i, o),
        ClientSession(i, o) as s,
    ):
        await s.initialize()
        print([t.name for t in (await s.list_tools()).tools])

        async def call(tool, **kw):
            r = await s.call_tool("codesys_" + tool, kw)
            assert not r.isError, r.content
            return json.loads(r.content[0].text)

        root = '<project xmlns="http://www.plcopen.org/xml/tc6_0200"><addData><data><resource><addData><data>{}</data></addData></resource></data></addData></project>'
        a, b, c, d = [str(Path(tmp, x + ".xml").resolve()) for x in "abcd"]
        for p, v in zip(
            [a, b, c, d],
            [
                '<pou name="A"/>',
                '<pou name="A"><body/></pou><pou name="B"/>',
                "",
                '<pou name="A"/> ',
            ],
        ):
            Path(p).write_text(root.format(v))
        assert (await call("catalog", folder=tmp))["total"] == 4
        assert (await call("outline", path=a))["counts"] == {"pou": 1}
        assert (await call("diff", before=a, after=a))["total"] == 0
        for x, y, op in [(a, b, "added"), (b, a, "removed")]:
            assert (await call("diff", before=x, after=y))["operations"] == {
                op: 1,
                "changed": 1,
            }
        assert (await call("diff", before=a, after=d))[
            "status"
        ] == "UNINDEXED_DIFFERENCES"
        r = await s.call_tool("codesys_diff", dict(before=a, after=c))
        assert r.isError and "EMPTY_INDEX" in str(r.content)

        # SP17 exports both a combined list and per-attribute sections.
        mixed = """
        <globalVars name="IO">
          <variable name="a"/><variable name="b"/>
          <addData><data><MixedAttrsVarList>
            <globalVars name="IO"><variable name="a"/></globalVars>
            <globalVars name="IO" retain="true"><variable name="b"/></globalVars>
          </MixedAttrsVarList></data></addData>
        </globalVars>"""
        block = """
        <pou name="Drive">
          <interface><inputVars><variable name="cmd"><type><BOOL/></type></variable></inputVars></interface>
          <addData><data><Method name="Start">
            <interface><inputVars><variable name="cmd"><type><INT/></type></variable></inputVars></interface>
          </Method></data></addData>
        </pou>"""
        for version in ("0200", "0201"):
            xml = root.replace("0200", version).format(mixed + block)
            Path(a).write_text(xml)
            index = (await call("outline", path=a))["objects"]
            assert "/globalVars:IO/globalVars:IO/variable:globalVars:a" in index
            assert "/globalVars:IO/globalVars:IO[retain]/variable:globalVars:b" in index
            assert index["/pou:Drive/variable:inputVars:cmd"]["type"] == "BOOL"
            method_input = "/pou:Drive/method:Start/variable:inputVars:cmd"
            assert index[method_input]["type"] == "INT"
            Path(b).write_text(xml.replace("<INT/>", "<DINT/>"))
            diff = await call("diff", before=a, after=b)
            assert {row["name"] for row in diff["changes"]} == {"/pou:Drive", method_input}
            # Two different declarations in the same scope must still fail.
            Path(c).write_text(xml.replace(' retain="true"', ""))
            r = await s.call_tool("codesys_outline", dict(path=c))
            assert r.isError and "Ambiguous declarations" in str(r.content)
        print("PASS")


from tempfile import TemporaryDirectory

with TemporaryDirectory() as tmp:
    asyncio.run(main())
