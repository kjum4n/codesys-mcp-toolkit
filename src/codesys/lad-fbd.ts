import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { Action } from "../actions.js";
import type { Logic, Fbd } from "./graphical.js";

const id = z.string().regex(/^[a-z_][a-z0-9_]*$/i).refine(s => !/^(TRUE|FALSE|AND|OR|NOT|BOOL|VAR|END_VAR|PROGRAM|FUNCTION_BLOCK)$/i.test(s));
const contact = z.string().trim().regex(/^(?:NOT +)?[a-z_][a-z0-9_]*$/i);
const network = z.strictObject({
  to: id,
  all: z.array(contact).optional().describe("Series contacts, e.g. ['xEnable','NOT xFault']"),
  any: z.array(contact).optional().describe("Parallel group in series with all, e.g. ['xStart','xRun']"),
  coil: z.enum(["coil","negated","set","reset"]).optional().describe("LAD only"),
  delayMs: z.int().positive().max(2147483647).optional().describe("FBD only: TON before the output"),
});
export const input = z.strictObject({
  mode: z.enum(["preview","create","read"]),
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
  const timers: string[] = [];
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
  const rungs = a.networks.map(n => {
    if (isFbd && n.coil) throw Error("coil requires LAD");
    if (!isFbd && n.delayMs) throw Error("delayMs requires FBD");
    const terms: Logic[] = (n.all ?? []).map(leaf);
    const parallel = (n.any ?? []).map(leaf);
    if (parallel.length) terms.push(parallel.length === 1 ? parallel[0]! : {or:parallel});
    if (!terms.length) throw Error("Missing contacts for " + n.to);
    const when: Logic = terms.length === 1 ? terms[0]! : {and:terms};
    return {when, then:[{coil:n.to,kind:n.coil ?? "coil"}]};
  });
  function block(e: Logic): Fbd {
    if (typeof e === "string") return e.startsWith("NOT ") ? {fn:"NOT",args:[e.slice(4)]} : e;
    return "and" in e ? {fn:"AND",args:e.and.map(block)} : {fn:"OR",args:e.or.map(block)};
  }
  const body = isFbd ? {fbd:{networks:rungs.map(({when}, i) => {
    const {to,delayMs} = a.networks![i]!;
    let expr = block(when);
    if (delayMs) {
      const instance = "tonDelay" + (i+1);
      if (variables.has(instance.toLowerCase()) || name.toLowerCase() === instance.toLowerCase()) throw Error("Reserved timer name: " + instance);
      timers.push(instance);
      expr = {fb:"TON",instance,inputs:{IN:expr,PT:"T#" + delayMs + "ms"},output:"Q"};
    }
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
  section("VAR",timers,"TON");
  return {name,parent:a.parent,declaration:lines.join("\n"),...body};
}

export function diagram(body: ReturnType<typeof plan>) {
  function gate(e: Fbd): string {
    if (typeof e === "string") return e;
    if ("fn" in e) return e.fn + "(" + e.args.map(gate).join(", ") + ")";
    return e.instance + ":TON(" + gate(e.inputs!.IN!) + ", " + e.inputs!.PT + ").Q";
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
    const out = r.then[0]!;
    return [line + "(" + symbols[out.kind] + out.coil + ")--|",...branches].join("\n");
  }).join("\n\n");
}

export function registerLadFbd(server: McpServer, actions: Map<string,Action>) {
  server.registerTool("codesys_lad_fbd",{
    description: "Prefer LAD for simple interlocks and FBD for gates and delays. Read a POU by name, preview native network JSON and declarations offline, or create a new POU in the open project. For preview/create supply language and ordered networks. Each output = AND(all) AND OR(any), omitting absent groups. Example: {to:'xRun',all:['xEnable','NOT xFault'],any:['xStart','xRun']}. Local BOOLs in PROGRAM, inputs and outputs in FUNCTION_BLOCK. Use codesys compile afterwards. No task changes or PLC access.",
    inputSchema: input,
    annotations:{readOnlyHint:false, destructiveHint:false,openWorldHint:false},
  },async a => {
    try {
      if (a.mode === "read") {
        const read = actions.get("read_objects")!;
        return await read.run(read.inputSchema.parse({paths:[a.name]}));
      }
      const args = plan(a);
      if (a.mode === "preview") return {content:[{type:"text",text:diagram(args)},{type:"text",text:JSON.stringify(args,null,2)}]};
      const action = actions.get("create_graphical")!;
      return await action.run(action.inputSchema.parse(args));
    } catch (e) {
      return {isError:true,content:[{type:"text",text:e instanceof Error ? e.message : String(e)}]};
    }
  });
}
