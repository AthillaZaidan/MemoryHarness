import {
  objectSchema,
  readOptionalInteger,
  readOptionalText,
  type HarnessTool,
} from "../api-lane/toolset.js";
import { formatQueryResult, type CodeMapIndex } from "../core/code-map.js";
import type { PermissionPolicy } from "../core/types.js";

export const CODE_MAP_TOOL_NAME = "code_map";
const MAX_CODE_MAP_OUTPUT_CHARS = 8_192;

export interface CodeMapToolOptions {
  codeMap: CodeMapIndex;
  permissions: PermissionPolicy;
}

export function createCodeMapTool({
  codeMap,
  permissions,
}: CodeMapToolOptions): HarnessTool {
  return {
    isConcurrencySafe: true,
    definition: {
      name: CODE_MAP_TOOL_NAME,
      description: "Fastest way to find symbols, line ranges, imports, and co-changes — prefer over grep/glob for code navigation.",
      inputSchema: objectSchema(
        {
          query: { type: "string" },
          path: { type: "string" },
          kind: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 50 },
        },
        [],
      ),
    },
    execute: async (args) => {
      const query = readOptionalText(args, "query");
      const pathFilter = readOptionalText(args, "path");
      const kind = readOptionalText(args, "kind");
      const limit = readOptionalInteger(args, "limit", { min: 1, max: 50 });
      const target = query ?? pathFilter ?? kind ?? ".";
      const decision = await permissions.check({
        toolName: CODE_MAP_TOOL_NAME,
        target,
        reason: "Query workspace code map",
        args,
      });
      if (decision !== "allow" && decision !== "allow_session") {
        return { rawText: `${CODE_MAP_TOOL_NAME} denied for ${target}`, isError: true };
      }
      const result = await codeMap.query({
        query,
        path: pathFilter,
        kind,
        limit,
      });
      return {
        rawText: formatQueryResult(result, MAX_CODE_MAP_OUTPUT_CHARS),
        isError: false,
      };
    },
  };
}
