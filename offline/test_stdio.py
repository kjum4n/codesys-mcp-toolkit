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
        print("PASS")


from tempfile import TemporaryDirectory

with TemporaryDirectory() as tmp:
    asyncio.run(main())
