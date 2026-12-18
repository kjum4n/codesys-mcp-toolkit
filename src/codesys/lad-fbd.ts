import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { AppContext } from "../tools.js";
import { change, editBlocks, exportDiagram, verifyDiagram } from "./iec-edit.js";
import type { ActionResult, Action } from "../actions.js";
import type { Logic, Fbd } from "./graphical.js";

const id = z.string().regex(/^[a-z_][a-z0-9_]*$/i).refine(s => !/^(TRUE|FALSE|AND|OR|NOT|BOOL|VAR|END_VAR|PROGRAM|FUNCTION_BLOCK)$/i.test(s));
const contact = z.string().trim().regex(/^(?:NOT +)?[a-z_][a-z0-9_]*$/i);
const ms = z.int().min(1).max(2147483647);
const pv = z.int().min(0).max(65535);
const standard = z.discriminatedUnion("type", [
  z.strictObject({type:z.enum(["TON","TOF","TP"]), instance:id, ms}),
  z.strictObject({type:z.literal("CTU"), instance:id, pv, reset:id}),
  z.strictObject({type:z.literal("CTD"), instance:id, pv, load:id}),
  z.strictObject({type:z.literal("CTUD"), instance:id, pv, down:id, reset:id, load:id}),
  z.strictObject({type:z.enum(["R_TRIG","F_TRIG"]), instance:id}),
  z.strictObject({type:z.enum(["SR","RS"]), instance:id, reset:id}),
]);
const network = z.strictObject({
  to: id,
  block: standard.optional().describe("Drive the first input from contacts. CTUD uses QU, SR/RS use Q1. Read instance.CV or instance.ET for values."),
  all: z.array(contact).optional().describe("Series contacts, e.g. ['xEnable','NOT xFault']"),
  any: z.array(contact).optional().describe("Parallel group in series with all, e.g. ['xStart','xRun']"),
  coil: z.enum(["coil","negated","set","reset"]).optional().describe("LAD only"),
  delayMs: z.int().positive().max(2147483647).optional().describe("FBD only: TON before the output"),
});
export const input = z.strictObject({
  mode: z.enum(["preview","create","read","edit"]),
  edits: z.array(change).min(1).optional().describe("Edit by instance: ms for timer, pv for counter, type within the same family"),
  saveAs: id.optional().describe("Edit as a new POU"),
  replace: z.boolean().optional().describe("Edit in place and retain the old POU with a backup name"),
  name: z.string().trim().min(1).describe("New POU identifier or existing path for read"),
  language: z.enum(["LAD","LD","FBD"]).optional(),
  kind: z.enum(["PROGRAM","FUNCTION_BLOCK"]).optional(),
  parent: z.string().min(1).optional(),
  networks: z.array(network).min(1).optional(),
});

export function plan(a: z.infer<typeof input>) {
  const name = id.parse(a.name);
  if (!a.language || !a.networks) throw Error("Give language and networks.");
  const kind = a.kind ?? "PROGRAM";
  const isFbd = a.language === "FBD";
  const variables = new Map<string,string>();
  const outputs = new Set<string>();
  const instances = new Map<string,string>();
  function variable(raw: string) {
    const key = id.parse(raw).toLowerCase();
    if (key === name.toLowerCase()) throw Error("Variable conflicts with POU name: " + raw);
    if (!variables.has(key)) variables.set(key, raw);
    return variables.get(key)!;
  }
  for (const n of a.networks) {
    const v = variable(n.to);
    if (outputs.has(v)) throw Error("Multiple writers for " + v + ". Use separate networks with distinct outputs.");
    outputs.add(v);
  }
  function leaf(raw: string) {
    const v = variable(raw.replace(/^NOT +/i,""));
    return /^NOT /i.test(raw) ? "NOT " + v : v;
  }
  const boxes = a.networks.map((n,i) => {
    if (n.block && n.delayMs) throw Error("Use block or delayMs, not both");
    const b = n.block ?? (n.delayMs ? {type:"TON" as const, instance:"tonDelay"+(i+1), ms:n.delayMs} : undefined);
    if (!b) return;
    const fb = b.type;
    const instance = b.instance;
    if ([...instances.keys()].some(k => k.toLowerCase() === instance.toLowerCase())) throw Error("Duplicate instance: "+instance);
    instances.set(instance,fb);
    let pin = "IN", output = "Q";
    const inputs: Record<string,string> = {};
    switch (b.type) {
      case "TON": case "TOF": case "TP": inputs.PT = "T#"+b.ms+"ms"; break;
      case "CTU": pin="CU"; inputs.RESET=variable(b.reset); inputs.PV=String(b.pv); break;
      case "CTD": pin="CD"; inputs.LOAD=variable(b.load); inputs.PV=String(b.pv); break;
      case "CTUD":
        pin="CU"; output="QU"; inputs.CD=variable(b.down); inputs.RESET=variable(b.reset);
        inputs.LOAD=variable(b.load); inputs.PV=String(b.pv); break;
      case "R_TRIG": case "F_TRIG": pin="CLK"; break;
      case "SR": pin="SET1"; output="Q1"; inputs.RESET=variable(b.reset); break;
      case "RS": pin="SET"; output="Q1"; inputs.RESET1=variable(b.reset); break;
    }
    return {fb,instance,pin,output,inputs};
  });
  const rungs = a.networks.map((n,i) => {
    if (isFbd && n.coil) throw Error("coil requires LAD");
    if (!isFbd && n.delayMs) throw Error("delayMs requires FBD");
    const terms: Logic[] = (n.all ?? []).map(leaf);
    const parallel = (n.any ?? []).map(leaf);
    if (parallel.length) terms.push(parallel.length === 1 ? parallel[0]! : {or:parallel});
    if (!terms.length) throw Error("Missing contacts for " + n.to);
    const when: Logic = terms.length === 1 ? terms[0]! : {and:terms};
    return {when, ...(boxes[i] ? {box:boxes[i]} : {}), then:[{coil:n.to,kind:n.coil ?? "coil"}]};
  });
  function block(e: Logic): Fbd {
    if (typeof e === "string") return e.startsWith("NOT ") ? {fn:"NOT",args:[e.slice(4)]} : e;
    return "and" in e ? {fn:"AND",args:e.and.map(block)} : {fn:"OR",args:e.or.map(block)};
  }
  const body = isFbd ? {fbd:{networks:rungs.map(({when}, i) => {
    const {to} = a.networks![i]!;
    let expr = block(when);
    const b = boxes[i];
    if (b) expr = {fb:b.fb, instance:b.instance, inputs:{[b.pin]:expr,...b.inputs}, output:b.output};
    return {to,expr};
  })}} : {ladder:{rungs}};
  const lines = [kind + " " + name];
  function section(label:string, names:string[], type="BOOL") {
    if (names.length) lines.push(label,...names.map(v => "    " + v + " : " + type + ";"),"END_VAR");
  }
  const vars = [...variables.values()];
  if (kind === "FUNCTION_BLOCK") {
    section("VAR_INPUT",vars.filter(v => !outputs.has(v)));
    section("VAR_OUTPUT",[...outputs]);
  } else section("VAR",vars);
  for (const [instance,fb] of instances) {
    if (variables.has(instance.toLowerCase()) || name.toLowerCase() === instance.toLowerCase())
      throw Error("Reserved instance name: " + instance);
    section("VAR",[instance],fb);
  }
  return {name,parent:a.parent,declaration:lines.join("\n"),...body};
}

export function diagram(body: ReturnType<typeof plan>) {
  function gate(e: Fbd): string {
    if (typeof e === "string") return e;
    if ("fn" in e) return e.fn + "(" + e.args.map(gate).join(", ") + ")";
    return e.instance + ":" + e.fb + "(" + Object.values(e.inputs!).map(gate).join(", ") + ")." + e.output;
  }
  if (body.fbd) return body.fbd.networks.map(n => gate(n.expr) + " --> " + n.to).join("\n");
  const symbols = { coil:"", negated:"/", set:"S ", reset:"R " };
  return body.ladder.rungs.map(r => {
    const contacts = typeof r.when !== "string" && "and" in r.when ? r.when.and : [r.when];
    let line = "|--";
    let branches: string[] = [];
    const draw = (v: string) => "[" + v.replace(/^NOT /,"/") + "]";
    for (const c of contacts) {
      if (typeof c === "string") line += draw(c) + "--";
      else if ("or" in c) {
        const labels = c.or.map(v => draw(String(v)));
        const width = labels.reduce((w,s) => Math.max(w,s.length),0);
        const parts = labels.map(s => "+--" + s.padEnd(width,"-") + "--+");
        branches = parts.slice(1).map(s => " ".repeat(line.length) + s);
        line += parts[0] + "--";
      }
    }
    if (r.box) line += "[" + r.box.instance + ":" + r.box.fb + " " + Object.values(r.box.inputs).join(", ") + "]--";
    const out = r.then[0]!;
    return [line + "(" + symbols[out.kind] + out.coil + ")--|",...branches].join("\n");
  }).join("\n\n");
}

export function registerLadFbd(server: McpServer, actions: Map<string,Action>, ctx: AppContext, run:(fn:()=>Promise<string>)=>Promise<ActionResult>) {
  server.registerTool("codesys_lad_fbd",{
    description: "Prefer LAD for simple interlocks and FBD for gates and delays. Read a POU by name, preview native network JSON and declarations offline, or create a new POU in the open project. For preview/create supply language and ordered networks. Each output = AND(all) AND OR(any), omitting absent groups. Example: {to:'xRun',all:['xEnable','NOT xFault'],any:['xStart','xRun']}. Local BOOLs in PROGRAM, inputs and outputs in FUNCTION_BLOCK. Use codesys compile afterwards. Edit existing LAD/FBD with mode edit, name, edits and saveAs or explicit replace:true. No PLC access.",
    inputSchema: input,
    annotations:{readOnlyHint:false, destructiveHint:true,openWorldHint:false},
  },async a => {
    try {
      if (a.mode === "edit") {
        if (!a.edits || a.networks || a.parent || a.language || a.kind) throw Error("Edit requires name, edits, and saveAs or replace");
        if (ctx.driver?.held) throw Error("Release the panel before editing");
        return await run(()=>editBlocks(ctx,a.name,a.edits!,a.saveAs,a.replace));
      }
      if (a.edits || a.replace !== undefined || a.saveAs) throw Error("Use mode edit with edits, saveAs or replace");
      if (a.mode === "read") {
        const read = actions.get("read_objects")!;
        return await read.run(read.inputSchema.parse({paths:[a.name]}));
      }
      const args = plan(a);
      if (a.mode === "preview") return {content:[{type:"text",text:diagram(args)},{type:"text",text:JSON.stringify(args,null,2)}]};
      const action = actions.get("create_graphical")!;
      if (ctx.driver?.held) throw Error("Release the panel before creating a POU");
      const result = await action.run(action.inputSchema.parse(args));
      if (result.isError) return result;
      const path = a.parent ? a.parent + "/" + a.name : a.name;
      const instances = a.networks!.flatMap((n,i)=>n.block ? [n.block.instance] : n.delayMs ? ["tonDelay"+(i+1)] : []);
      verifyDiagram(await exportDiagram(ctx,path),a.networks!.length,instances);
      return result;
    } catch (e) {
      return {isError:true,content:[{type:"text",text:e instanceof Error ? e.message : String(e)}]};
    }
  });
}
