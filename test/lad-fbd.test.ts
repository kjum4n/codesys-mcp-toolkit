import { describe, it, expect } from "vitest";
import { input, plan, diagram } from "../src/codesys/lad-fbd.js";

const latch = {all:["xEnable","not xFault"],any:["xStart","XRUN"],to:"xRun"};
function make(language:string, networks:unknown[] = [latch]) {
  return plan(input.parse({mode:"preview",kind:"FUNCTION_BLOCK",language,name:"FB_Latch",networks}));
}

describe("codesys_lad_fbd", () => {
  it("builds a series chain and a parallel holding contact with one output", () => {
    const body = make("LAD");
    expect(body).toEqual(make("LD"));
    expect(body.ladder?.rungs[0]?.when).toEqual({and:["xEnable","NOT xFault",{or:["xStart","xRun"]}]});
    expect(body.declaration).toContain("VAR_OUTPUT\n    xRun : BOOL;");
    expect(body.declaration.match(/xRun/ig)).toHaveLength(1);
    expect(diagram(body)).toContain("[/xFault]--+--[xStart]--+--(xRun)");
    expect(diagram(body)).toContain("+--[xRun]----+");
  });
  it("uses native gates and TON with one instance per delay", () => {
    const body = make("FBD",[latch,{all:["xRun"],to:"xReady",delayMs:200}]);
    expect(diagram(body)).toContain("AND(xEnable, NOT(xFault), OR(xStart, xRun)) --> xRun");
    expect(body.fbd?.networks[1]?.expr).toEqual({fb:"TON",instance:"tonDelay2",inputs:{IN:"xRun",PT:"T#200ms"},output:"Q"});
    expect(body.declaration).toContain("tonDelay2 : TON;");
  });
  it("allows a single parallel input and stored coils", () => {
    expect(diagram(make("LD",[{to:"xQ",any:["xI"],coil:"set"}]))).toContain("[xI]--(S xQ)");
  });
  it("rejects invalid or ambiguous diagrams", () => {
    expect(() => make("LD",[latch,{...latch,to:"XRUN"}])).toThrow(/Multiple writers/);
    expect(() => make("FBD",[{to:"xQ"}])).toThrow(/Missing contacts/);
    expect(() => make("FBD",[{...latch,coil:"set"}])).toThrow(/requires LAD/);
    expect(() => make("LD",[{...latch,delayMs:2}])).toThrow(/requires FBD/);
    expect(() => make("FBD",[{...latch,delayMs:2,all:["TonDelay1"]}])).toThrow(/Reserved/);
    expect(() => make("LD",[{...latch,all:["xA OR xB"]}])).toThrow();
    expect(() => make("LD",[{...latch,anY:["xI"]}])).toThrow();
  });
});
