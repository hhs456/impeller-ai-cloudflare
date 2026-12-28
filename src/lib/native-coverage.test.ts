import { expect, it } from "vitest";
import coverage from "../../docs/plans/ai-capability-coverage.md?raw";
import dispatch from "../../src-tauri/src/native_ai/tool_dispatch.rs?raw";
import references from "../../src-tauri/src/native_ai/references.rs?raw";
import { nativeCatalog, availability } from "./native-guide";
import { nativeTools, isNativeWriteTool } from "./native-tools";

const names = (text: string) => [...text.matchAll(/"([a-z_]+)"/g)].map(m => m[1]).sort();

it("覆蓋清單逐列對應指南及模型工具", () => {
  const rows = coverage.split(/\r?\n/).filter(row => /^[a-z]+\.[a-z-]+ \|/.test(row));
  expect(rows.map(row => row.split(" | ")[0]).sort()).toEqual(nativeCatalog.map(op => op.id).sort());
  for (const op of nativeCatalog) {
    const row = rows.find(row => row.startsWith(op.id + " | "))!.split(" | ");
    expect(row, op.id).toHaveLength(8);
    if (op.toolName) expect(row[5], op.id).toContain(op.toolName);
  }
});

it("原生允許清單、逐次寫入政策與條件式引用工具一致", () => {
  const registered = dispatch.split("const NATIVE_TOOL_NAMES:")[1].split("= [")[1].split("];")[0];
  expect(names(registered)).toEqual(Object.keys(nativeTools).sort());
  const writes = dispatch.split("fn is_write_tool")[1].split("\n}")[0];
  expect(names(writes)).toEqual(Object.keys(nativeTools).filter(isNativeWriteTool).sort());
  for (const op of nativeCatalog.filter(op => op.toolName)) {
    const tool = op.toolName!;
    if (!(tool in nativeTools)) {
      expect(["list_referenced_sources", "read_referenced_source"]).toContain(tool);
      expect(references).toContain('"name":"' + tool + '"');
    }
    expect(availability(op, { conversation: {}, availableTools: [] }), op.id).toBe("目前不可用");
  }
});
