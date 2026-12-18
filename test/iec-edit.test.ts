import { describe, expect, it } from "vitest";
import { input, plan } from "../src/codesys/lad-fbd.js";
import { fbdXml, ladderXml } from "../src/codesys/graphical.js";
import { describeGraphical } from "../src/codesys/graphical-read.js";
import { patchBlock, verifyDiagram } from "../src/codesys/iec-edit.js";

const blocks = [
  {type:"TON",ms:200}, {type:"TOF",ms:100}, {type:"TP",ms:100},
  {type:"CTU",pv:3,reset:"xReset"}, {type:"CTD",pv:3,load:"xLoad"},
  {type:"CTUD",pv:3,load:"xLoad",down:"xDown",reset:"xReset"},
  {type:"R_TRIG"}, {type:"F_TRIG"}, {type:"RS",reset:"xReset"}, {type:"SR",reset:"xReset"},
];
const networks = blocks.map((b,i)=>({to:"xOut"+i,all:["xIn"],block:{...b,instance:"inst"+i}}));
function sample(language:string) {
  const a = plan(input.parse({name:"Test",language,networks,mode:"preview"}));
  const xml = a.ladder ? ladderXml("Test","program",a.ladder) : fbdXml("Test","program",a.fbd!);
  return {xml:xml.replace("<interface />",'<interface><localVars><variable name="inst6"><type><derived name="R_TRIG" /></type></variable></localVars></interface>'), declaration:a.declaration};
}
describe.each(["LAD","FBD"])("IEC in %s", language=>{
  it("round trips ten networks and detects silent loss",()=>{
    const {xml}=sample(language);
    const names=networks.map(n=>n.block.instance);
    verifyDiagram(xml,10,names);
    expect(()=>verifyDiagram(xml,11,names)).toThrow(/mismatch/);
    expect(()=>verifyDiagram(xml,10,names.slice(1))).toThrow(/mismatch/);
    if(language==="LAD"){
      expect(xml.match(/<rightPowerRail /g)).toHaveLength(1);
      expect(xml.match(/networktitle/g)).toHaveLength(10);
      expect(JSON.stringify(describeGraphical(xml))).toContain('"RESET":"xReset"');
    }
  });
  it("changes the selected preset and trigger only",()=>{
    const {xml,declaration}=sample(language);
    const a=patchBlock(xml,declaration,{instance:"inst0",ms:350});
    expect(a.xml).toBe(xml.replace("T#200ms","T#350ms"));
    const b=patchBlock(a.xml,a.declaration,{instance:"inst3",pv:0});
    expect(b.xml).toBe(a.xml.replace("<expression>3</expression>","<expression>0</expression>"));
    const c=patchBlock(b.xml,b.declaration,{instance:"inst6",type:"F_TRIG"});
    expect(c.xml).toBe(b.xml.replaceAll("R_TRIG","F_TRIG"));
    expect(c.declaration).toContain("inst6 : F_TRIG;");
  });
  it("does not replace a dynamic preset or incompatible type",()=>{
    const {xml,declaration}=sample(language);
    expect(()=>patchBlock(xml.replace("T#200ms","userDelay"),declaration,{instance:"inst0",ms:1})).toThrow(/disconnect/);
    expect(()=>patchBlock(xml,declaration,{instance:"inst6",type:"TON"})).toThrow(/Incompatible/);
    expect(()=>patchBlock(xml,declaration,{instance:"inst3",pv:65536})).toThrow();
    expect(()=>patchBlock(xml,declaration,{instance:"inst2",pv:1})).toThrow(/Wrong preset/);
  });
});
