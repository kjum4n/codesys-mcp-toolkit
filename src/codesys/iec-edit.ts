import * as z from "zod/v4";
import { randomBytes } from "node:crypto";
import type { AppContext } from "../tools.js";
import type { TreeNode } from "./st.js";
import { describeGraphical } from "./graphical-read.js";

const ident = z.string().regex(/^[a-z_][a-z0-9_]*$/i);
export const change = z.strictObject({
  instance: ident,
  ms: z.int().positive().max(2147483647).optional(),
  pv: z.int().min(0).max(65535).optional(),
  type: z.enum(["TON","TOF","TP","R_TRIG","F_TRIG","SR","RS"]).optional(),
});

function one(xml: string, pattern: RegExp, label: string) {
  const matches = [...xml.matchAll(pattern)];
  if (matches.length !== 1) throw Error("Expected exactly one " + label);
  return matches[0]!;
}

export function patchBlock(xml: string, declaration: string, edit: z.infer<typeof change>) {
  const {instance, ms, pv, type} = change.parse(edit);
  const body = one(xml, /<(LD|FBD)>[\s\S]*?<\/\1>/g, "LD or FBD body")[0];
  const box = one(body, new RegExp('<block [^>]*instanceName="' + instance + '"[^>]*>[\\s\\S]*?</block>',"gi"),instance)[0];
  const old = /typeName="(\w+)"/.exec(box)?.[1];
  if (!old || !["TON","TOF","TP","CTU","CTD","CTUD","R_TRIG","F_TRIG","SR","RS"].includes(old))
    throw Error("Unsupported block " + old);
  let next = body;
  if (ms !== undefined || pv !== undefined) {
    if ((ms !== undefined && !["TON","TOF","TP"].includes(old)) ||
        (pv !== undefined && !["CTU","CTD","CTUD"].includes(old))) throw Error("Wrong preset for " + old);
    const pin = ms !== undefined ? "PT" : "PV";
    const input = one(box,new RegExp('<variable formalParameter="' + pin + '">[\\s\\S]*?</variable>',"g"),pin)[0];
    const ref = one(input,/refLocalId="(\d+)"/g,"wire")[1]!;
    one(body,new RegExp('refLocalId="' + ref + '"',"g"),"unshared preset wire");
    const source = one(body,new RegExp('<inVariable localId="' + ref + '"[^>]*>[\\s\\S]*?</inVariable>',"g"),"literal input")[0];
    const value = one(source,/<expression>([^<]+)<\/expression>/g,"literal");
    if (!(ms !== undefined ? /^(T|TIME)#[0-9_.dhms]+$/i : /^(WORD#)?\d+$/i).test(value[1]!))
      throw Error("Refusing to disconnect a variable or expression");
    const replacement = ms !== undefined ? "T#" + ms + "ms" : String(pv);
    next = next.replace(source, () => source.replace(value[0], "<expression>" + replacement + "</expression>"));
  }
  if (type && type !== old) {
    if (![["TON","TOF","TP"],["R_TRIG","F_TRIG"],["SR","RS"]].some(group => group.includes(old) && group.includes(type)))
      throw Error("Incompatible block types");
    let updated = box.replace('typeName="'+old+'"','typeName="'+type+'"');
    if (type === "SR" || type === "RS") {
      updated = updated.replace(/formalParameter="SET1?"/g,'formalParameter="'+(type === "SR" ? "SET1" : "SET")+'"')
        .replace(/formalParameter="RESET1?"/g,'formalParameter="'+(type === "SR" ? "RESET" : "RESET1")+'"');
    }
    next = next.replace(box, () => updated);
    const decl = one(declaration,new RegExp("^(\\s*"+instance+"\\s*:\\s*)"+old+"(?=\\s*;)","gim"),"simple instance declaration");
    declaration = declaration.replace(decl[0],()=>decl[1]+type);
    const variable = one(xml,new RegExp('<variable name="'+instance+'">[\\s\\S]*?</variable>',"gi"),"instance declaration")[0];
    const derived = one(variable,new RegExp('<derived name="'+old+'"',"gi"),"derived type")[0];
    xml = xml.replace(variable,()=>variable.replace(derived,'<derived name="'+type+'"'));
  }
  if (body === next) throw Error("No change to " + instance);
  return {xml:xml.replace(body,()=>next),declaration};
}

export async function exportDiagram(ctx:AppContext,path:string) {
  const res = await ctx.bridge.call<{objects:{xml?:string;truncated?:boolean;error?:string}[]}>("objects.xml",{paths:[path],max_chars:2000000});
  const obj = res.objects[0];
  if (!obj?.xml || obj.truncated) throw Error(obj?.error ?? "Missing or incomplete XML for " + path);
  return obj.xml;
}

export function verifyDiagram(xml:string, count:number, instances:string[]) {
  const d = describeGraphical(xml);
  const n = d?.kind === "ladder" ? d.spec.rungs.reduce((sum,r)=>sum+r.then.length,0) :
            d?.kind === "fbd" ? d.spec.networks.length : -1;
  const found = [...xml.matchAll(/<block\b[^>]* instanceName="([^"]+)"/g)].map(m=>m[1]!);
  if (n !== count || found.sort().join("|") !== [...instances].sort().join("|"))
    throw Error("Readback mismatch: expected " + count + " outputs and " + instances.join(", ") + ", got " + n + " and " + found.join(", "));
}

export async function editBlocks(ctx:AppContext,path:string,edits:z.infer<typeof change>[],saveAs?:string,replace=false) {
  if (!!saveAs === replace) throw Error("Choose saveAs for a new POU or replace:true to keep the old version under a backup name.");
  if (saveAs) ident.parse(saveAs);
  const b = ctx.bridge;
  const res = await b.call<{objects:TreeNode[]}>("objects.read",{paths:[path]});
  const obj = res.objects[0];
  if (!obj?.declaration || obj.st !== false || obj.kind !== "pou" || !["program","function_block"].includes(obj.sub ?? "") || obj.build?.excluded)
    throw Error("Expected a graphical program or function block");
  const original = await exportDiagram(ctx,obj.path);
  if (/<(?:action|method|property|transition)\b/i.test(original) || (original.match(/<pou /g) ?? []).length !== 1)
    throw Error("Edit a standalone POU without child objects");
  const d = describeGraphical(original);
  if (!d || d.notes.length || (d.kind !== "ladder" && d.kind !== "fbd")) throw Error("Only fully readable LD/FBD diagrams can be edited");
  let xml = original, declaration = obj.declaration;
  for (const edit of edits) ({xml,declaration} = patchBlock(xml,declaration,edit));
  const token = randomBytes(5).toString("hex");
  const stage = saveAs ?? "MCP_New_"+token;
  const backup = "MCP_Old_"+token;
  const folder = obj.path.slice(0,obj.path.lastIndexOf("/")+1);
  const parent = folder.slice(0,-1) || undefined;
  const head = one(declaration,/^(\s*(?:PROGRAM|FUNCTION_BLOCK)\s+)(\w+)/gim,"POU declaration");
  if (head[2]!.toLowerCase() !== obj.name.toLowerCase()) throw Error("POU name mismatch");
  const stagedDecl = declaration.replace(head[0],()=>head[1]+stage);
  xml = xml.replace(/<pou name="[^"]+"/,'<pou name="'+stage+'"');
  const expected = describeGraphical(xml);
  const result = await b.call<{added:string[];messages?:{severity:string;text:string}[]}>("object.import_xml",{parent,xml,save:false});
  const temp = result.added[0];
  if (temp !== folder+stage || result.added.length !== 1 || result.messages?.some(m=>m.severity==="error"))
    throw Error("Check staged import. Original unchanged. Added: "+result.added.join(", "));
  await b.call("object.write",{path:temp,declaration:stagedDecl,save:false});
  const actual = describeGraphical(await exportDiagram(ctx,temp));
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw Error("Staged diagram differs after import. Original unchanged. Inspect "+temp);
  if (replace) {
    await b.call("object.rename",{path:obj.path,new_name:backup,save:false});
    try {
      await b.call("object.rename",{path:temp,new_name:obj.name,save:false});
    } catch (err) {
      await b.call("object.rename",{path:folder+backup,new_name:obj.name,save:false});
      throw err;
    }
    ctx.cache?.rename(obj.path,backup);
    await b.call("object.write",{path:obj.path,declaration,save:ctx.autosave});
  } else if (ctx.autosave) await b.call("project.save",{});
  return "Verified " + (replace ? obj.path + ". Previous version: " + folder + backup : temp) + ". Compile and check task calls.";
}
