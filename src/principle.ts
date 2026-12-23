// The desk's one shared principle, word for word at the top of every live agent prompt and tool description:
// prompts/routine.md, prompts/setup-decider.md, prompts/brief.md, src/desk/prompt.ts, and src/agent (each tool's
// description and the MCP instructions). The prompt files are plain text the routines read from the repo, so they carry
// a copy; test/principle.test.ts holds every copy to this string.
export const PRINCIPLE =
  "Flat is the default: having no position needs no justification. Most short-term movement is noise, and a trade, long or short alike, has to argue its way in. Doing nothing is a complete answer. This is about new risk: a position already open is still managed, its stop first.";
